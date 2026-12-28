//! The briefing a Claude gets when it starts (`koda prime`), from a
//! SessionStart hook: on a new conversation, a resumed one, and after Claude
//! Code compacts one. It puts in front of the Claude what it would otherwise
//! have to choose to read: who it is, the plan's memory, its subtask's memory,
//! and the journal since its last briefing. Claude Code takes at most 10,000 characters of hook context, so
//! each part has a share, and a cut part says how to read the rest.
//!
//! The repos' knowledge isn't here: Koda adds those folders to the Claudes it
//! starts, and Claude Code loads them itself.

use std::path::PathBuf;

use serde_json::Value;

use crate::graph::Graph;
use crate::journal;
use crate::memory;
use crate::messages::{Session, Target, sessions};
use crate::plan::Plan;

/// Claude Code's limit on hook context, less room for the hook's own framing.
pub const LIMIT: usize = 9_500;

/// The journal's part of a briefing, at most.
const LATELY: usize = 1_800;

/// `text` within `max` characters, cut at a line, saying how to read the rest.
fn fit(text: &str, max: usize, rest: &str) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        return text.to_string();
    }
    let note = format!("\n… (cut here for the briefing: {rest})");
    let budget = max.saturating_sub(note.chars().count());
    let mut out = String::new();
    for line in text.lines() {
        if out.chars().count() + line.chars().count() + 1 > budget {
            break;
        }
        out.push_str(line);
        out.push('\n');
    }
    if out.is_empty() {
        out = text.chars().take(budget).collect();
    }
    format!("{}{note}", out.trim_end())
}

/// When this conversation was last briefed, kept beside its status.
fn primed_file(p: &Plan, session: &str) -> PathBuf {
    p.dir.join("status").join(format!("{session}.primed"))
}

/// Who a conversation is, from sessions.json: the plan's Claude, a task
/// Claude, or (not one of this plan's) nobody.
pub(crate) fn whose(all: &[Session], session: &str) -> Option<Target> {
    all.iter()
        .find(|s| s.id == session)
        .map(|s| match (&s.node, s.kind.as_str()) {
            (Some(n), "task") => Target::Subtask(n.clone()),
            _ => Target::Plan,
        })
}

/// The briefing for `session` (or, with `as_target`, for a Claude in that
/// role), and whether it's for one of this plan's conversations. `since`: its
/// last look, an ISO time, for "Since you last looked" (what happened lately
/// when None).
pub fn briefing(
    p: &Plan,
    session: Option<&str>,
    as_target: Option<Target>,
    source: &str,
    since: Option<&str>,
) -> Option<String> {
    let all = sessions(p);
    let target = as_target.or_else(|| session.and_then(|s| whose(&all, s)))?;
    let g = p.graph().unwrap_or_default();
    let story = p.story().unwrap_or_default();
    let title = story
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("Untitled");
    let dir = p.dir.display();
    let mut parts: Vec<String> = Vec::new();

    let again = match source {
        "compact" => " Your conversation was just compacted, so here it is again.",
        "resume" => " You're resuming an earlier conversation: this is where the plan stands now.",
        "clear" => " Your conversation was cleared.",
        _ => "",
    };
    let me = match &target {
        Target::Plan => "You're the plan's Claude.".to_string(),
        Target::Subtask(id) => format!(
            "You're the task Claude for the subtask \"{}\" (id {id}{}).",
            node_title(&g, id),
            ticket_and_series(&g, id)
        ),
    };
    parts.push(format!(
        "# Koda briefing: plan \"{title}\"\n\n{me}{again} The plan's folder is {dir}; `koda help` has Koda's reference. \
         This briefing has the plan's memory, {}and the journal lately{}. The files have the rest.",
        match target {
            Target::Plan => "",
            Target::Subtask(_) => "your subtask's memory, ",
        },
        match target {
            Target::Plan => "; the overview (`koda show`) comes beside it",
            Target::Subtask(_) => "; your subtask's spec, folder and checkouts come beside it",
        }
    ));

    // The subtask comes first for a task Claude: it's what it's here for.
    if let Target::Subtask(id) = &target {
        let mut s = String::new();
        if let Some(n) = g.nodes.iter().find(|n| &n.id == id) {
            s.push_str(&format!("## Your subtask: {} ({})\n", n.title, n.status));
            if let Some(sum) = &n.summary {
                s.push_str(sum.trim());
                s.push('\n');
            }
        }
        let mem = p
            .read(&memory::subtask_file(id))
            .ok()
            .flatten()
            .unwrap_or_default();
        s.push_str(&format!(
            "\n### Its memory ({})\n",
            memory::subtask_file(id)
        ));
        s.push_str(&if crate::subtasks::is_blank(&mem) {
            "Nothing yet. Keep it as you go: `koda write memory.md --subtask {id}`."
                .replace("{id}", id)
        } else {
            fit(
                &mem,
                3_200,
                &format!("`koda read memory.md --subtask {id}`"),
            )
        });
        parts.push(s);
    }

    // The plan's memory goes here, with whatever room the rest leaves it.
    let plan_at = parts.len();

    if target == Target::Plan
        && let Some(why) = crate::tidy::due(p, &g)
    {
        parts.push(format!(
            "## Memory tidy due\n{why}: tidy it with `koda tidy` when there's a pause."
        ));
    }
    let journal = journal::entries(p).unwrap_or_default();
    let since_ms = since.and_then(journal::ms_of);
    if let Some(text) = crate::catchup::briefing_part(&journal, &target, session, since_ms) {
        parts.push(fit(&text, LATELY, "`koda changes`"));
    }

    let used: usize = parts.iter().map(|t| t.chars().count() + 2).sum();
    let heading = "## The plan's memory (memory.md)\n";
    let room = LIMIT.saturating_sub(used + heading.len() + 2).max(1_000);
    let plan_mem = p.read("memory.md").ok().flatten().unwrap_or_default();
    parts.insert(
        plan_at,
        format!("{heading}{}", fit(&plan_mem, room, "`koda read memory.md`")),
    );

    Some(fit(&parts.join("\n\n"), LIMIT, "the plan's files"))
}

/// ", ticket X, step n of \"Series\"", the parts a subtask has.
fn ticket_and_series(g: &Graph, id: &str) -> String {
    let mut out = String::new();
    if let Some(t) = g
        .nodes
        .iter()
        .find(|n| n.id == id)
        .and_then(|n| n.ticket.as_deref())
    {
        out.push_str(&format!(", ticket {t}"));
    }
    if let Some((grp, i)) = g
        .groups
        .iter()
        .find_map(|grp| grp.nodes.iter().position(|n| n == id).map(|i| (grp, i)))
    {
        out.push_str(&format!(", step {} of \"{}\"", i + 1, grp.title));
    }
    out
}

fn node_title<'a>(g: &'a Graph, id: &'a str) -> &'a str {
    g.nodes
        .iter()
        .find(|n| n.id == id)
        .map_or(id, |n| n.title.as_str())
}

/// For the SessionStart hook: the briefing for the session the hook's input
/// names, as the hook's JSON answer, and the time it was briefed recorded.
/// None (print nothing) when it isn't one of this plan's conversations.
pub fn for_hook(p: &Plan, input: &Value) -> Option<String> {
    let session = input["session_id"].as_str()?;
    let source = input["source"].as_str().unwrap_or("startup");
    let all = sessions(p);
    let target = whose(&all, session)?;
    if matches!(source, "compact" | "clear") {
        crate::nudge::restart(p, session);
    }
    // After a compaction the context is gone: show the recent journal again.
    let since = match source {
        "compact" | "clear" => None,
        _ => crate::catchup::last_look(p, &all, session, &target).map(crate::plan::iso),
    };
    let text = briefing(p, Some(session), None, source, since.as_deref())?;
    let now = crate::plan::now_ms();
    let _ = std::fs::write(primed_file(p, session), crate::plan::iso(now));
    // The briefing counts as a look: the turns after it tell what's newer.
    crate::lookups::mark_look(p, session, now);
    Some(hook_answer(&text))
}

/// For the second SessionStart hook, on start, resume and after a
/// compaction: for the planner the plan at a glance (what `koda show`
/// prints), for a task Claude its subtask's work (`work_text`). Claude Code's
/// cap on hook context is per hook, so it has its own room beside the
/// briefing. None (print nothing) for a conversation that isn't one of this
/// plan's.
pub fn overview_for_hook(p: &Plan, input: &Value) -> Option<String> {
    let session = input["session_id"].as_str()?;
    let all = sessions(p);
    let g = p.graph().ok()?;
    match whose(&all, session)? {
        Target::Plan => {
            let story = p.story().unwrap_or_default();
            let text = crate::lookups::overview(p, &story, &g, crate::plan::now_ms());
            Some(hook_answer(&overview_text(&text)))
        }
        Target::Subtask(id) => {
            let s = all.iter().find(|s| s.id == session)?;
            let spec = crate::subtasks::read_spec(p, &id).unwrap_or_default();
            let repos = s.checkouts.as_ref().map(|c| {
                c.iter()
                    .map(|c| (c.repo.clone(), c.path.as_deref().map(git_state)))
                    .collect::<Vec<_>>()
            });
            Some(hook_answer(&work_text(
                &id,
                &spec,
                s.cwd.as_deref(),
                repos.as_deref(),
            )))
        }
    }
}

/// A checkout as it stands: its path, branch and how many files have
/// uncommitted changes (None when git couldn't say).
pub struct GitState {
    pub path: String,
    pub branch: Option<String>,
    pub changes: Option<usize>,
}

/// `git status` of the checkout at `path`, now.
fn git_state(path: &str) -> GitState {
    let out = std::process::Command::new("git")
        .args(["-C", path, "status", "--porcelain=v1", "--branch"])
        .output()
        .ok()
        .filter(|o| o.status.success());
    let (branch, changes) = match out {
        Some(o) => {
            let (b, c) = parse_status(&String::from_utf8_lossy(&o.stdout));
            (b, Some(c))
        }
        None => (None, None),
    };
    GitState {
        path: path.to_string(),
        branch,
        changes,
    }
}

/// `git status --porcelain --branch`: the branch, and how many files have
/// changes (as the app's parseGitStatus).
fn parse_status(text: &str) -> (Option<String>, usize) {
    let mut lines = text.lines().filter(|l| !l.is_empty()).peekable();
    let branch = lines.next_if(|l| l.starts_with("## ")).map(|l| {
        let b = l[3..].split("...").next().unwrap_or("").trim();
        let b = b.strip_prefix("No commits yet on ").unwrap_or(b);
        if b == "HEAD (no branch)" {
            "detached".to_string()
        } else {
            b.to_string()
        }
    });
    (branch, lines.count())
}

/// The spec's share of the work hook, at most: past it, the start and a
/// pointer to the rest.
const SPEC: usize = 8_000;

/// A task Claude's work: its spec, its folder and the repos' checkouts
/// (`None`: not kept for this conversation; each repo's state, or None when
/// no clone was found), within the hook's limit.
fn work_text(
    id: &str,
    spec: &str,
    folder: Option<&str>,
    repos: Option<&[(String, Option<GitState>)]>,
) -> String {
    let heading = "# This subtask's work

Fresh at every start, resume and compaction, beside your briefing.";
    let mut place = Vec::new();
    if let Some(f) = folder {
        place.push(format!(
            "Your folder is {f}: it's yours alone, so other task Claudes never touch your work."
        ));
    }
    match repos {
        Some([]) => place.push("The repos: not decided yet.".to_string()),
        Some(repos) => {
            let lines: Vec<String> = repos
                .iter()
                .map(|(repo, state)| match state {
                    None => format!("  - {repo}: no local clone found"),
                    Some(s) => {
                        let branch = s.branch.as_deref().unwrap_or("an unknown branch");
                        let changes = match s.changes {
                            Some(0) => String::new(),
                            Some(n) => format!(
                                ", {n} {} with uncommitted changes (not yours: leave them alone unless the user says)",
                                if n == 1 { "file" } else { "files" }
                            ),
                            None => " (git couldn't read it)".to_string(),
                        };
                        format!("  - {repo}: {}, on {branch}{changes}", s.path)
                    }
                })
                .collect();
            place.push(format!(
                "The repos' checkouts, now, which you can read (other Claudes and the user use them: don't change them, unless the repo's knowledge says to work in its checkout):\n{}",
                lines.join("\n")
            ));
        }
        None => {}
    }
    let place = if place.is_empty() {
        String::new()
    } else {
        format!("## Where you work\n{}", place.join("\n"))
    };
    let spec_part = if spec.trim().is_empty() {
        format!(
            "## Its spec ({})\nNone yet.",
            crate::subtasks::spec_file(id)
        )
    } else {
        let room =
            SPEC.min(LIMIT.saturating_sub(heading.chars().count() + place.chars().count() + 80));
        format!(
            "## Its spec ({})\n{}",
            crate::subtasks::spec_file(id),
            fit(spec, room, &format!("the rest: `koda show {id} --spec`"))
        )
    };
    let text = [heading.to_string(), spec_part, place]
        .into_iter()
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    fit(&text, LIMIT, "the plan's files")
}

/// The overview with its heading, within the hook's limit.
fn overview_text(overview: &str) -> String {
    let heading = "# Koda overview: the plan at a glance (`koda show`)

                   Fresh at every start, resume and compaction, beside your briefing.

";
    let room = LIMIT - heading.chars().count();
    format!("{heading}{}", fit(overview, room, "`koda show`"))
}

/// For a Claude started outside Koda (a user-level SessionStart hook): what
/// Koda knows about the repo the folder `cwd` is a checkout of, by its
/// origin. Nothing for a repo Koda knows nothing about. Included folders
/// aren't copied in (they can be long): the briefing names their files,
/// unless Claude Code loads them already because `cwd` is inside one.
pub fn outside(data_dir: &std::path::Path, cwd: &std::path::Path) -> Option<String> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(["remote", "get-url", "origin"])
        .output()
        .ok()?;
    let repo = crate::knowledge::repo_from_remote(&String::from_utf8_lossy(&out.stdout))?;
    repo_briefing(data_dir, &repo, cwd, false)
}

/// What Koda knows about `repo`, for a Claude working in `cwd`: its
/// knowledge, and the files of the folders it includes to read (unless
/// `cwd` is inside one, where Claude Code loads them already). None when
/// there's nothing, unless `nudge`: then it says so, and how to add to it.
pub fn repo_briefing(
    data_dir: &std::path::Path,
    repo: &str,
    cwd: &std::path::Path,
    nudge: bool,
) -> Option<String> {
    let dir = crate::knowledge::dir(data_dir, repo)?;
    let md = std::fs::read_to_string(dir.join("CLAUDE.md")).unwrap_or_default();
    let known = !md.trim().is_empty() && md != crate::knowledge::starter(repo);
    let mut parts = Vec::new();
    if known {
        parts.push(format!(
            "# What Koda knows about {repo}\n\nFrom {}, shared by every Claude on this repo.\n\n{}",
            dir.join("CLAUDE.md").display(),
            fit(
                &md,
                8_000,
                &format!("read {}", dir.join("CLAUDE.md").display())
            )
        ));
    }
    let cwd = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let mut files = Vec::new();
    for f in crate::knowledge::included(data_dir, repo) {
        if cwd.starts_with(std::fs::canonicalize(&f).unwrap_or_else(|_| f.clone())) {
            continue;
        }
        let md = f.join("CLAUDE.md");
        if md.is_file() {
            files.push(md);
        }
        let mut rules: Vec<_> = std::fs::read_dir(f.join(".claude").join("rules"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "md"))
            .collect();
        rules.sort();
        files.extend(rules);
    }
    if !files.is_empty() {
        parts.push(format!(
            "Rules for {repo} you must follow, kept outside this folder: read them before you start.\n{}",
            files
                .iter()
                .map(|f| format!("- {}", f.display()))
                .collect::<Vec<_>>()
                .join("\n")
        ));
    }
    if parts.is_empty() && nudge {
        parts.push(format!(
            "Koda knows nothing about {repo} yet. When you learn something any Claude on it should know \
             (how to build or check it, a convention, a trap), log it: `koda log --kind gotcha \"{repo}: …\"`."
        ));
    }
    (!parts.is_empty()).then(|| fit(&parts.join("\n\n"), LIMIT, "the files above"))
}

/// The hook's JSON answer carrying `text` as context.
pub fn hook_answer(text: &str) -> String {
    serde_json::json!({
        "hookSpecificOutput": { "hookEventName": "SessionStart", "additionalContext": text }
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::{By, Event};
    use crate::messages::Sender;

    fn plan() -> Plan {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("koda-prime-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("status")).unwrap();
        let p = Plan {
            id: "t".into(),
            dir,
        };
        p.write("story.json", r#"{"title":"Invoices"}"#).unwrap();
        p.write(
            "graph.json",
            r#"{"version":1,"nodes":[
              {"id":"search","title":"Search box","status":"in_progress","summary":"Find invoices.","prs":[]},
              {"id":"tidy","title":"Tidy","status":"todo","prs":[]}],"edges":[]}"#,
        )
        .unwrap();
        p.write(
            "sessions.json",
            r#"[{"id":"p1","kind":"first","lastOpenedAt":""},{"id":"t1","kind":"task","node":"search","lastOpenedAt":""}]"#,
        )
        .unwrap();
        p.write("memory.md", "# Memory\n\n## Goal\nShip search.\n")
            .unwrap();
        p
    }

    fn who(target: Option<Target>) -> Sender {
        Sender {
            who: "someone".into(),
            reply_to: None,
            session: None,
            target,
            assistant: false,
        }
    }

    #[test]
    fn a_task_claudes_second_hook_is_its_work() {
        let p = plan();
        let repo = p.dir.join("checkout");
        std::fs::create_dir_all(&repo).unwrap();
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(args)
                .output()
                .unwrap()
        };
        git(&["init", "-q", "-b", "feature"]);
        std::fs::write(repo.join("a.txt"), "x").unwrap();
        std::fs::write(repo.join("b.txt"), "x").unwrap();
        p.write(
            "sessions.json",
            &serde_json::json!([
                {"id": "p1", "kind": "first"},
                {"id": "t1", "kind": "task", "node": "search", "cwd": "/tasks/t/search",
                 "checkouts": [{"repo": "acme/web", "path": repo}, {"repo": "acme/api", "path": null}]},
                {"id": "t0", "kind": "task", "node": "search"}
            ])
            .to_string(),
        )
        .unwrap();
        crate::subtasks::write_spec(&p, "search", "# Search\n\nUse FTS5.\n").unwrap();
        let text = |session: &str| {
            let input = serde_json::json!({"session_id": session, "source": "resume"});
            let out = overview_for_hook(&p, &input).unwrap();
            let v: Value = serde_json::from_str(&out).unwrap();
            v["hookSpecificOutput"]["additionalContext"]
                .as_str()
                .unwrap()
                .to_string()
        };
        let out = text("t1");
        for want in [
            "# This subtask's work",
            "## Its spec (subtasks/search/spec.md)\n# Search\n\nUse FTS5.",
            "Your folder is /tasks/t/search",
            &format!(
                "  - acme/web: {}, on feature, 2 files with uncommitted changes",
                repo.display()
            ),
            "  - acme/api: no local clone found",
        ] {
            assert!(out.contains(want), "{want:?} in {out}");
        }
        // Read fresh each time: a commit shows at the next start.
        git(&["add", "."]);
        git(&[
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "commit",
            "-qm",
            "x",
        ]);
        let after = text("t1");
        assert!(
            after.contains(&format!("acme/web: {}, on feature\n", repo.display()))
                && !after.contains("uncommitted"),
            "{after}"
        );
        // From before checkouts were kept: the spec alone.
        let old = text("t0");
        assert!(
            old.contains("Use FTS5.") && !old.contains("Where you work"),
            "{old}"
        );
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn a_long_spec_is_cut_with_a_pointer_to_the_rest() {
        let spec: String = (0..2_000).map(|i| format!("spec line {i:04}\n")).collect();
        let repos = vec![
            ("acme/web".to_string(), None),
            (
                "acme/api".to_string(),
                Some(GitState {
                    path: "/code/api".into(),
                    branch: Some("main".into()),
                    changes: Some(1),
                }),
            ),
        ];
        let out = work_text("search", &spec, Some("/tasks/t/search"), Some(&repos));
        assert!(out.chars().count() <= LIMIT, "{}", out.chars().count());
        assert!(
            out.contains("spec line 0000")
                && out.contains("(cut here for the briefing: the rest: `koda show search --spec`)"),
            "{out}"
        );
        // The checkouts are never cut for the spec.
        assert!(
            out.contains("  - acme/web: no local clone found")
                && out
                    .contains("  - acme/api: /code/api, on main, 1 file with uncommitted changes"),
            "{out}"
        );
        // No repos decided, no spec.
        let none = work_text("search", "", Some("/f"), Some(&[]));
        assert!(
            none.contains("None yet.") && none.contains("The repos: not decided yet."),
            "{none}"
        );
    }

    #[test]
    fn reads_git_status_like_the_app() {
        assert_eq!(
            parse_status("## main...origin/main [ahead 1]\n M a\n?? b\n"),
            (Some("main".into()), 2)
        );
        assert_eq!(
            parse_status("## No commits yet on dev\n"),
            (Some("dev".into()), 0)
        );
        assert_eq!(
            parse_status("## HEAD (no branch)\n"),
            (Some("detached".into()), 0)
        );
    }

    #[test]
    fn the_overview_is_the_planners_alone() {
        let p = plan();
        let text = |session: &str, source: &str| {
            let input = serde_json::json!({"session_id": session, "source": source});
            overview_for_hook(&p, &input).map(|out| {
                let v: Value = serde_json::from_str(&out).unwrap();
                assert_eq!(v["hookSpecificOutput"]["hookEventName"], "SessionStart");
                v["hookSpecificOutput"]["additionalContext"]
                    .as_str()
                    .unwrap()
                    .to_string()
            })
        };
        for source in ["startup", "resume", "compact"] {
            let out = text("p1", source).unwrap();
            assert!(out.starts_with("# Koda overview"), "{out}");
            assert!(
                out.contains("Invoices  (plan t)") && out.contains("Search box"),
                "{out}"
            );
        }
        assert!(
            text("t1", "startup")
                .unwrap()
                .starts_with("# This subtask's work")
        );
        assert_eq!(text("stranger", "startup"), None);
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn a_long_overview_is_cut_at_a_line_within_the_limit() {
        let long: String = (0..400)
            .map(|i| format!("  subtask {i:03} with a needs line and a now line\n"))
            .collect();
        let out = overview_text(&long);
        assert!(out.chars().count() <= LIMIT, "{}", out.chars().count());
        assert!(
            out.ends_with("… (cut here for the briefing: `koda show`)"),
            "{out}"
        );
        assert!(out.contains("subtask 000"));
    }

    #[test]
    fn briefs_a_task_claude() {
        let p = plan();
        crate::subtasks::write_memory(&p, "search", "## Outcome\n\nBuilt the input.\n").unwrap();
        let me = By::from(&who(None));
        journal::for_planner(&p, &me, "decision", Some("search"), "Use FTS5").unwrap();
        journal::for_planner(&p, &me, "gotcha", Some("tidy"), "Not for search").unwrap();
        journal::for_planner(&p, &me, "note", None, "Plan-wide").unwrap();
        journal::record_one(
            &p,
            &me,
            Event::new("step.status", Some("search"), "step 1 done"),
        );
        journal::record_one(
            &p,
            &me,
            Event::new("step.status", Some("tidy"), "tidy's step"),
        );
        let text = briefing(&p, Some("t1"), None, "startup", None).unwrap();
        for want in [
            "plan \"Invoices\"",
            "task Claude for the subtask \"Search box\" (id search)",
            "## Your subtask: Search box (in_progress)\nFind invoices.",
            "Built the input.",
            "Ship search.",
            "Use FTS5",
            "Plan-wide",
            "Logged for the plan's Claude:",
            "What happened:",
            "step.status [search] user: step 1 done",
        ] {
            assert!(text.contains(want), "{want:?} in {text}");
        }
        assert!(
            !text.contains("Not for search")
                && !text.contains("tidy's step")
                && !text.contains("(n2)")
        );
        // The subtask before the plan's memory.
        assert!(text.find("Your subtask").unwrap() < text.find("The plan's memory").unwrap());
        // Its ticket and series step, when it has them.
        p.write(
            "graph.json",
            r#"{"version":1,"nodes":[
              {"id":"index","title":"Index","status":"done","prs":[]},
              {"id":"search","title":"Search box","ticket":"PAY-1","status":"todo","prs":[]}],
              "edges":[],"groups":[{"id":"g","title":"Finding","nodes":["index","search"]}]}"#,
        )
        .unwrap();
        let text = briefing(&p, Some("t1"), None, "startup", None).unwrap();
        assert!(
            text.contains("(id search, ticket PAY-1, step 2 of \"Finding\")"),
            "{text}"
        );
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn briefs_the_plans_claude_with_whats_new() {
        let p = plan();
        let me = By::from(&who(None));
        let old = journal::for_planner(&p, &me, "note", None, "Old news").unwrap();
        journal::record_one(&p, &me, Event::new("subtask.status", None, "Old event"));
        let input = serde_json::json!({"session_id": "p1", "source": "startup"});
        let first: Value = serde_json::from_str(&for_hook(&p, &input).unwrap()).unwrap();
        let text = first["hookSpecificOutput"]["additionalContext"]
            .as_str()
            .unwrap();
        assert_eq!(first["hookSpecificOutput"]["hookEventName"], "SessionStart");
        assert!(text.contains("You're the plan's Claude.") && text.contains("Ship search."));
        assert!(
            text.contains("## Lately in the journal")
                && text.contains(&format!("(open: {old})"))
                && text.contains("Old news")
                && text.contains("Old event"),
            "{text}"
        );

        std::thread::sleep(std::time::Duration::from_millis(5));
        let open = journal::for_planner(&p, &me, "decision", None, "Still open").unwrap();
        journal::for_planner(&p, &me, "decision", None, "New news").unwrap();
        journal::record_one(&p, &me, Event::new("subtask.status", None, "New event"));
        journal::mark_handled(&p, &me, std::slice::from_ref(&old)).unwrap();
        let resume = serde_json::json!({"session_id": "p1", "source": "resume"});
        let again: Value = serde_json::from_str(&for_hook(&p, &resume).unwrap()).unwrap();
        let text = again["hookSpecificOutput"]["additionalContext"]
            .as_str()
            .unwrap();
        assert!(
            text.contains("## Since you last looked (")
                && text.contains("What others changed:")
                && text.contains("New news")
                && text.contains(&format!("(open: {open})"))
                && text.contains("New event"),
            "{text}"
        );
        // Handled, and what happened before the last briefing, aren't shown again.
        assert!(
            !text.contains("Old news") && !text.contains("Old event") && !text.contains("Handled"),
            "{text}"
        );
        assert!(text.contains("resuming"));

        // Not one of this plan's conversations: no briefing.
        assert!(for_hook(&p, &serde_json::json!({"session_id": "zz"})).is_none());
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn stays_within_the_limit() {
        let p = plan();
        let long: String = (0..3_000).map(|i| format!("line {i}\n")).collect();
        p.write("memory.md", &long).unwrap();
        crate::subtasks::write_memory(&p, "search", &long).unwrap();
        for i in 0..40 {
            journal::for_planner(
                &p,
                &By::from(&who(None)),
                "note",
                None,
                &format!("entry {i} {}", "x".repeat(200)),
            )
            .unwrap();
        }
        for (s, t) in [("p1", None), ("t1", None)] {
            let text = briefing(&p, Some(s), t, "startup", None).unwrap();
            assert!(text.chars().count() <= LIMIT, "{}", text.chars().count());
            assert!(
                text.contains("`koda read memory.md`"),
                "says how to read the rest"
            );
        }
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn briefs_a_claude_outside_koda_by_origin() {
        let p = plan();
        let (data, work, shared) = (p.dir.join("data"), p.dir.join("work"), p.dir.join("shared"));
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(shared.join(".claude/rules")).unwrap();
        std::fs::write(shared.join(".claude/rules/lessons.md"), "x").unwrap();
        let git = |args: &[&str]| {
            assert!(
                std::process::Command::new("git")
                    .arg("-C")
                    .arg(&work)
                    .args(args)
                    .output()
                    .unwrap()
                    .status
                    .success()
            )
        };
        git(&["init", "-q"]);
        // A repo Koda knows nothing about: nothing.
        assert_eq!(outside(&data, &work), None);
        git(&["remote", "add", "origin", "git@github.com:acme/web.git"]);
        assert_eq!(outside(&data, &work), None);
        crate::knowledge::ensure(&data, "acme/web").unwrap();
        assert_eq!(outside(&data, &work), None, "the starter says nothing");
        std::fs::write(data.join("repos/acme/web/CLAUDE.md"), "Run make check.").unwrap();
        crate::knowledge::set_includes(&data, "acme", &[shared.to_string_lossy().into_owned()])
            .unwrap();
        let text = outside(&data, &work).unwrap();
        assert!(
            text.starts_with("# What Koda knows about acme/web")
                && text.contains("Run make check."),
            "{text}"
        );
        assert!(text.contains("lessons.md"), "{text}");
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn briefs_on_a_repo_just_taken_on() {
        let p = plan();
        let (data, shared) = (p.dir.join("data"), p.dir.join("shared"));
        std::fs::create_dir_all(shared.join(".claude/rules")).unwrap();
        std::fs::write(shared.join(".claude/rules/lessons.md"), "x").unwrap();
        // Nothing known: a nudge, only when asked for.
        assert_eq!(repo_briefing(&data, "acme/web", &p.dir, false), None);
        let nudge = repo_briefing(&data, "acme/web", &p.dir, true).unwrap();
        assert!(
            nudge.contains("Koda knows nothing about acme/web")
                && nudge.contains("koda log --kind gotcha")
        );
        // The owner's includes count even before the repo has a folder.
        crate::knowledge::set_includes(&data, "acme", &[shared.to_string_lossy().into_owned()])
            .unwrap();
        let rules = repo_briefing(&data, "acme/web", &p.dir, true).unwrap();
        assert!(
            rules.contains("lessons.md") && !rules.contains("knows nothing"),
            "{rules}"
        );
        assert!(
            !data.join("repos/acme/web").exists(),
            "briefing doesn't make folders"
        );
        // Inside the included folder, Claude Code loads its rules itself.
        assert_eq!(repo_briefing(&data, "acme/web", &shared, false), None);
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn fits_at_a_line() {
        assert_eq!(fit("short", 100, "x"), "short");
        let text: String = (0..10).map(|i| format!("line {i:04}\n")).collect();
        let cut = fit(&text, 70, "read it");
        assert!(cut.starts_with("line 0000\nline 0001\n"), "{cut}");
        assert!(
            cut.ends_with("(cut here for the briefing: read it)"),
            "{cut}"
        );
        assert!(
            cut.chars().count() <= 70 && !cut.contains("line 0009"),
            "{cut}"
        );
    }
}
