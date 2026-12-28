//! Settings › Storage: what Koda keeps on disk, and removing a subtask's
//! worktrees.
//!
//! The overview is read from files alone (no git, no measuring), so it's
//! quick. Sizes and what a worktree holds that isn't on GitHub come from
//! `storage_measure`, in the background: each result goes to the page as it
//! arrives (`storage-progress`) and into `storage.json` in the data folder,
//! for the next time.
//!
//! Nothing here removes anything by itself. `storage_remove` takes the
//! worktrees the user confirmed, looks at each again, and refuses when its
//! Claude runs or when it holds something the user wasn't told about. What it
//! removes is out of the way at once, and deleted in the background.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use koda_plans::plan::{Plan, Plans, valid_id};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, Webview};

use crate::env::{ShellEnv, expand_tilde, which};
use crate::store::data_dir;
use crate::{APP_WEBVIEW, ensure_app};

/// How many folders are measured at once.
const WORKERS: usize = 4;

/// A size older than this is measured again when Storage is looked at.
const STALE_SECS: u64 = 24 * 3600;

/// How deep in a subtask's folder a worktree is looked for (`repos/api` is 2).
const WORKTREE_DEPTH: usize = 3;

/// How many changed files a check names.
const NAMED_FILES: usize = 5;

/// What's measured besides the task folders, as keys beside their paths.
const REVIEWS: &str = "reviews";
const PLANS: &str = "plans";
const CONVERSATIONS: &str = "conversations";

#[derive(Default)]
pub struct Storage {
    /// What was measured, once read from disk.
    known: Mutex<Option<Known>>,
    measuring: AtomicBool,
    /// Whether the trash is being emptied.
    freeing: AtomicBool,
}

/// `storage.json`: by path, or one of the keys above.
#[derive(Serialize, Deserialize, Default, Clone)]
struct Known {
    #[serde(default)]
    sizes: BTreeMap<String, Size>,
    #[serde(default)]
    checks: BTreeMap<String, Check>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug)]
pub struct Size {
    bytes: u64,
    /// When it was measured (Unix seconds).
    at: u64,
}

/// What removing a worktree would lose or leave only in the clone.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    /// Files changed or new, and not committed.
    changes: usize,
    /// The first of them.
    files: Vec<String>,
    /// Commits on no remote.
    unpushed: usize,
    /// Of those, the ones on no branch or tag either: they'd go with the worktree.
    lost: usize,
    /// The merged PR this is the last commit of: its commits are on GitHub
    /// even when the merge squashed them and the branch is gone, so they
    /// don't count as unpushed.
    merged: Option<u64>,
    /// Changes whenever the above does, or the files or commits behind it.
    mark: String,
    /// Why git couldn't tell; the counts then mean nothing.
    error: Option<String>,
}

impl Check {
    fn is_safe(&self) -> bool {
        self.error.is_none() && self.changes == 0 && self.unpushed == 0
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    plans: Vec<PlanUse>,
    claudes: Vec<ClaudeUse>,
    /// By path (a subtask's folder is counted without its worktrees), or `reviews`, `plans`, `conversations`.
    sizes: BTreeMap<String, Size>,
    checks: BTreeMap<String, Check>,
    measuring: bool,
    /// Bytes of removed worktrees still being deleted; None when none are.
    freeing: Option<u64>,
}

#[derive(Serialize)]
pub struct PlanUse {
    id: String,
    /// None when the plan's folder is gone.
    title: Option<String>,
    subtasks: Vec<SubtaskUse>,
}

#[derive(Serialize)]
pub struct SubtaskUse {
    id: String,
    title: String,
    /// None when the subtask is no longer in the plan.
    status: Option<String>,
    prs: Vec<PrUse>,
    folder: String,
    worktrees: Vec<WorktreeUse>,
}

#[derive(Serialize)]
pub struct PrUse {
    repo: String,
    number: u64,
    /// As the app last saw it on GitHub: merged, closed, or what's open about it.
    state: Option<String>,
}

#[derive(Serialize)]
pub struct WorktreeUse {
    path: String,
    /// Its folder's name.
    name: String,
    /// `owner/repo`, or the clone's folder name.
    repo: String,
    /// None on a detached HEAD.
    branch: Option<String>,
    /// Why it can't be removed now: a Claude works in it.
    blocked: Option<String>,
}

/// A Claude Code this Koda runs, or one of its conversations in another terminal.
#[derive(Serialize)]
pub struct ClaudeUse {
    plan: Option<String>,
    /// The subtask it works on; None for the plan's own Claude.
    subtask: Option<String>,
    /// Its memory, with what it started (MCP servers, commands).
    bytes: u64,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// --- worktrees on disk --------------------------------------------------------------------

/// The folder that holds a worktree's own git state, and its repository's
/// (`<clone>/.git`). None for a clone, a submodule or a plain folder.
fn worktree_git_dirs(dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let text = std::fs::read_to_string(dir.join(".git")).ok()?;
    let own = dir.join(text.strip_prefix("gitdir:")?.trim());
    if own.parent()?.file_name()? != "worktrees" {
        return None;
    }
    // Its clone may be gone: the folder is still a worktree.
    let common = own.parent()?.parent()?.to_path_buf();
    Some((own, common))
}

/// The worktrees in a subtask's folder. A clone or worktree isn't looked into.
fn worktrees_in(folder: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(folder) else {
        return;
    };
    for e in entries.flatten() {
        let name = e.file_name();
        if !e.file_type().is_ok_and(|t| t.is_dir())
            || name == "node_modules"
            || name.to_string_lossy().starts_with('.')
        {
            continue;
        }
        let path = e.path();
        if path.join(".git").exists() {
            if worktree_git_dirs(&path).is_some() {
                out.push(path);
            }
        } else if depth > 1 {
            worktrees_in(&path, depth - 1, out);
        }
    }
    out.sort();
}

/// The `origin` URL in a git config.
fn origin_url(config: &str) -> Option<&str> {
    let mut in_origin = false;
    config.lines().map(str::trim).find_map(|line| {
        if line.starts_with('[') {
            in_origin = line == "[remote \"origin\"]";
            return None;
        }
        let (key, value) = line.split_once('=')?;
        (in_origin && key.trim() == "url").then(|| value.trim())
    })
}

fn repo_and_branch(worktree: &Path) -> (String, Option<String>) {
    let Some((own, common)) = worktree_git_dirs(worktree) else {
        return (String::new(), None);
    };
    let branch = std::fs::read_to_string(own.join("HEAD"))
        .ok()
        .and_then(|h| h.trim().strip_prefix("ref: refs/heads/").map(String::from));
    let repo = std::fs::read_to_string(common.join("config"))
        .ok()
        .and_then(|c| koda_plans::knowledge::repo_from_remote(origin_url(&c)?))
        .or_else(|| {
            let clone = common.parent()?.file_name()?;
            Some(clone.to_string_lossy().into_owned())
        });
    (repo.unwrap_or_default(), branch)
}

/// A subtask's folder in the data folder, whether or not the plan still has the subtask.
struct TaskFolder {
    plan: String,
    subtask: String,
    path: PathBuf,
    worktrees: Vec<PathBuf>,
}

fn folders_in(dir: &Path) -> Vec<(String, PathBuf)> {
    let mut out: Vec<(String, PathBuf)> = std::fs::read_dir(dir)
        .map(|d| {
            d.flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .filter_map(|e| Some((e.file_name().into_string().ok()?, e.path())))
                .filter(|(name, _)| !name.starts_with('.'))
                .collect()
        })
        .unwrap_or_default();
    out.sort();
    out
}

fn task_folders(data: &Path) -> Vec<TaskFolder> {
    let mut out = Vec::new();
    for (plan, dir) in folders_in(&data.join("tasks")) {
        if !valid_id(&plan) {
            continue;
        }
        for (subtask, path) in folders_in(&dir) {
            let mut worktrees = Vec::new();
            worktrees_in(&path, WORKTREE_DEPTH, &mut worktrees);
            out.push(TaskFolder {
                plan: plan.clone(),
                subtask,
                path,
                worktrees,
            });
        }
    }
    out
}

// --- running Claudes ----------------------------------------------------------------------

#[derive(Debug, PartialEq)]
struct Process {
    pid: i32,
    parent: i32,
    rss: u64,
    command: String,
}

fn parse_ps(text: &str) -> Vec<Process> {
    text.lines()
        .filter_map(|line| {
            let mut rest = line.trim_start();
            let mut next = || {
                let (word, after) = rest.split_once(char::is_whitespace)?;
                rest = after.trim_start();
                Some(word)
            };
            let pid = next()?.parse().ok()?;
            let parent = next()?.parse().ok()?;
            let kb: u64 = next()?.parse().ok()?;
            Some(Process {
                pid,
                parent,
                rss: kb * 1024,
                command: rest.to_string(),
            })
        })
        .collect()
}

fn processes() -> Result<Vec<Process>, String> {
    let out = Command::new("/bin/ps")
        .args(["-axww", "-o", "pid=,ppid=,rss=,command="])
        .output()
        .map_err(|e| format!("couldn't list the running Claudes: {e}"))?;
    let all = parse_ps(&String::from_utf8_lossy(&out.stdout));
    if all.is_empty() {
        return Err("couldn't list the running Claudes".into());
    }
    Ok(all)
}

/// Whether a command line is Claude Code's: `claude …`, or a script run by `node`.
pub(crate) fn is_claude(command: &str) -> bool {
    command
        .split_whitespace()
        .take(2)
        .enumerate()
        .any(|(i, w)| w.rsplit('/').next() == Some("claude") && (i == 0 || w.contains('/')))
}

/// The conversation a command line opens (Koda always names it).
fn session_of(command: &str) -> Option<&str> {
    let mut words = command.split_whitespace();
    words
        .by_ref()
        .find(|w| *w == "--resume" || *w == "--session-id")?;
    words.next()
}

/// A process's memory as Activity Monitor counts it, which includes what's compressed or swapped.
#[cfg(target_os = "macos")]
fn memory_of(p: &Process) -> u64 {
    // SAFETY: rusage_info_v0 is a plain C struct, which all-zeroes is a valid value of.
    let mut info: libc::rusage_info_v0 = unsafe { std::mem::zeroed() };
    // SAFETY: with RUSAGE_INFO_V0 the call writes one rusage_info_v0.
    let failed =
        unsafe { libc::proc_pid_rusage(p.pid, libc::RUSAGE_INFO_V0, (&raw mut info).cast()) };
    if failed == 0 {
        info.ri_phys_footprint
    } else {
        p.rss
    }
}

#[cfg(not(target_os = "macos"))]
fn memory_of(p: &Process) -> u64 {
    p.rss
}

/// The processes `root` started, and what those did, itself included.
fn tree(all: &[Process], root: i32) -> HashSet<i32> {
    let mut children: HashMap<i32, Vec<i32>> = HashMap::new();
    for p in all {
        children.entry(p.parent).or_default().push(p.pid);
    }
    let mut out = HashSet::new();
    let mut todo = vec![root];
    while let Some(pid) = todo.pop() {
        if out.insert(pid) {
            todo.extend(children.get(&pid).into_iter().flatten());
        }
    }
    out
}

/// Whose Claude a running conversation is.
#[derive(Clone, Debug, PartialEq)]
struct Owner {
    plan: String,
    /// None for the plan's own Claude.
    subtask: Option<String>,
}

/// The plans, and which conversation is whose.
struct Reading {
    plans: Vec<Plan>,
    owners: HashMap<String, Owner>,
}

fn read_plans(data: &Path) -> Reading {
    let all = Plans {
        root: data.join("stories"),
    };
    let plans: Vec<Plan> = all
        .list()
        .into_iter()
        .filter_map(|(id, _)| all.open(&id).ok())
        .collect();
    let owners = plans
        .iter()
        .flat_map(|p| {
            koda_plans::messages::sessions(p).into_iter().map(|s| {
                let subtask = s.node.filter(|_| s.kind == "task");
                let plan = p.id.clone();
                (s.id, Owner { plan, subtask })
            })
        })
        .collect();
    Reading { plans, owners }
}

/// The running conversations of these plans.
fn running(all: &[Process], owners: &HashMap<String, Owner>) -> Vec<Owner> {
    let mut out: Vec<Owner> = Vec::new();
    for p in all.iter().filter(|p| is_claude(&p.command)) {
        if let Some(o) = session_of(&p.command).and_then(|s| owners.get(s))
            && !out.contains(o)
        {
            out.push(o.clone());
        }
    }
    out
}

/// Where Claudes work, so what's there isn't removed under them.
struct InUse {
    running: Vec<Owner>,
    /// The worktrees recorded on the PRs of subtasks whose Claude runs, and the subtask's title.
    recorded: Vec<(PathBuf, String)>,
    /// The folders Claudes run in, Koda's or not.
    folders: Vec<PathBuf>,
}

fn real(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

fn in_use(reading: &Reading, all: &[Process]) -> InUse {
    let running = running(all, &reading.owners);
    let mut recorded = Vec::new();
    for p in &reading.plans {
        let Ok(graph) = p.graph() else { continue };
        for n in graph.nodes {
            let its_claude = Owner {
                plan: p.id.clone(),
                subtask: Some(n.id),
            };
            if running.contains(&its_claude) {
                let paths = n.prs.iter().filter_map(|pr| pr.worktree.as_deref());
                recorded.extend(paths.map(|w| (real(&expand_tilde(w)), n.title.clone())));
            }
        }
    }
    let folders = all
        .iter()
        .filter(|p| is_claude(&p.command))
        .filter_map(|p| crate::pty::cwd_of(p.pid))
        .map(|d| real(&d))
        .collect();
    InUse {
        running,
        recorded,
        folders,
    }
}

impl InUse {
    /// Why a worktree of `folder` can't be removed now, if it can't.
    fn blocks(&self, folder: &TaskFolder, worktree: &Path) -> Option<String> {
        let its_claude = Owner {
            plan: folder.plan.clone(),
            subtask: Some(folder.subtask.clone()),
        };
        if self.running.contains(&its_claude) {
            return Some("Its Claude is running".into());
        }
        let worktree = real(worktree);
        if let Some((_, title)) = self.recorded.iter().find(|(p, _)| *p == worktree) {
            return Some(format!("The Claude of “{title}” is running and uses it"));
        }
        self.folders
            .iter()
            .any(|d| d.starts_with(&worktree))
            .then(|| "A Claude is running in it".into())
    }
}

// --- the overview -------------------------------------------------------------------------

fn pr_state(known: &serde_json::Map<String, serde_json::Value>, key: &str) -> Option<String> {
    known
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .and_then(|(_, v)| v["state"].as_str())
        .map(String::from)
}

fn overview(data: &Path, known: Known, measuring: bool, freeing: bool) -> Result<Overview, String> {
    let all = processes()?;
    let reading = read_plans(data);
    let used = in_use(&reading, &all);

    let mut plans: Vec<PlanUse> = Vec::new();
    let mut nodes = HashMap::new();
    let mut states = serde_json::Map::new();
    for f in task_folders(data) {
        if plans.last().is_none_or(|p| p.id != f.plan) {
            let plan = reading.plans.iter().find(|p| p.id == f.plan);
            nodes = plan
                .and_then(|p| p.graph().ok())
                .map(|g| g.nodes.into_iter().map(|n| (n.id.clone(), n)).collect())
                .unwrap_or_default();
            states = plan.map(koda_plans::prs::known).unwrap_or_default();
            plans.push(PlanUse {
                id: f.plan.clone(),
                title: plan.map(title_of),
                subtasks: Vec::new(),
            });
        }
        let node = nodes.get(&f.subtask);
        let prs = node
            .map(|n| n.prs.as_slice())
            .unwrap_or_default()
            .iter()
            .filter_map(|pr| {
                let number = pr.number?;
                Some(PrUse {
                    repo: pr.repo.clone(),
                    number,
                    state: pr_state(&states, &format!("{}#{number}", pr.repo)),
                })
            })
            .collect();
        let worktrees = f
            .worktrees
            .iter()
            .map(|w| {
                let (repo, branch) = repo_and_branch(w);
                WorktreeUse {
                    path: w.to_string_lossy().into_owned(),
                    name: w
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                    repo,
                    branch,
                    blocked: used.blocks(&f, w),
                }
            })
            .collect();
        let subtask = SubtaskUse {
            title: node.map_or_else(|| f.subtask.clone(), |n| n.title.clone()),
            status: node.map(|n| n.status.clone()),
            prs,
            folder: f.path.to_string_lossy().into_owned(),
            worktrees,
            id: f.subtask,
        };
        if let Some(p) = plans.last_mut() {
            p.subtasks.push(subtask);
        }
    }

    Ok(Overview {
        plans,
        claudes: claudes(&all, &reading),
        sizes: known.sizes,
        checks: known.checks,
        measuring,
        freeing: freeing.then(|| trash(data).iter().map(|(_, bytes)| bytes).sum()),
    })
}

fn title_of(p: &Plan) -> String {
    p.story()
        .ok()
        .and_then(|s| Some(s.get("title")?.as_str()?.to_string()))
        .unwrap_or_else(|| "Untitled plan".into())
}

/// The Claudes this app started, and these plans' in any terminal, the biggest first.
fn claudes(all: &[Process], reading: &Reading) -> Vec<ClaudeUse> {
    let ours = i32::try_from(std::process::id())
        .map(|pid| tree(all, pid))
        .unwrap_or_default();
    let mut counted: HashSet<i32> = HashSet::new();
    let mut out = Vec::new();
    // A Claude that another one started comes with it: a parent's pid is
    // usually lower, but pids wrap, so ask who's inside whom instead.
    let found: Vec<&Process> = all
        .iter()
        .filter(|p| is_claude(&p.command))
        .filter(|p| {
            ours.contains(&p.pid)
                || session_of(&p.command).is_some_and(|s| reading.owners.contains_key(s))
        })
        .collect();
    let trees: Vec<(&Process, HashSet<i32>)> =
        found.iter().map(|p| (*p, tree(all, p.pid))).collect();
    for (p, mine) in &trees {
        if trees
            .iter()
            .any(|(q, t)| q.pid != p.pid && t.contains(&p.pid))
        {
            continue;
        }
        let bytes = all
            .iter()
            .filter(|c| mine.contains(&c.pid) && counted.insert(c.pid))
            .map(memory_of)
            .sum();
        let owner = session_of(&p.command).and_then(|s| reading.owners.get(s));
        let plan = owner.and_then(|o| reading.plans.iter().find(|q| q.id == o.plan));
        let subtask = owner.and_then(|o| o.subtask.clone()).map(|id| {
            plan.and_then(|q| q.graph().ok())
                .and_then(|g| g.nodes.into_iter().find(|n| n.id == id))
                .map_or(id, |n| n.title)
        });
        out.push(ClaudeUse {
            plan: plan.map(title_of),
            subtask,
            bytes,
        });
    }
    out.sort_by_key(|c| std::cmp::Reverse(c.bytes));
    out
}

// --- measuring ----------------------------------------------------------------------------

/// Bytes a folder takes on disk, as `du` counts them: blocks, a hard-linked
/// file once, no symlinks followed. `skip` are folders left out.
fn disk_use(root: &Path, skip: &HashSet<PathBuf>) -> u64 {
    use std::os::unix::fs::MetadataExt;
    let mut linked: HashSet<(u64, u64)> = HashSet::new();
    let mut total = 0;
    let mut todo = vec![root.to_path_buf()];
    while let Some(dir) = todo.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for e in entries.flatten() {
            let Ok(m) = e.metadata() else { continue };
            if m.is_dir() {
                let path = e.path();
                if skip.contains(&path) {
                    continue;
                }
                todo.push(path);
            } else if m.nlink() > 1 && !linked.insert((m.dev(), m.ino())) {
                continue;
            }
            total += m.blocks() * 512;
        }
    }
    total
}

/// Merged PRs' numbers by their last commit (koda_plans::prs::merged_heads).
type MergedHeads = HashMap<String, u64>;

/// The merged PRs of a plan in the data folder; none when it's gone.
fn merged_heads(data: &Path, plan: &str) -> MergedHeads {
    let all = Plans {
        root: data.join("stories"),
    };
    all.open(plan)
        .map(|p| koda_plans::prs::merged_heads(&p))
        .unwrap_or_default()
}

/// Runs git for a worktree, with the login shell's environment.
struct Git {
    program: PathBuf,
    vars: HashMap<String, String>,
}

impl Git {
    fn new(vars: HashMap<String, String>) -> Result<Git, String> {
        let program = which("git", &vars).ok_or("git was not found on the login shell's PATH")?;
        Ok(Git { program, vars })
    }

    fn run(&self, dir: &Path, args: &[&str]) -> Result<String, String> {
        let out = Command::new(&self.program)
            .arg("-C")
            .arg(dir)
            .args(args)
            .env_clear()
            .envs(&self.vars)
            // Looking mustn't take the index's lock from someone working there.
            .env("GIT_OPTIONAL_LOCKS", "0")
            .stdin(std::process::Stdio::null())
            .output()
            .map_err(|e| format!("git: {e}"))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        } else {
            let err = String::from_utf8_lossy(&out.stderr);
            Err(err.trim().trim_start_matches("fatal: ").to_string())
        }
    }

    fn count(&self, dir: &Path, not: &[&str]) -> Result<usize, String> {
        let args = [&["rev-list", "--count", "HEAD", "--not"], not].concat();
        self.run(dir, &args)?
            .trim()
            .parse()
            .map_err(|_| "git rev-list gave no count".into())
    }

    /// `merged` are the plan's merged PRs, by last commit.
    fn check(&self, worktree: &Path, merged: &MergedHeads) -> Check {
        self.try_check(worktree, merged).unwrap_or_else(|e| Check {
            error: Some(e),
            ..Check::default()
        })
    }

    fn try_check(&self, worktree: &Path, merged: &MergedHeads) -> Result<Check, String> {
        // Not the user's own setting for untracked files: one that hides them would hide a loss.
        let status = self.run(
            worktree,
            &["status", "--porcelain", "-z", "--untracked-files=normal"],
        )?;
        let head = self.run(worktree, &["rev-parse", "HEAD"])?;
        let merged = merged.get(head.trim()).copied();
        let unpushed = match merged {
            Some(_) => 0,
            None => self.count(worktree, &["--remotes"])?,
        };
        let lost = if unpushed == 0 {
            0
        } else {
            self.count(worktree, &["--remotes", "--branches", "--tags"])?
        };
        let files = changed_files(&status);
        let mut h = std::hash::DefaultHasher::new();
        (&status, &head, unpushed, lost).hash(&mut h);
        Ok(Check {
            changes: files.len(),
            files: files.into_iter().take(NAMED_FILES).collect(),
            unpushed,
            lost,
            merged,
            mark: format!("{:016x}", h.finish()),
            error: None,
        })
    }
}

/// The files in `git status --porcelain -z`. A renamed one is followed by the name it had.
fn changed_files(status: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut parts = status.split('\0').filter(|p| !p.is_empty());
    while let Some(entry) = parts.next() {
        let Some((code, file)) = entry.split_at_checked(3) else {
            continue;
        };
        if code.starts_with(['R', 'C']) {
            parts.next();
        }
        out.push(file.to_string());
    }
    out
}

/// One thing to look at, and the key its result is kept by.
enum Job {
    Check {
        worktree: PathBuf,
        merged: Arc<MergedHeads>,
    },
    Measure {
        key: String,
        roots: Vec<PathBuf>,
        skip: HashSet<PathBuf>,
    },
}

/// Claude Code's folders for the conversations of this Koda's plans and subtasks, of all its `projects`.
fn conversation_folders(projects: Vec<PathBuf>, data: &Path) -> Vec<PathBuf> {
    let ours =
        ["stories", "tasks"].map(|d| crate::terminals::claude_project_name(&data.join(d)) + "-");
    projects
        .into_iter()
        .filter(|p| {
            let name = p.file_name().unwrap_or_default().to_string_lossy();
            ours.iter().any(|o| name.starts_with(o))
        })
        .collect()
}

/// A check of every worktree in these folders.
fn check_jobs(data: &Path, folders: &[TaskFolder]) -> Vec<Job> {
    let mut plans: HashMap<&str, Arc<MergedHeads>> = HashMap::new();
    let mut out = Vec::new();
    for f in folders.iter().filter(|f| !f.worktrees.is_empty()) {
        let merged = plans
            .entry(&f.plan)
            .or_insert_with(|| Arc::new(merged_heads(data, &f.plan)));
        out.extend(f.worktrees.iter().map(|w| Job::Check {
            worktree: w.clone(),
            merged: merged.clone(),
        }));
    }
    out
}

/// What to look at, the quick first: every worktree's check, then the sizes
/// that `wanted` says to measure.
fn jobs(
    data: &Path,
    reviews: Vec<PathBuf>,
    projects: Vec<PathBuf>,
    wanted: impl Fn(&str) -> bool,
) -> Vec<Job> {
    let folders = task_folders(data);
    let all_worktrees = || folders.iter().flat_map(|f| &f.worktrees);
    let one = |path: &Path, skip: &[PathBuf]| Job::Measure {
        key: path.to_string_lossy().into_owned(),
        roots: vec![path.to_path_buf()],
        skip: skip.iter().cloned().collect(),
    };
    let named = |key: &str, roots| Job::Measure {
        key: key.into(),
        roots,
        skip: HashSet::new(),
    };
    let mut out = check_jobs(data, &folders);
    let sizes = [
        named(PLANS, vec![data.join("stories")]),
        named(CONVERSATIONS, conversation_folders(projects, data)),
    ]
    .into_iter()
    .chain(folders.iter().map(|f| one(&f.path, &f.worktrees)))
    .chain(all_worktrees().map(|w| one(w, &[])))
    .chain([named(REVIEWS, reviews)]);
    out.extend(sizes.filter(|j| matches!(j, Job::Measure { key, .. } if wanted(key))));
    out
}

/// One result, or the end, for the page.
#[derive(Serialize, Clone, Default)]
struct Progress {
    key: Option<String>,
    size: Option<Size>,
    check: Option<Check>,
    done: usize,
    total: usize,
    finished: bool,
}

fn known_file(data: &Path) -> PathBuf {
    data.join("storage.json")
}

impl Storage {
    /// Read or change what's known, reading it from disk the first time.
    fn with<T>(&self, data: &Path, f: impl FnOnce(&mut Known) -> T) -> T {
        let mut known = self.known.lock().unwrap_or_else(|e| e.into_inner());
        f(known.get_or_insert_with(|| {
            std::fs::read_to_string(known_file(data))
                .ok()
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or_default()
        }))
    }

    /// Keep it for the next time the app runs. Only a cache: failing to is no error.
    fn save(&self, data: &Path) {
        let Ok(text) = self.with(data, |k| serde_json::to_string(k)) else {
            return;
        };
        let tmp = data.join(format!("storage.json.tmp-{}", std::process::id()));
        if std::fs::write(&tmp, text).is_ok() {
            let _ = std::fs::rename(&tmp, known_file(data));
        }
    }

    fn forget(&self, data: &Path, gone: impl Fn(&str) -> bool) {
        self.with(data, |k| {
            k.sizes.retain(|path, _| !gone(path));
            k.checks.retain(|path, _| !gone(path));
        });
        self.save(data);
    }
}

/// Let what the user does go first: measuring reads a lot of small files.
fn run_quietly() {
    #[cfg(target_os = "macos")]
    // SAFETY: sets the calling thread's own scheduling class.
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_UTILITY, 0);
    }
}

fn measure(
    storage: &Storage,
    data: &Path,
    git: &Git,
    jobs: &[Job],
    tell: impl Fn(Progress) + Sync,
) {
    let (next, done) = (AtomicUsize::new(0), AtomicUsize::new(0));
    let total = jobs.len();
    std::thread::scope(|scope| {
        for _ in 0..WORKERS {
            scope.spawn(|| {
                run_quietly();
                while let Some(job) = jobs.get(next.fetch_add(1, Ordering::Relaxed)) {
                    let mut p = Progress {
                        total,
                        ..Progress::default()
                    };
                    match job {
                        Job::Check { worktree, merged } => {
                            let check = git.check(worktree, merged);
                            let key = worktree.to_string_lossy().into_owned();
                            storage.with(data, |k| k.checks.insert(key.clone(), check.clone()));
                            (p.key, p.check) = (Some(key), Some(check));
                        }
                        Job::Measure { key, roots, skip } => {
                            let size = Size {
                                bytes: roots.iter().map(|r| disk_use(r, skip)).sum(),
                                at: now(),
                            };
                            storage.with(data, |k| k.sizes.insert(key.clone(), size));
                            (p.key, p.size) = (Some(key.clone()), Some(size));
                        }
                    }
                    p.done = done.fetch_add(1, Ordering::Relaxed) + 1;
                    tell(p);
                }
            });
        }
    });
}

// --- removing -----------------------------------------------------------------------------

/// A worktree to remove, and the check the user confirmed.
#[derive(Deserialize)]
pub struct Confirmed {
    path: PathBuf,
    seen: Check,
}

/// What removing worktrees looks at, read once for all of them.
struct Removing<'a> {
    data: &'a Path,
    git: &'a Git,
    folders: Vec<TaskFolder>,
    used: InUse,
    /// By plan.
    merged: HashMap<String, MergedHeads>,
    /// For the trash to say how much it holds.
    sizes: &'a BTreeMap<String, Size>,
    /// Held to change a clone's list of worktrees: one at a time.
    listing: Mutex<()>,
}

/// A worktree that's gone, for the plan that recorded it.
struct Gone {
    plan: String,
    path: PathBuf,
    /// Without symlinks, as it was.
    real: PathBuf,
}

/// Remove worktrees of subtasks' folders; their branches stay in the clones.
/// The folders go to the trash, which `free` empties. Returns why each one
/// that stays does, by path.
fn remove_all(
    data: &Path,
    git: &Git,
    items: &[Confirmed],
    sizes: &BTreeMap<String, Size>,
) -> Result<BTreeMap<String, String>, String> {
    let folders = task_folders(data);
    let reading = read_plans(data);
    let merged = folders
        .iter()
        .filter(|f| items.iter().any(|i| f.worktrees.contains(&i.path)))
        .map(|f| f.plan.clone())
        .collect::<HashSet<_>>()
        .into_iter()
        .map(|plan| {
            let heads = merged_heads(data, &plan);
            (plan, heads)
        })
        .collect();
    let all = Removing {
        data,
        git,
        used: in_use(&reading, &processes()?),
        folders,
        merged,
        sizes,
        listing: Mutex::new(()),
    };
    let next = AtomicUsize::new(0);
    let results = Mutex::new((Vec::new(), BTreeMap::new()));
    std::thread::scope(|scope| {
        for _ in 0..WORKERS.min(items.len()) {
            scope.spawn(|| {
                while let Some(item) = items.get(next.fetch_add(1, Ordering::Relaxed)) {
                    let result = all.remove(item);
                    let mut results = results.lock().unwrap_or_else(|e| e.into_inner());
                    match result {
                        Ok(gone) => results.0.push(gone),
                        Err(why) => {
                            let path = item.path.to_string_lossy().into_owned();
                            results.1.insert(path, why);
                        }
                    }
                }
            });
        }
    });
    let (gone, stayed) = results.into_inner().unwrap_or_else(|e| e.into_inner());
    forget_worktrees(&reading, &gone);
    Ok(stayed)
}

impl Removing<'_> {
    /// When the worktree holds something that isn't on GitHub, it must still
    /// be what the user was told.
    fn remove(&self, Confirmed { path, seen }: &Confirmed) -> Result<Gone, String> {
        let folder = self
            .folders
            .iter()
            .find(|f| f.worktrees.contains(path))
            .ok_or("It isn't a worktree in a subtask's folder")?;
        if let Some(why) = self.used.blocks(folder, path) {
            return Err(why);
        }
        let none = MergedHeads::new();
        let merged = self.merged.get(&folder.plan).unwrap_or(&none);
        let check = self.git.check(path, merged);
        if let Some(e) = check.error {
            return Err(format!("git can't tell what's in it: {e}"));
        }
        if !check.is_safe() && check.mark != seen.mark {
            return Err("It changed since you looked: this is how it is now".into());
        }
        let (own, common) = worktree_git_dirs(path).ok_or("It isn't a git worktree")?;
        // As git itself does. Their commits are in the worktree's own git folder, which goes too.
        if check.changes == 0 && own.join("modules").is_dir() {
            return Err("It has submodules, which may hold work of their own".into());
        }

        let real = real(path);
        let _listing = self.listing.lock().unwrap_or_else(|e| e.into_inner());
        let list = self
            .git
            .run(&common, &["worktree", "list", "--porcelain", "-z"])?;
        let inside = list
            .split('\0')
            .filter_map(|l| l.strip_prefix("worktree "))
            .map(|w| self::real(Path::new(w)))
            .find(|w| *w != real && w.starts_with(&real));
        if let Some(w) = inside {
            return Err(format!("Another worktree is inside it: {}", w.display()));
        }

        let target = path.to_string_lossy();
        // Only for what the user agreed to lose: git itself refuses it otherwise.
        let force: &[&str] = if check.changes > 0 { &["--force"] } else { &[] };
        let args = [&["worktree", "remove"], force, &[&target]].concat();
        let bytes = self.sizes.get(target.as_ref()).map_or(0, |s| s.bytes);
        match to_trash(self.data, path, bytes) {
            Ok(moved) => {
                // With the folder gone, this only takes it off the clone's list. A locked one it refuses.
                if let Err(e) = self.git.run(&common, &args) {
                    return Err(match std::fs::rename(&moved, path) {
                        Ok(()) => e,
                        Err(back) => {
                            format!(
                                "{e}. And it couldn't be moved back from {}: {back}",
                                moved.display()
                            )
                        }
                    });
                }
                let _ = std::fs::rename(&moved, moved.with_extension(""));
            }
            // The task folders are on another disk than the trash: git deletes it, file by file.
            Err(e) if e.kind() == std::io::ErrorKind::CrossesDevices => {
                self.git.run(&common, &args)?;
            }
            Err(e) => return Err(format!("couldn't move it to Koda's trash: {e}")),
        }
        Ok(Gone {
            plan: folder.plan.clone(),
            path: path.clone(),
            real,
        })
    }
}

/// Clear removed worktrees from their plans' PRs, whose buttons open them.
fn forget_worktrees(reading: &Reading, gone: &[Gone]) {
    for plan in &reading.plans {
        let gone: Vec<&Gone> = gone.iter().filter(|g| g.plan == plan.id).collect();
        let is_gone = |w: &Option<String>| {
            w.as_deref().is_some_and(|w| {
                let w = expand_tilde(w);
                gone.iter().any(|g| w == g.path || w == g.real)
            })
        };
        let recorded = !gone.is_empty()
            && plan.graph().is_ok_and(|g| {
                g.nodes
                    .iter()
                    .flat_map(|n| &n.prs)
                    .any(|p| is_gone(&p.worktree))
            });
        if !recorded {
            continue;
        }
        let cleared = plan.change_graph_as(&koda_plans::journal::By::user_in_app(), |g| {
            for pr in g.nodes.iter_mut().flat_map(|n| &mut n.prs) {
                if is_gone(&pr.worktree) {
                    pr.worktree = None;
                }
            }
            Ok(())
        });
        if let Err(e) = cleared {
            eprintln!("review-assistant: removed worktrees are still on their PRs: {e}");
        }
    }
}

// --- the trash ----------------------------------------------------------------------------
//
// Deleting a worktree's hundred thousand files takes a while; moving its
// folder doesn't. So removed worktrees go to `<data>/trash`, each named
// `<when>-<n>-<bytes>`, and are deleted from there in the background. What's
// left when Koda quits goes at its next start.

/// On a folder while git hasn't let go of it yet: it may have to go back.
const MOVING: &str = "moving";

fn trash_dir(data: &Path) -> PathBuf {
    data.join("trash")
}

/// Move a folder of `bytes` into the trash, still marked as moving.
fn to_trash(data: &Path, path: &Path, bytes: u64) -> std::io::Result<PathBuf> {
    static COUNT: AtomicUsize = AtomicUsize::new(0);
    let n = COUNT.fetch_add(1, Ordering::Relaxed);
    let when = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let trash = trash_dir(data);
    std::fs::create_dir_all(&trash)?;
    let to = trash.join(format!("{when}-{n}-{bytes}.{MOVING}"));
    std::fs::rename(path, &to)?;
    Ok(to)
}

/// What's to be deleted, and its bytes (0 when they weren't known).
fn trash(data: &Path) -> Vec<(PathBuf, u64)> {
    folders_in(&trash_dir(data))
        .into_iter()
        .filter(|(name, _)| !name.ends_with(MOVING))
        .map(|(name, path)| {
            let bytes = name.rsplit('-').next().and_then(|b| b.parse().ok());
            (path, bytes.unwrap_or(0))
        })
        .collect()
}

/// Delete a folder. One with read-only folders in it (Go's module cache has them) needs them writable first.
fn delete(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    if std::fs::remove_dir_all(dir).is_ok() {
        return Ok(());
    }
    let mut todo = vec![dir.to_path_buf()];
    while let Some(d) = todo.pop() {
        let _ = std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o700));
        let entries = std::fs::read_dir(&d).into_iter().flatten().flatten();
        todo.extend(
            entries
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .map(|e| e.path()),
        );
    }
    std::fs::remove_dir_all(dir)
}

/// Empty the trash, telling how much is left before each folder, then None.
/// The caller has set `freeing`.
fn free(freeing: &AtomicBool, data: &Path, tell: impl Fn(Option<u64>)) {
    let mut failed: HashSet<PathBuf> = HashSet::new();
    loop {
        loop {
            let mut left = trash(data);
            left.retain(|(p, _)| !failed.contains(p));
            let Some((path, _)) = left.first() else { break };
            tell(Some(left.iter().map(|(_, bytes)| bytes).sum()));
            if let Err(e) = delete(path) {
                eprintln!("review-assistant: couldn't delete {}: {e}", path.display());
                failed.insert(path.clone());
            }
        }
        freeing.store(false, Ordering::Release);
        tell(None);
        // One may have come between the last look and saying it's over.
        let more = trash(data).iter().any(|(p, _)| !failed.contains(p));
        if !more || freeing.swap(true, Ordering::AcqRel) {
            return;
        }
    }
}

/// Empty the trash in the background, unless that's under way.
fn start_freeing(app: &AppHandle) {
    let storage = app.state::<Storage>();
    if trash(&data_dir()).is_empty() || storage.freeing.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        run_quietly();
        let tell = |left: Option<u64>| {
            let _ = app.emit_to(APP_WEBVIEW, "storage-freeing", left);
        };
        free(&app.state::<Storage>().freeing, &data_dir(), tell);
    });
}

/// At the start: delete what the last run didn't get to.
pub fn resume_freeing(app: &AppHandle) {
    settle_trash(&data_dir());
    start_freeing(app);
}

/// What was still moving when Koda quit was confirmed too.
fn settle_trash(data: &Path) {
    for (name, path) in folders_in(&trash_dir(data)) {
        if name.ends_with(MOVING) {
            let _ = std::fs::rename(&path, path.with_extension(""));
        }
    }
}

// --- commands -----------------------------------------------------------------------------

async fn off_main<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// The task folders and their worktrees, the running Claudes, and what's known of sizes.
#[tauri::command]
pub async fn storage_overview(app: AppHandle, webview: Webview) -> Result<Overview, String> {
    ensure_app(&webview)?;
    off_main(move || {
        let storage = app.state::<Storage>();
        let data = data_dir();
        let known = storage.with(&data, |k| k.clone());
        overview(
            &data,
            known,
            storage.measuring.load(Ordering::Acquire),
            storage.freeing.load(Ordering::Acquire),
        )
    })
    .await
}

/// Check every worktree and measure, in the background: everything with
/// `all`, else only what has no size yet or an old one. `reviews` are
/// the folders of the review worktrees. Does nothing while it's already at it.
#[tauri::command]
pub fn storage_measure(
    app: AppHandle,
    webview: Webview,
    env: State<'_, ShellEnv>,
    reviews: Vec<String>,
    all: bool,
) -> Result<(), String> {
    ensure_app(&webview)?;
    let vars = env.get();
    let projects = crate::sessions::projects(&vars);
    let git = Git::new(vars)?;
    if app
        .state::<Storage>()
        .measuring
        .swap(true, Ordering::AcqRel)
    {
        return Ok(());
    }
    std::thread::spawn(move || {
        let storage = app.state::<Storage>();
        let data = data_dir();
        let known = storage.with(&data, |k| k.clone());
        let fresh = |key: &str| {
            let size = known.sizes.get(key);
            size.is_some_and(|s| now().saturating_sub(s.at) < STALE_SECS)
        };
        let reviews = reviews.iter().map(|r| expand_tilde(r)).collect();
        let jobs = jobs(&data, reviews, projects, |k| all || !fresh(k));
        let tell = |p: Progress| {
            let _ = app.emit_to(APP_WEBVIEW, "storage-progress", p);
        };
        measure(&storage, &data, &git, &jobs, tell);
        // Folders that are gone, by the user's hand or a Claude's.
        storage.with(&data, |k| {
            let there = |key: &String| !key.starts_with('/') || Path::new(key).is_dir();
            k.sizes.retain(|key, _| there(key));
            k.checks.retain(|key, _| there(key));
        });
        storage.save(&data);
        storage.measuring.store(false, Ordering::Release);
        tell(Progress {
            done: jobs.len(),
            total: jobs.len(),
            finished: true,
            ..Progress::default()
        });
    });
    Ok(())
}

/// Fresh checks of these worktrees, for a dialog about to remove them.
#[tauri::command]
pub async fn storage_check(
    app: AppHandle,
    webview: Webview,
    env: State<'_, ShellEnv>,
    paths: Vec<String>,
) -> Result<BTreeMap<String, Check>, String> {
    ensure_app(&webview)?;
    let git = Git::new(env.get())?;
    off_main(move || {
        let storage = app.state::<Storage>();
        let data = data_dir();
        let mut folders = task_folders(&data);
        for f in &mut folders {
            f.worktrees
                .retain(|w| paths.iter().any(|p| Path::new(p) == w));
        }
        let jobs = check_jobs(&data, &folders);
        measure(&storage, &data, &git, &jobs, |_| {});
        Ok(storage.with(&data, |k| {
            let mut checks = k.checks.clone();
            checks.retain(|key, _| paths.contains(key));
            checks
        }))
    })
    .await
}

/// Remove the worktrees the user confirmed, as `seen` described each to them.
/// Returns why each one that stays does, by path.
#[tauri::command]
pub async fn storage_remove(
    app: AppHandle,
    webview: Webview,
    env: State<'_, ShellEnv>,
    items: Vec<Confirmed>,
) -> Result<BTreeMap<String, String>, String> {
    ensure_app(&webview)?;
    let git = Git::new(env.get())?;
    off_main(move || {
        let data = data_dir();
        let storage = app.state::<Storage>();
        let sizes = storage.with(&data, |k| k.sizes.clone());
        let stayed = remove_all(&data, &git, &items, &sizes)?;
        storage.forget(&data, |path| {
            !stayed.contains_key(path) && items.iter().any(|i| i.path == Path::new(path))
        });
        start_freeing(&app);
        Ok(stayed)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLAN: &str = "p1";
    const GRAPH: &str = r#"{"nodes":[
        {"id":"done-one","title":"Done one","status":"done","prs":[
            {"repo":"acme/api","title":"A PR","number":7,"worktree":"WORKTREE"}]},
        {"id":"other","title":"Other","status":"in_progress","prs":[
            {"repo":"acme/api","title":"Shares it","worktree":"WORKTREE"}]}
    ],"edges":[]}"#;

    /// A data folder with a plan, and a clone with a "GitHub" and a worktree in the subtask's folder.
    struct Fixture {
        root: PathBuf,
        data: PathBuf,
        clone: PathBuf,
        worktree: PathBuf,
        git: Git,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn fixture(name: &str) -> Fixture {
        let root = std::env::temp_dir().join(format!("koda-storage-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let root = real(&root);
        let (data, clone) = (root.join("data"), root.join("clone"));
        let folder = data.join("tasks").join(PLAN).join("done-one");
        let worktree = folder.join("api");
        std::fs::create_dir_all(&folder).unwrap();
        let mut vars: HashMap<String, String> = std::env::vars()
            .filter(|(k, _)| !k.starts_with("GIT_"))
            .collect();
        for who in ["AUTHOR", "COMMITTER"] {
            vars.insert(format!("GIT_{who}_NAME"), "T".into());
            vars.insert(format!("GIT_{who}_EMAIL"), "t@example.com".into());
        }
        vars.insert("GIT_CONFIG_GLOBAL".into(), "/dev/null".into());
        let git = Git::new(vars).unwrap();
        let f = Fixture {
            root,
            data,
            clone,
            worktree,
            git,
        };
        let hub = f.root.join("hub.git").to_string_lossy().into_owned();
        f.git(&f.root, &["init", "-q", "--bare", "hub.git"]);
        f.git(&f.root, &["init", "-q", "-b", "main", "clone"]);
        std::fs::write(f.clone.join("a.txt"), "a").unwrap();
        std::fs::write(f.clone.join(".gitignore"), "ignored\n").unwrap();
        f.git(&f.clone, &["add", "."]);
        f.git(&f.clone, &["commit", "-qm", "one"]);
        f.git(&f.clone, &["remote", "add", "origin", &hub]);
        f.git(&f.clone, &["push", "-q", "origin", "main"]);
        let w = f.worktree.to_string_lossy().into_owned();
        f.git(&f.clone, &["worktree", "add", "-q", "-b", "feat/x", &w]);

        let plan = f.data.join("stories").join(PLAN);
        std::fs::create_dir_all(&plan).unwrap();
        std::fs::write(plan.join("story.json"), r#"{"title":"A plan"}"#).unwrap();
        std::fs::write(plan.join("graph.json"), GRAPH.replace("WORKTREE", &w)).unwrap();
        f
    }

    impl Fixture {
        fn git(&self, dir: &Path, args: &[&str]) -> String {
            self.git.run(dir, args).unwrap()
        }
        fn commit(&self, name: &str) {
            std::fs::write(self.worktree.join(name), name).unwrap();
            self.git(&self.worktree, &["add", "."]);
            self.git(&self.worktree, &["commit", "-qm", name]);
        }
        fn check(&self) -> Check {
            self.git
                .check(&self.worktree, &merged_heads(&self.data, PLAN))
        }
        fn remove(&self, seen: &Check) -> Result<(), String> {
            remove(self, &self.worktree, seen)
        }
        fn trash(&self) -> usize {
            folders_in(&trash_dir(&self.data)).len()
        }
    }

    fn remove(f: &Fixture, path: &Path, seen: &Check) -> Result<(), String> {
        let item = Confirmed {
            path: path.into(),
            seen: seen.clone(),
        };
        let mut stayed = remove_all(&f.data, &f.git, &[item], &BTreeMap::new())?;
        stayed.remove(&*path.to_string_lossy()).map_or(Ok(()), Err)
    }

    #[test]
    fn many_go_at_once_and_one_that_cant_stays_as_it_was() {
        let f = fixture("many");
        let others = ["b", "c", "locked"].map(|name| {
            let w = f.data.join("tasks").join(PLAN).join(name).join("api");
            let args = ["worktree", "add", "-q", "-b", name, &*w.to_string_lossy()];
            f.git(&f.clone, &args);
            w
        });
        f.git(&others[2], &["worktree", "lock", "--reason", "mine", "."]);
        let all = [std::slice::from_ref(&f.worktree), &others].concat();
        let items: Vec<Confirmed> = all
            .iter()
            .map(|path| Confirmed {
                path: path.clone(),
                seen: Check::default(),
            })
            .collect();
        let key = all[0].to_string_lossy().into_owned();
        let sizes = BTreeMap::from([(key, Size { bytes: 7, at: 1 })]);
        let stayed = remove_all(&f.data, &f.git, &items, &sizes).unwrap();
        assert_eq!(stayed.len(), 1, "{stayed:?}");
        let why = &stayed[&*others[2].to_string_lossy()];
        assert!(why.contains("mine"), "{why}");
        assert_eq!(f.git(&others[2], &["status", "--porcelain"]), "");
        assert!(others[2].join("a.txt").exists());
        assert!(all[..3].iter().all(|w| !w.exists()));
        // Only the locked one is still on the clone's list, beside the clone.
        let list = f.git(&f.clone, &["worktree", "list"]);
        assert_eq!(list.lines().count(), 2, "{list}");
        let left = trash(&f.data);
        assert_eq!(left.len(), 3);
        assert_eq!(left.iter().map(|(_, bytes)| bytes).sum::<u64>(), 7);
    }

    #[test]
    fn a_worktree_with_submodules_stays() {
        let f = fixture("submodules");
        let (own, _) = worktree_git_dirs(&f.worktree).unwrap();
        std::fs::create_dir(own.join("modules")).unwrap();
        assert!(f.remove(&f.check()).unwrap_err().contains("submodules"));
        assert!(f.worktree.exists());
    }

    #[test]
    fn the_trash_is_emptied_with_what_a_quit_left() {
        use std::os::unix::fs::PermissionsExt;
        let f = fixture("trash");
        let cache = f.worktree.join("ignored/readonly");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(cache.join("file"), "x").unwrap();
        std::fs::set_permissions(&cache, std::fs::Permissions::from_mode(0o500)).unwrap();
        // A link's target isn't the worktree's.
        std::os::unix::fs::symlink(&f.clone, f.worktree.join("ignored/link")).unwrap();
        f.remove(&f.check()).unwrap();
        // One that Koda quit on before git had let go of it.
        let moving = f.root.join("moving");
        std::fs::create_dir(&moving).unwrap();
        to_trash(&f.data, &moving, 5).unwrap();
        assert_eq!((trash(&f.data).len(), f.trash()), (1, 2));
        settle_trash(&f.data);

        let freeing = AtomicBool::new(true);
        let told = Mutex::new(Vec::new());
        free(&freeing, &f.data, |left| told.lock().unwrap().push(left));
        let told = told.into_inner().unwrap();
        assert_eq!((told.len(), told[0], told[2]), (3, Some(5), None));
        assert_eq!(f.trash(), 0);
        assert!(!freeing.into_inner());
        assert!(f.clone.join("a.txt").exists());
    }

    #[test]
    fn a_clean_worktree_goes_and_its_branch_stays() {
        let f = fixture("clean");
        // Ignored files, such as dependencies, don't hold it back.
        std::fs::write(f.worktree.join("ignored"), "x").unwrap();
        let check = f.check();
        assert!(check.is_safe(), "{check:?}");
        f.remove(&check).unwrap();
        assert!(!f.worktree.exists());
        assert!(f.git(&f.clone, &["branch"]).contains("feat/x"));
        assert!(!f.git(&f.clone, &["worktree", "list"]).contains("tasks"));
        // The PRs that recorded it no longer offer to open it.
        let plan = Plan {
            id: PLAN.into(),
            dir: f.data.join("stories").join(PLAN),
        };
        let graph = plan.graph().unwrap();
        assert!(graph.nodes.iter().all(|n| n.prs[0].worktree.is_none()));
        assert_eq!(graph.nodes[0].prs[0].number, Some(7));
    }

    #[test]
    fn changes_go_only_as_they_were_confirmed() {
        let f = fixture("changes");
        std::fs::write(f.worktree.join("a.txt"), "changed").unwrap();
        std::fs::write(f.worktree.join("new file.txt"), "x").unwrap();
        let check = f.check();
        assert_eq!(check.changes, 2);
        assert_eq!(check.files, ["a.txt", "new file.txt"]);
        assert!(f.remove(&Check::default()).is_err(), "it was never told");
        std::fs::write(f.worktree.join("later.txt"), "x").unwrap();
        let err = f.remove(&check).unwrap_err();
        assert!(err.contains("changed since"), "{err}");
        assert!(f.worktree.join("later.txt").exists());
        f.remove(&f.check()).unwrap();
        assert!(!f.worktree.exists());
    }

    #[test]
    fn tells_commits_a_branch_keeps_from_lost_ones() {
        let f = fixture("commits");
        f.commit("two");
        let on_branch = f.check();
        assert_eq!((on_branch.unpushed, on_branch.lost), (1, 0));
        assert!(!on_branch.is_safe());
        f.git(&f.worktree, &["checkout", "-q", "--detach"]);
        f.commit("three");
        let detached = f.check();
        assert_eq!((detached.unpushed, detached.lost), (2, 1));
        assert!(f.remove(&on_branch).is_err());
        f.git(&f.worktree, &["push", "-q", "origin", "HEAD:refs/heads/x"]);
        f.git(&f.worktree, &["fetch", "-q"]);
        assert!(f.check().is_safe());
    }

    #[test]
    fn a_merged_prs_last_commit_is_safe_and_nothing_after_it() {
        let f = fixture("merged");
        f.commit("two");
        let head = f.git(&f.worktree, &["rev-parse", "HEAD"]);
        let pr = |state: &str| {
            let seen = serde_json::json!({ "acme/api#7": { "state": state, "head": head.trim() } });
            let dir = f.data.join("stories").join(PLAN).join(".claude");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("pr-state.json"), seen.to_string()).unwrap();
        };
        for state in ["open", "closed"] {
            pr(state);
            assert_eq!((f.check().unpushed, f.check().merged), (1, None), "{state}");
        }
        pr("merged");
        let check = f.check();
        assert!(check.is_safe());
        assert_eq!(check.merged, Some(7));
        // A commit after it isn't on GitHub, nor is an uncommitted change.
        f.commit("three");
        let after = f.check();
        assert_eq!((after.unpushed, after.merged), (2, None));
        assert!(f.remove(&check).unwrap_err().contains("changed since"));
        f.git(&f.worktree, &["reset", "-q", "--hard", "HEAD~1"]);
        std::fs::write(f.worktree.join("a.txt"), "changed").unwrap();
        assert!(!f.check().is_safe());
        f.git(&f.worktree, &["checkout", "-q", "a.txt"]);
        f.remove(&f.check()).unwrap();
        assert!(!f.worktree.exists());
    }

    #[test]
    fn only_worktrees_of_task_folders_can_be_removed() {
        let f = fixture("which");
        let task = f.worktree.parent().unwrap();
        let clone = task.join("a-clone");
        f.git(
            &f.root,
            &["clone", "-q", "hub.git", &clone.to_string_lossy()],
        );
        let elsewhere = f.root.join("elsewhere");
        let e = elsewhere.to_string_lossy();
        f.git(&f.clone, &["worktree", "add", "-q", "--detach", &e]);
        let sneaky = task.join("api/../../../../../elsewhere");
        for path in [&clone, &elsewhere, &sneaky, &f.clone, &task.to_path_buf()] {
            let err = remove(&f, path, &Check::default()).unwrap_err();
            assert!(err.contains("isn't a worktree in"), "{path:?}: {err}");
            assert!(path.exists());
        }
    }

    #[test]
    fn a_worktree_with_another_inside_stays() {
        let f = fixture("nested");
        let inner = f.worktree.join("ignored");
        let i = inner.to_string_lossy();
        f.git(&f.clone, &["worktree", "add", "-q", "--detach", &i]);
        std::fs::write(inner.join("work.txt"), "x").unwrap();
        let err = f.remove(&f.check()).unwrap_err();
        assert!(err.contains("Another worktree"), "{err}");
        assert!(inner.join("work.txt").exists());
    }

    #[test]
    fn a_worktree_whose_clone_is_gone_is_shown_but_stays() {
        let f = fixture("orphan");
        std::fs::remove_dir_all(&f.clone).unwrap();
        assert_eq!(
            task_folders(&f.data)[0].worktrees,
            std::slice::from_ref(&f.worktree)
        );
        assert!(f.check().error.is_some());
        assert!(f.remove(&f.check()).is_err());
        assert!(f.worktree.exists());
    }

    fn process(pid: i32, parent: i32, command: &str) -> Process {
        Process {
            pid,
            parent,
            rss: 1,
            command: command.into(),
        }
    }

    #[test]
    fn a_running_claude_keeps_its_worktrees() {
        let f = fixture("running");
        let sessions = r#"[{"id":"s-own","kind":"task","node":"done-one"},
            {"id":"s-other","kind":"task","node":"other"},{"id":"s-plan","kind":"first"}]"#;
        let file = f.data.join("stories").join(PLAN).join("sessions.json");
        std::fs::write(file, sessions).unwrap();
        let reading = read_plans(&f.data);
        let folder = &task_folders(&f.data)[0];
        let why = |command: &str| {
            in_use(&reading, &[process(-1, 1, command)]).blocks(folder, &f.worktree)
        };
        assert_eq!(
            why("/x/claude --resume s-own --system-prompt-snapshot off").unwrap(),
            "Its Claude is running"
        );
        assert!(
            why("claude hi there --session-id s-other")
                .unwrap()
                .contains("“Other”")
        );
        assert_eq!(why("claude --resume s-plan"), None);
        assert_eq!(why("claude --resume someone-elses"), None);
        // Naming the conversation isn't running it.
        assert_eq!(why("koda send plan --resume s-own"), None);
    }

    #[test]
    fn reads_ps() {
        let text = "    1     0   3000 /sbin/launchd\n 4552  1  166912 /Users/x/.local/bin/claude --resume abc\nnoise\n";
        assert_eq!(
            parse_ps(text),
            [
                Process {
                    rss: 3000 * 1024,
                    ..process(1, 0, "/sbin/launchd")
                },
                Process {
                    rss: 166912 * 1024,
                    ..process(4552, 1, "/Users/x/.local/bin/claude --resume abc")
                },
            ]
        );
        assert!(is_claude("node /opt/bin/claude -p"));
        assert!(!is_claude("grep claude"));
        assert!(!is_claude("node /x/.claude/plugins/mcp.mjs"));
        assert!(processes().is_ok_and(|all| all.iter().any(|p| memory_of(p) > 0)));
    }

    #[test]
    fn counts_a_claude_with_what_it_started() {
        let all = [
            process(10, 1, "claude"),
            process(11, 10, "node mcp"),
            process(12, 11, "sh"),
            process(20, 1, "claude"),
        ];
        assert_eq!(tree(&all, 10), HashSet::from([10, 11, 12]));
    }

    #[test]
    fn measures_a_folder_without_its_worktrees() {
        let f = fixture("sizes");
        let folder = f.worktree.parent().unwrap().to_path_buf();
        let none = HashSet::new();
        std::fs::write(folder.join("report.bin"), vec![1; 200_000]).unwrap();
        std::fs::write(f.worktree.join("big.bin"), vec![1; 900_000]).unwrap();
        let rest = disk_use(&folder, &HashSet::from([f.worktree.clone()]));
        assert!((200_000..300_000).contains(&rest), "{rest}");
        let all = disk_use(&folder, &none);
        assert!(all >= rest + 900_000);
        // A second name for the same file, and a link to a folder, take no more.
        std::fs::hard_link(folder.join("report.bin"), folder.join("again.bin")).unwrap();
        std::os::unix::fs::symlink(&f.clone, folder.join("link")).unwrap();
        assert!(disk_use(&folder, &none) < all + 100_000);
    }

    #[test]
    fn measuring_fills_in_the_overview_and_is_kept() {
        let f = fixture("measure");
        let projects = f.root.join("projects");
        let ours = crate::terminals::claude_project_name(&f.data.join("tasks/p1/done-one"));
        for name in [ours.as_str(), "-Users-someone-code"] {
            std::fs::create_dir_all(projects.join(name)).unwrap();
        }
        let conversations = conversation_folders(
            vec![projects.join(&ours), projects.join("-Users-x")],
            &f.data,
        );
        assert_eq!(conversations, [projects.join(&ours)]);

        let storage = Storage::default();
        let jobs = jobs(&f.data, vec![f.root.join("none")], conversations, |k| {
            k != REVIEWS
        });
        let told = AtomicUsize::new(0);
        measure(&storage, &f.data, &f.git, &jobs, |_| {
            told.fetch_add(1, Ordering::Relaxed);
        });
        // The worktree's check and size, its folder's rest, the plans, the conversations.
        assert_eq!(told.into_inner(), 5);
        storage.save(&f.data);

        let known = Storage::default().with(&f.data, |k| k.clone());
        let seen = overview(&f.data, known, false, false).unwrap();
        let subtask = &seen.plans[0].subtasks[0];
        assert_eq!(seen.plans[0].title.as_deref(), Some("A plan"));
        assert_eq!(subtask.title, "Done one");
        assert_eq!(subtask.status.as_deref(), Some("done"));
        let w = &subtask.worktrees[0];
        assert_eq!(
            (w.repo.as_str(), w.branch.as_deref()),
            ("clone", Some("feat/x"))
        );
        assert!(seen.sizes[&w.path].bytes > 0);
        assert!(seen.checks[&w.path].is_safe());
        assert!(!seen.sizes.contains_key(REVIEWS));
    }

    #[test]
    fn names_changed_files() {
        assert_eq!(
            changed_files(" M a.txt\0R  new.txt\0old.txt\0?? with space\0"),
            ["a.txt", "new.txt", "with space"]
        );
        assert!(changed_files("").is_empty());
    }

    #[test]
    fn reads_origin() {
        let config = "[remote \"fork\"]\n\turl = a\n[remote \"origin\"]\n\turl = git@github.com:acme/api.git\n";
        assert_eq!(origin_url(config), Some("git@github.com:acme/api.git"));
        assert_eq!(origin_url("[core]\n"), None);
    }
}
