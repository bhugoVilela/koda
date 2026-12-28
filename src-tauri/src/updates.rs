//! Settings › Updates: Koda updates itself by building its clone's master
//! again. `build_info` is what the running app was built from, recorded by
//! build.rs. Building an update happens in a throwaway shallow clone of the
//! clone's `origin/master`, or of its local `master` when that has commits
//! not pushed yet, `<data dir>/update/src`, deleted once it's built; the
//! clone's working tree is never touched, so only committed work is built.
//! Rust's compile cache (`update/target`) is kept, so later builds only
//! recompile Koda itself. The built app waits in `update/Koda.app`.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State, Webview};

use crate::env::{ShellEnv, which};
use crate::{APP_WEBVIEW, ensure_app, store};

/// The git worktree this was built in; None in the clone itself.
pub const WORKTREE: Option<&str> = option_env!("KODA_WORKTREE");

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BuildInfo {
    /// The commit it was built from; None when it wasn't built in a git clone.
    pub commit: Option<&'static str>,
    pub subject: Option<&'static str>,
    /// When that commit was made, in unix seconds.
    pub committed_at: Option<u64>,
    /// The branch checked out then; None on a detached HEAD.
    pub branch: Option<&'static str>,
    /// Built with changes that weren't committed.
    pub changes: bool,
    /// The clone it was built from.
    pub clone: Option<&'static str>,
    /// The worktree of that clone it was built in, if it was one.
    pub worktree: Option<&'static str>,
    /// Koda Dev, which runs from the clone and doesn't update itself.
    pub dev: bool,
    /// The app Koda is running from, when it's not in an Applications folder (a build folder, say).
    pub running_from: Option<String>,
    /// Where updates go instead, then: /Applications.
    pub installs_to: Option<String>,
}

pub fn build_info() -> BuildInfo {
    BuildInfo {
        commit: option_env!("KODA_COMMIT"),
        subject: option_env!("KODA_COMMIT_SUBJECT").filter(|s| !s.is_empty()),
        committed_at: option_env!("KODA_COMMIT_TIME").and_then(|t| t.parse().ok()),
        branch: option_env!("KODA_BRANCH").filter(|b| !b.is_empty()),
        changes: option_env!("KODA_CLEAN") == Some("0"),
        clone: option_env!("KODA_CLONE"),
        worktree: WORKTREE,
        dev: cfg!(debug_assertions),
        running_from: None,
        installs_to: None,
    }
}

#[tauri::command]
pub fn koda_build_info(webview: Webview) -> Result<BuildInfo, String> {
    ensure_app(&webview)?;
    let mut info = build_info();
    if !info.dev
        && let Some(running) = std::env::current_exe().ok().and_then(|e| bundle_of(&e))
    {
        let (to, leftover) = install_target(&running, Path::new(APPLICATIONS));
        if leftover.is_some() {
            info.running_from = Some(running.to_string_lossy().into_owned());
            info.installs_to = Some(to.to_string_lossy().into_owned());
        }
    }
    Ok(info)
}

// --- building an update -----------------------------------------------------

/// How many of the log's last lines Settings shows.
const TAIL: usize = 8;

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum JobState {
    #[default]
    Idle,
    Building,
    Built,
    Failed,
    Cancelled,
}

/// Which master an update is built from.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// The clone's `origin/master`, as the last check fetched it.
    #[default]
    Origin,
    /// The clone's own `master` branch: commits there that aren't pushed yet.
    Local,
}

impl Source {
    /// The ref fetched from the clone.
    fn git_ref(self) -> &'static str {
        match self {
            Source::Origin => "refs/remotes/origin/master",
            Source::Local => "refs/heads/master",
        }
    }
    fn name(self) -> &'static str {
        match self {
            Source::Origin => "master",
            Source::Local => "your local master",
        }
    }
}

/// What to build: the clone, which master, and the commit the check showed.
pub struct Target {
    pub clone: String,
    pub source: Source,
    /// The commit Settings offered. Required for `Local`, whose build stops
    /// if the branch has moved since, so it's never more than was shown.
    pub commit: Option<String>,
    /// What the running Koda was built from: a local build must contain it.
    pub built: Option<String>,
}

/// The update being built, or the last one.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub state: JobState,
    /// What it's doing, in a few words.
    pub phase: Option<String>,
    /// The log's last lines.
    pub lines: VecDeque<String>,
    pub error: Option<String>,
    /// Which master it's built from.
    pub from: Source,
    /// The commit being built.
    pub commit: Option<String>,
    pub subject: Option<String>,
    /// The built app, once it's built.
    pub app: Option<String>,
    pub log: Option<String>,
    /// Unix seconds.
    pub started_at: Option<u64>,
    pub finished_at: Option<u64>,
    #[serde(skip)]
    pgid: Option<u32>,
    #[serde(skip)]
    cancelled: bool,
}

#[derive(Default, Clone)]
pub struct Updates(Arc<Mutex<Job>>);

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Where an update is built.
pub struct Dirs {
    pub root: PathBuf,
}

impl Dirs {
    pub fn src(&self) -> PathBuf {
        self.root.join("src")
    }
    pub fn target(&self) -> PathBuf {
        self.root.join("target")
    }
    pub fn app(&self) -> PathBuf {
        self.root.join("Koda.app")
    }
    pub fn log(&self) -> PathBuf {
        self.root.join("build.log")
    }
}

/// Colours and cursor moves, which some tools print even into a pipe.
fn strip_ansi(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
        } else if c != '\r' {
            out.push(c);
        }
    }
    out
}

/// What a line of the build's output says it's doing, if it's a new phase.
fn phase_of(line: &str) -> Option<&'static str> {
    let l = line.trim_start();
    if l.starts_with("Running beforeBuildCommand") || l.starts_with("vite v") {
        Some("Building the interface")
    } else if l.starts_with("Compiling ") {
        Some("Compiling")
    } else if l.starts_with("Bundling ") || l.starts_with("Finished `release`") {
        Some("Bundling the app")
    } else {
        None
    }
}

/// A line that says what went wrong: npm's (past its blank `npm error` lines) or cargo's.
fn error_line(line: &str) -> Option<&str> {
    let l = line.trim();
    let text = l
        .strip_prefix("npm error")
        .or_else(|| l.strip_prefix("npm ERR!"));
    match text {
        Some(t) => {
            let t = t.trim();
            (!t.is_empty() && !t.starts_with("code ")).then_some(t)
        }
        None => (l.starts_with("error:") || l.starts_with("error[")).then_some(l),
    }
}

/// npm ci refused because the lock file isn't in sync for this npm. npm
/// versions disagree on that: one skips another platform's optional packages'
/// dependencies, another wants them listed.
fn lock_out_of_sync(errors: &[String]) -> bool {
    errors
        .iter()
        .any(|e| e.contains("are in sync") || e.starts_with("Missing: "))
}

struct Run<'a> {
    job: &'a Updates,
    app: &'a AppHandle,
    env: &'a HashMap<String, String>,
    log: std::fs::File,
    /// The last step's error lines, for its failure message.
    errors: Vec<String>,
}

impl Run<'_> {
    fn update(&self, f: impl FnOnce(&mut Job)) {
        let snapshot = {
            let mut job = self.job.0.lock().unwrap();
            f(&mut job);
            job.clone()
        };
        let _ = self.app.emit_to(APP_WEBVIEW, "koda-update", snapshot);
    }

    fn phase(&self, phase: &str) {
        let _ = writeln!(&self.log, "\n== {phase}");
        self.update(|j| j.phase = Some(phase.into()));
    }

    /// Run a step to the end, its output going to the log and the tail. Fails with `what`.
    fn step(
        &mut self,
        program: &str,
        args: &[&str],
        cwd: &Path,
        extra: &[(&str, String)],
        what: &str,
    ) -> Result<(), String> {
        if self.job.0.lock().unwrap().cancelled {
            return Err("Cancelled".into());
        }
        let exe = which(program, self.env)
            .ok_or_else(|| format!("{program} isn't on your login shell's PATH"))?;
        let _ = writeln!(&self.log, "$ {program} {}", args.join(" "));
        self.errors.clear();
        let mut child = Command::new(exe)
            .args(args)
            .current_dir(cwd)
            .env_clear()
            .envs(self.env)
            .envs(extra.iter().map(|(k, v)| (*k, v.as_str())))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // Its own process group, so Cancel stops npm, vite and cargo together.
            .process_group(0)
            .spawn()
            .map_err(|e| format!("{what}: {e}"))?;
        self.job.0.lock().unwrap().pgid = Some(child.id());
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let readers: Vec<_> = [
            child
                .stdout
                .take()
                .map(|o| Box::new(o) as Box<dyn std::io::Read + Send>),
            child
                .stderr
                .take()
                .map(|e| Box::new(e) as Box<dyn std::io::Read + Send>),
        ]
        .into_iter()
        .flatten()
        .map(|pipe| {
            let tx = tx.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(pipe).lines().map_while(Result::ok) {
                    let _ = tx.send(line);
                }
            })
        })
        .collect();
        drop(tx);
        for line in rx {
            let line = strip_ansi(&line);
            let _ = writeln!(&self.log, "{line}");
            if line.trim().is_empty() {
                continue;
            }
            if let Some(e) = error_line(&line)
                && self.errors.len() < 50
            {
                self.errors.push(e.to_string());
            }
            let phase = phase_of(&line);
            self.update(|j| {
                if let Some(p) = phase {
                    j.phase = Some(p.into());
                }
                j.lines.push_back(line);
                while j.lines.len() > TAIL {
                    j.lines.pop_front();
                }
            });
        }
        for r in readers {
            let _ = r.join();
        }
        let status = child.wait().map_err(|e| format!("{what}: {e}"))?;
        let mut job = self.job.0.lock().unwrap();
        job.pgid = None;
        if job.cancelled {
            return Err("Cancelled".into());
        }
        if !status.success() {
            let code = status.code().map_or("signal".into(), |c| c.to_string());
            // The first thing it said went wrong: the tail is often only where the full log went.
            return Err(match self.errors.first() {
                Some(e) => format!("{what} (exit {code}): {e}"),
                None => format!("{what} (exit {code})"),
            });
        }
        Ok(())
    }

    fn output(&self, program: &str, args: &[&str], cwd: &Path) -> Option<String> {
        let out = Command::new(which(program, self.env)?)
            .args(args)
            .current_dir(cwd)
            .env_clear()
            .envs(self.env)
            .output()
            .ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
    }
}

/// Build master from the clone into `dirs.app()`.
fn build(
    job: &Updates,
    app: &AppHandle,
    env: &HashMap<String, String>,
    target: &Target,
    dirs: &Dirs,
) -> Result<(), String> {
    let clone = target.clone.as_str();
    let what = target.source.name();
    let missing: Vec<_> = ["git", "node", "npm", "cargo"]
        .into_iter()
        .filter(|p| which(p, env).is_none())
        .collect();
    if !missing.is_empty() {
        return Err(format!(
            "Building Koda needs {}, which your login shell can't find.",
            missing.join(", ")
        ));
    }
    std::fs::create_dir_all(&dirs.root).map_err(|e| e.to_string())?;
    let log = std::fs::File::create(dirs.log()).map_err(|e| e.to_string())?;
    let mut run = Run {
        job,
        app,
        env,
        log,
        errors: Vec::new(),
    };
    let src = dirs.src();

    run.phase(&format!("Getting {what}"));
    if target.source == Source::Local {
        // Never back, never dropping a commit: the local master must have Koda's.
        let (Some(built), Some(commit)) = (&target.built, &target.commit) else {
            return Err("Building your local master needs the commits to compare.".into());
        };
        run.step(
            "git",
            &["-C", clone, "merge-base", "--is-ancestor", built, commit],
            &dirs.root,
            &[],
            "Your local master doesn't have the commit Koda was built from",
        )?;
    }
    let _ = std::fs::remove_dir_all(&src);
    std::fs::create_dir_all(&src).map_err(|e| e.to_string())?;
    let source = format!("file://{clone}");
    run.step(
        "git",
        &["init", "-q"],
        &src,
        &[],
        "Couldn't make the build folder",
    )?;
    run.step(
        "git",
        &[
            "fetch",
            "-q",
            "--depth",
            "1",
            "--no-tags",
            &source,
            target.source.git_ref(),
        ],
        &src,
        &[],
        &format!("Couldn't get {what} from the clone"),
    )?;
    run.step(
        "git",
        &["checkout", "-q", "--detach", "FETCH_HEAD"],
        &src,
        &[],
        &format!("Couldn't check out {what}"),
    )?;
    let commit = run.output("git", &["rev-parse", "HEAD"], &src);
    let subject = run.output("git", &["log", "-1", "--format=%s"], &src);
    if target.source == Source::Local
        && let Some(want) = &target.commit
        && commit.as_ref() != Some(want)
    {
        return Err(format!(
            "Your local master has moved since the check (it's {} now): check again.",
            commit.as_deref().map_or("gone", |c| &c[..c.len().min(7)])
        ));
    }
    run.update(|j| {
        j.commit = commit;
        j.subject = subject;
    });

    run.phase("Installing packages");
    if let Err(e) = run.step(
        "npm",
        &["ci", "--no-audit", "--no-fund"],
        &src,
        &[],
        "npm ci failed",
    ) {
        if !lock_out_of_sync(&run.errors) {
            return Err(e);
        }
        // This copy is thrown away after the build: npm install fills in what the lock file lacks.
        let _ = writeln!(
            &run.log,
            "npm ci says the lock file isn't in sync for this npm; installing with npm install instead."
        );
        run.step(
            "npm",
            &["install", "--no-audit", "--no-fund"],
            &src,
            &[],
            "npm install failed",
        )?;
    }

    run.phase("Building");
    let extra = [
        (
            "CARGO_TARGET_DIR",
            dirs.target().to_string_lossy().into_owned(),
        ),
        // The deleted copy isn't the clone: the next check fetches from the real one.
        ("KODA_BUILD_CLONE", target.clone.clone()),
    ];
    run.step(
        "npm",
        &["run", "tauri", "build", "--", "--bundles", "app"],
        &src,
        &extra,
        "The build failed",
    )?;

    let bundles = dirs.target().join("release/bundle/macos");
    let built = std::fs::read_dir(&bundles)
        .map_err(|e| format!("No app in {}: {e}", bundles.display()))?
        .flatten()
        .map(|e| e.path())
        .find(|p| p.extension().is_some_and(|x| x == "app"))
        .ok_or_else(|| format!("The build made no app in {}", bundles.display()))?;
    let _ = std::fs::remove_dir_all(dirs.app());
    std::fs::rename(&built, dirs.app()).map_err(|e| format!("Couldn't keep the built app: {e}"))?;
    Ok(())
}

/// Start building the update, unless one is being built.
pub fn start(
    job: &Updates,
    app: AppHandle,
    env: HashMap<String, String>,
    target: Target,
    dirs: Dirs,
) -> Result<(), String> {
    {
        let mut j = job.0.lock().unwrap();
        if j.state == JobState::Building {
            return Err("Koda is already building an update.".into());
        }
        *j = Job {
            state: JobState::Building,
            phase: Some("Starting".into()),
            from: target.source,
            log: Some(dirs.log().to_string_lossy().into_owned()),
            started_at: Some(now()),
            ..Job::default()
        };
    }
    let job = job.clone();
    std::thread::spawn(move || {
        let result = build(&job, &app, &env, &target, &dirs);
        // The copy is thrown away either way; the compile cache stays.
        let _ = std::fs::remove_dir_all(dirs.src());
        let snapshot = {
            let mut j = job.0.lock().unwrap();
            j.finished_at = Some(now());
            j.phase = None;
            match result {
                Ok(()) => {
                    j.state = JobState::Built;
                    j.app = Some(dirs.app().to_string_lossy().into_owned());
                }
                Err(_) if j.cancelled => j.state = JobState::Cancelled,
                Err(e) => {
                    j.state = JobState::Failed;
                    j.error = Some(e);
                }
            }
            j.clone()
        };
        let _ = app.emit_to(APP_WEBVIEW, "koda-update", snapshot);
    });
    Ok(())
}

pub fn cancel(job: &Updates) {
    let mut j = job.0.lock().unwrap();
    if j.state != JobState::Building {
        return;
    }
    j.cancelled = true;
    if let Some(pgid) = j.pgid {
        let _ = Command::new("/bin/kill")
            .args(["-TERM", &format!("-{pgid}")])
            .status();
    }
}

// --- installing it -----------------------------------------------------------

/// The `.app` a binary runs from: `Koda.app/Contents/MacOS/<binary>`.
pub fn bundle_of(exe: &Path) -> Option<PathBuf> {
    let bundle = exe.parent()?.parent()?.parent()?;
    (bundle.extension().is_some_and(|e| e == "app") && exe.parent()?.ends_with("Contents/MacOS"))
        .then(|| bundle.to_path_buf())
}

const APPLICATIONS: &str = "/Applications";

/// Where an update goes: where Koda runs, when that's an Applications folder.
/// Run from anywhere else (a build folder, the Desktop), it goes in
/// `applications`, and the copy Koda ran from is the leftover to clear away,
/// so there's one Koda, the one `koda` and Spotlight find.
pub fn install_target(running: &Path, applications: &Path) -> (PathBuf, Option<PathBuf>) {
    let in_applications = running
        .parent()
        .and_then(|p| p.file_name())
        .is_some_and(|n| n == "Applications");
    if in_applications {
        return (running.to_path_buf(), None);
    }
    let name = running
        .file_name()
        .map_or_else(|| "Koda.app".into(), |n| n.to_os_string());
    (applications.join(name), Some(running.to_path_buf()))
}

/// The copy Koda ran from, once the update is in /Applications: deleted when
/// it's build output (`…/bundle/macos/`, made again by any build), otherwise
/// moved to the Trash, in case it was kept there on purpose. Says what it did.
pub fn clear_away(leftover: &Path, trash: &Path) -> Result<String, String> {
    let built = leftover
        .parent()
        .is_some_and(|p| p.ends_with("bundle/macos"));
    if built {
        std::fs::remove_dir_all(leftover).map_err(|e| e.to_string())?;
        return Ok(format!("Deleted the build in {}", leftover.display()));
    }
    let name = leftover
        .file_name()
        .map_or_else(|| "Koda.app".into(), |n| n.to_string_lossy().into_owned());
    let mut to = trash.join(&name);
    let mut n = 2;
    while to.exists() {
        to = trash.join(format!("{} {n}.app", name.trim_end_matches(".app")));
        n += 1;
    }
    std::fs::rename(leftover, &to).map_err(|e| e.to_string())?;
    Ok(format!("Moved {} to the Trash", leftover.display()))
}

/// Put the built app `new` where `bundle` is (there may be nothing there
/// yet), and remove both the old app and `new`. The new one is copied in
/// beside the old first (it may be on another volume), so a failure leaves
/// the old app where it was.
pub fn swap(new: &Path, bundle: &Path, binary: &str) -> Result<(), String> {
    if !new.join("Contents/MacOS").join(binary).exists() {
        return Err(format!(
            "{} doesn't look like a build of Koda.",
            new.display()
        ));
    }
    let parent = bundle
        .parent()
        .ok_or_else(|| format!("{} has no folder", bundle.display()))?;
    let name = bundle
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Koda.app".into());
    let staged = parent.join(format!(".{name}.new"));
    let old = parent.join(format!(".{name}.old"));
    let _ = std::fs::remove_dir_all(&staged);
    let _ = std::fs::remove_dir_all(&old);
    let copied = Command::new("/usr/bin/ditto")
        .arg(new)
        .arg(&staged)
        .output()
        .map_err(|e| e.to_string())?;
    if !copied.status.success() {
        let _ = std::fs::remove_dir_all(&staged);
        return Err(format!(
            "Couldn't copy the new Koda into {}: {}",
            parent.display(),
            String::from_utf8_lossy(&copied.stderr).trim()
        ));
    }
    let had_old = bundle.exists();
    if had_old && let Err(e) = std::fs::rename(bundle, &old) {
        let _ = std::fs::remove_dir_all(&staged);
        return Err(format!("Couldn't move the old Koda aside: {e}"));
    }
    if let Err(e) = std::fs::rename(&staged, bundle) {
        if had_old {
            let _ = std::fs::rename(&old, bundle);
        }
        let _ = std::fs::remove_dir_all(&staged);
        return Err(format!("Couldn't put the new Koda in place: {e}"));
    }
    // The running binary was in the old app; on macOS it keeps running without its file.
    let _ = std::fs::remove_dir_all(&old);
    let _ = std::fs::remove_dir_all(new);
    Ok(())
}

/// Open `bundle` again once this process has quit: a detached helper waits for it.
fn relaunch(bundle: &Path) -> Result<(), String> {
    Command::new("/bin/sh")
        .args([
            "-c",
            "while /bin/kill -0 \"$0\" 2>/dev/null; do sleep 0.2; done; exec /usr/bin/open \"$1\"",
        ])
        .arg(std::process::id().to_string())
        .arg(bundle)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Couldn't arrange to reopen Koda: {e}"))
}

/// Install the built update and restart into it.
#[tauri::command]
pub fn koda_update_install(
    app: AppHandle,
    webview: Webview,
    job: State<'_, Updates>,
) -> Result<(), String> {
    ensure_app(&webview)?;
    if cfg!(debug_assertions) {
        return Err("Koda Dev doesn't install updates: it runs from your clone.".into());
    }
    let built = {
        let j = job.0.lock().unwrap();
        if j.state != JobState::Built {
            return Err("There's no built update to install.".into());
        }
        PathBuf::from(j.app.clone().unwrap_or_default())
    };
    let exe = std::env::current_exe().map_err(|e| format!("Can't find Koda's own binary: {e}"))?;
    let running =
        bundle_of(&exe).ok_or("Koda isn't running from an app, so it can't replace itself.")?;
    let at = running.to_string_lossy();
    if at.contains("/AppTranslocation/") || at.starts_with("/Volumes/") {
        return Err("Move Koda to your Applications folder first, then open it from there.".into());
    }
    let binary = exe
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    // Run from a build folder (say): the update goes in /Applications, and that copy goes.
    let (bundle, leftover) = install_target(&running, Path::new(APPLICATIONS));
    swap(&built, &bundle, &binary)?;
    if let Some(old) = leftover {
        // The running binary is in it; on macOS it keeps running without its files.
        let done = clear_away(&old, &crate::env::home().join(".Trash"));
        let mut log = std::fs::OpenOptions::new()
            .append(true)
            .open(update_dirs().log())
            .ok();
        if let Some(l) = log.as_mut() {
            let _ = writeln!(l, "\n== Installed in {}", bundle.display());
            let _ = writeln!(
                l,
                "{}",
                done.unwrap_or_else(|e| format!("Couldn't clear away {}: {e}", old.display()))
            );
        }
    }
    *job.0.lock().unwrap() = Job::default();
    relaunch(&bundle)?;
    // Let this call answer before quitting; quitting ends the Claudes running in Koda.
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(300));
        app.exit(0);
    });
    Ok(())
}

pub fn update_dirs() -> Dirs {
    Dirs {
        root: store::data_dir().join("update"),
    }
}

#[tauri::command]
pub fn koda_update_state(webview: Webview, job: State<'_, Updates>) -> Result<Job, String> {
    ensure_app(&webview)?;
    Ok(job.0.lock().unwrap().clone())
}

/// A full commit id, so it can't be taken for an option or a ref.
fn is_sha(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Build an update from `from` (origin/master unless said), expecting `commit`.
#[tauri::command]
pub fn koda_update_build(
    app: AppHandle,
    webview: Webview,
    env: State<'_, ShellEnv>,
    job: State<'_, Updates>,
    from: Option<Source>,
    commit: Option<String>,
) -> Result<(), String> {
    ensure_app(&webview)?;
    let info = build_info();
    let clone = info
        .clone
        .ok_or("Koda wasn't built in a git clone, so it doesn't know what to build.")?;
    if !Path::new(clone).join(".git").exists() {
        return Err(format!("Koda's clone, {clone}, isn't there any more."));
    }
    let source = from.unwrap_or_default();
    if let Some(c) = &commit
        && !is_sha(c)
    {
        return Err(format!("{c} isn't a commit."));
    }
    if source == Source::Local && (commit.is_none() || info.commit.is_none()) {
        return Err(
            "Check for updates first: building your local master needs the commit it showed."
                .into(),
        );
    }
    let target = Target {
        clone: clone.to_string(),
        source,
        commit,
        built: info.commit.map(String::from),
    };
    start(&job, app, env.get(), target, update_dirs())
}

#[tauri::command]
pub fn koda_update_cancel(webview: Webview, job: State<'_, Updates>) -> Result<(), String> {
    ensure_app(&webview)?;
    cancel(&job);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app_at(dir: &Path, marker: &str) -> PathBuf {
        let bin = dir.join("Contents/MacOS");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("review-assistant"), marker).unwrap();
        dir.to_path_buf()
    }

    #[test]
    fn swaps_the_app() {
        let root = std::env::temp_dir().join(format!("koda-swap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let bundle = app_at(&root.join("Applications/Koda.app"), "old");
        let new = app_at(&root.join("update/Koda.app"), "new");
        assert_eq!(
            bundle_of(&bundle.join("Contents/MacOS/review-assistant")),
            Some(bundle.clone())
        );
        assert_eq!(
            bundle_of(Path::new("/x/target/release/review-assistant")),
            None
        );

        swap(&new, &bundle, "review-assistant").unwrap();
        let bin = bundle.join("Contents/MacOS/review-assistant");
        assert_eq!(std::fs::read_to_string(&bin).unwrap(), "new");
        assert!(!new.exists());
        let left: Vec<_> = std::fs::read_dir(root.join("Applications"))
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();
        assert_eq!(left, ["Koda.app"]);

        // Nothing there yet (the first install in /Applications): it's put there.
        let fresh = root.join("Elsewhere/Koda.app");
        let newer = app_at(&root.join("update/Koda.app"), "newer");
        swap(&newer, &fresh, "review-assistant").unwrap();
        assert_eq!(
            std::fs::read_to_string(fresh.join("Contents/MacOS/review-assistant")).unwrap(),
            "newer"
        );

        // Not a build of Koda: nothing changes.
        let odd = root.join("odd.app");
        std::fs::create_dir_all(&odd).unwrap();
        assert!(
            swap(&odd, &bundle, "review-assistant")
                .unwrap_err()
                .contains("doesn't look like")
        );
        assert_eq!(std::fs::read_to_string(&bin).unwrap(), "new");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn installs_in_applications() {
        let apps = Path::new("/Applications");
        let here = Path::new("/Applications/Koda.app");
        assert_eq!(install_target(here, apps), (here.to_path_buf(), None));
        let mine = Path::new("/Users/me/Applications/Koda.app");
        assert_eq!(install_target(mine, apps), (mine.to_path_buf(), None));
        let built = Path::new("/Users/me/code/koda/src-tauri/target/release/bundle/macos/Koda.app");
        assert_eq!(
            install_target(built, apps),
            (apps.join("Koda.app"), Some(built.to_path_buf()))
        );

        let root = std::env::temp_dir().join(format!("koda-clear-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let trash = root.join("Trash");
        std::fs::create_dir_all(&trash).unwrap();
        // A build is deleted.
        let build = app_at(&root.join("target/release/bundle/macos/Koda.app"), "x");
        assert!(clear_away(&build, &trash).unwrap().starts_with("Deleted"));
        assert!(!build.exists());
        // Anywhere else, it goes to the Trash, beside any Koda already there.
        std::fs::create_dir_all(trash.join("Koda.app")).unwrap();
        let desk = app_at(&root.join("Desktop/Koda.app"), "x");
        assert!(clear_away(&desk, &trash).unwrap().contains("Trash"));
        assert!(!desk.exists());
        assert!(
            trash
                .join("Koda 2.app/Contents/MacOS/review-assistant")
                .exists()
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn reads_build_output() {
        assert_eq!(
            strip_ansi("\u{1b}[1m\u{1b}[92m   Compiling\u{1b}[0m koda v0.1.0\r"),
            "   Compiling koda v0.1.0"
        );
        assert_eq!(phase_of("   Compiling serde v1.0"), Some("Compiling"));
        assert_eq!(
            phase_of("    Bundling Koda.app (/x)"),
            Some("Bundling the app")
        );
        assert_eq!(
            phase_of("vite v7.1.0 building for production..."),
            Some("Building the interface")
        );
        assert_eq!(phase_of("warning: unused"), None);
    }

    #[test]
    fn finds_what_went_wrong() {
        let npm = [
            "npm error code EUSAGE",
            "npm error",
            "npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync. Please update your lock file with `npm install` before continuing.",
            "npm error Missing: @emnapi/core@2.0.0-beta.2 from lock file",
        ];
        let errors: Vec<String> = npm
            .iter()
            .filter_map(|l| error_line(l))
            .map(String::from)
            .collect();
        assert_eq!(errors.len(), 2);
        assert!(errors[0].starts_with("`npm ci` can only install"));
        assert!(lock_out_of_sync(&errors));
        assert!(!lock_out_of_sync(&[
            "network request to https://registry.npmjs.org failed".into()
        ]));
        assert_eq!(
            error_line("error[E0063]: missing field `worktree`"),
            Some("error[E0063]: missing field `worktree`")
        );
        assert_eq!(error_line("warning: unused"), None);
    }

    #[test]
    fn builds_from_either_master() {
        // Settings sends "origin" or "local"; a Job says which.
        let local: Source = serde_json::from_str("\"local\"").unwrap();
        assert_eq!(local, Source::Local);
        assert_eq!(local.git_ref(), "refs/heads/master");
        assert_eq!(Source::default().git_ref(), "refs/remotes/origin/master");
        let job = serde_json::to_value(Job::default()).unwrap();
        assert_eq!(job["from"], "origin");
        assert!(is_sha("0123456789abcdef0123456789abcdef01234567"));
        assert!(!is_sha("--upload-pack=x"));
        assert!(!is_sha("master"));
    }

    #[test]
    fn knows_its_commit() {
        // Tests build in the clone, so build.rs found it.
        let info = build_info();
        let commit = info.commit.expect("built in a git clone");
        assert_eq!(commit.len(), 40, "{commit}");
        assert!(info.committed_at.is_some_and(|t| t > 1_700_000_000));
        assert!(
            std::path::Path::new(info.clone.unwrap())
                .join("src-tauri")
                .exists()
        );
    }
}
