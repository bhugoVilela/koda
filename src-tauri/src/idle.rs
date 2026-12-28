//! Stopping the Claudes nobody is using: a task Claude once its subtask is
//! done, and any Claude Koda runs that has been idle for hours. Each takes
//! 100 MB or more, and before this one ran until Koda quit. Nothing is lost:
//! opening it, or a message to it, resumes the conversation.
//!
//! The page asks every minute (src/lib/idleClaudes.ts) and says which
//! terminals are in front of the user. The rest is decided here, right before
//! stopping: what each Claude last reported (its status file), when the user
//! last typed to it, when it last drew something, and what it's still running.
//! The same look at the processes brings back a Claude that was suspended.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant, SystemTime};

use koda_plans::graph::Graph;
use koda_plans::messages::inbox_file;
use koda_plans::plan::Plan;
use serde::Serialize;
use tauri::{State, Webview};

use crate::ensure_app;
use crate::pty::{Activity, Ptys};
use crate::storage::is_claude;
use crate::store::data_dir;
use crate::terminals::status_file;

/// How long a done subtask's Claude stays after its last turn: time for "clean up" to reach it.
const DONE_GRACE: Duration = Duration::from_secs(5 * 60);

/// A Claude that drew this recently is doing something, whatever it last reported.
const DRAWING: Duration = Duration::from_secs(60);

/// How many are stopped at once. An idle Claude is mostly swapped out, and
/// comes back into memory to shut down; the next minute takes the next ones.
const AT_ONCE: usize = 8;

/// How long one gets to shut down (its SessionEnd hooks) before it's killed.
const SHUTDOWN: Duration = Duration::from_secs(8);

/// Why a Claude was stopped.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Reason {
    /// Its subtask is done.
    Done,
    /// It was idle for as long as Settings allows.
    Idle,
}

/// A Claude that was stopped.
#[derive(Debug, Serialize)]
pub struct Stopped {
    /// Its terminal: its session id, or a shell tab's `shell-<n>`.
    id: String,
    /// Its plan; None for one in a shell tab.
    story: Option<String>,
    reason: Reason,
}

/// What a plan's Claude last reported: its status file's state, and how long ago.
#[derive(Clone, Debug, PartialEq)]
struct Report {
    state: String,
    ago: Duration,
}

/// What decides whether a Claude is stopped.
#[derive(Clone, Debug)]
struct Facts {
    /// Its terminal is in front of the user.
    in_front: bool,
    /// None for one in a shell tab, which has no status hooks.
    report: Option<Report>,
    /// Since the user last typed to it, or it started.
    typed: Duration,
    /// Since its terminal last drew, not counting time the Mac slept.
    quiet: Duration,
    /// Text typed into its prompt and not sent.
    draft: bool,
    /// It has a command running.
    busy: bool,
    subtask_done: bool,
}

/// Whether to stop a Claude: `limit` is how long it may be idle, None for ever.
fn why_stop(f: &Facts, limit: Option<Duration>) -> Option<Reason> {
    if f.in_front || f.draft || f.busy || f.quiet < DRAWING {
        return None;
    }
    let idle = match f.report.as_ref().map(|r| (r.state.as_str(), r.ago)) {
        // Its turn is over, or it never had one.
        Some(("done" | "ready" | "error", ago)) => {
            if f.subtask_done && ago.min(f.typed) >= DONE_GRACE {
                return Some(Reason::Done);
            }
            ago
        }
        // "working" can outlive its turn (a Claude started before Koda had hooks for interrupts
        // and API errors), but one that's really working draws all the time. A shell tab's Claude has only this to go by.
        Some(("working", _)) | None => f.quiet,
        // Waiting for an answer, which stopping it would drop; or on its way out.
        Some(_) => return None,
    };
    let idle = idle.min(f.typed);
    limit.filter(|&l| idle >= l).map(|_| Reason::Idle)
}

/// A status file's text as a report. A time ahead of the clock is now.
fn parse_report(text: &str, now: SystemTime) -> Option<Report> {
    let mut words = text.split_whitespace();
    let state = words.next()?.to_string();
    let at = SystemTime::UNIX_EPOCH + Duration::from_secs(words.next()?.parse().ok()?);
    Some(Report {
        state,
        ago: now.duration_since(at).unwrap_or_default(),
    })
}

/// The status file of a conversation that has ended, as its SessionEnd hook writes it:
/// with when it last replied or its error, so an unread one still shows. None when the hook did it.
fn ended(status: &str, now: u64) -> Option<String> {
    let mut words = status.trim_end().splitn(3, ' ');
    let replied = match (words.next(), words.next(), words.next()) {
        (Some("ended"), ..) => return None,
        (Some("done"), Some(at), _) => at.to_string(),
        (Some("error"), Some(at), input) => format!("{at} error {}", input.unwrap_or_default()),
        _ => String::new(),
    };
    Some(format!("ended {now} {replied}\n"))
}

// --- processes ----------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
struct Process {
    pid: i32,
    parent: i32,
    group: i32,
    /// Suspended by a signal (state T).
    stopped: bool,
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
            Some(Process {
                pid: next()?.parse().ok()?,
                parent: next()?.parse().ok()?,
                group: next()?.parse().ok()?,
                stopped: next()?.starts_with('T'),
                command: rest.to_string(),
            })
        })
        .collect()
}

fn processes() -> Result<Vec<Process>, String> {
    let out = Command::new("/bin/ps")
        .args(["-axww", "-o", "pid=,ppid=,pgid=,stat=,command="])
        .output()
        .map_err(|e| format!("couldn't list the running Claudes: {e}"))?;
    let all = parse_ps(&String::from_utf8_lossy(&out.stdout));
    if all.is_empty() {
        return Err("couldn't list the running Claudes".into());
    }
    Ok(all)
}

/// Whether a command line is the script Koda opens a shell tab on a Claude with.
fn is_launch_script(command: &str) -> bool {
    command.contains("/launch/koda-")
}

/// Whether a process is that script, still running: once it ends, the user's shell has its pid.
pub(crate) fn runs_launch_script(pid: u32) -> bool {
    Command::new("/bin/ps")
        .args(["-ww", "-o", "command=", "-p", &pid.to_string()])
        .output()
        .is_ok_and(|out| is_launch_script(&String::from_utf8_lossy(&out.stdout)))
}

/// The Claude in a terminal whose program is `root`: that program itself, or,
/// in a shell tab, what Koda's launch script runs. A tab whose script has
/// ended is the user's own shell, and what runs in it is theirs.
fn claude_in(all: &[Process], root: i32, tab: bool) -> Option<&Process> {
    let program = all.iter().find(|p| p.pid == root)?;
    if !tab {
        return Some(program);
    }
    if !is_launch_script(&program.command) {
        return None;
    }
    all.iter()
        .find(|p| p.parent == root && is_claude(&p.command))
}

/// Whether a Claude has a command running, in the background or not. Claude
/// Code runs each in a process group of its own; its MCP servers share its
/// group. The git helper it keeps for itself (`exec 3<&0; "$@" & watcher=…`,
/// seen to hang for hours after a turn) isn't work.
fn runs_something(all: &[Process], claude: &Process) -> bool {
    all.iter().any(|p| {
        p.parent == claude.pid
            && p.group != claude.group
            && !p.command.contains("exec 3<&0; \"$@\" & watcher=$!")
    })
}

/// Bring back the Claudes that were suspended: with no shell around them,
/// nothing else would. Ctrl-Z doesn't reach them (`pty_write`), but a signal still can.
fn wake_suspended(running: &[Activity], all: &[Process]) {
    for a in running {
        if let Some(claude) = claude_in(all, a.pid, a.story.is_none()).filter(|c| c.stopped) {
            // SAFETY: a plain signal to the process group of a Claude Koda started.
            unsafe { libc::killpg(claude.group, libc::SIGCONT) };
        }
    }
}

// --- stopping -----------------------------------------------------------------------------

/// One that's to stop.
struct Victim {
    id: String,
    pid: i32,
    story: Option<String>,
    reason: Reason,
    idle: Duration,
}

/// The plans' graphs, each read once.
struct Graphs<'a> {
    data: &'a Path,
    read: HashMap<String, Option<(Plan, Graph)>>,
}

impl Graphs<'_> {
    /// Whether `session` is a task Claude's whose subtask is done.
    fn subtask_done(&mut self, story: &str, session: &str) -> bool {
        let read = self.read.entry(story.to_string()).or_insert_with(|| {
            let plan = Plan {
                id: story.to_string(),
                dir: self.data.join("stories").join(story),
            };
            let graph = plan.graph().ok()?;
            Some((plan, graph))
        });
        let Some((plan, graph)) = read else {
            return false;
        };
        let node = koda_plans::messages::sessions(plan)
            .into_iter()
            .find(|s| s.id == session && s.kind == "task")
            .and_then(|s| s.node);
        node.is_some_and(|n| graph.nodes.iter().any(|x| x.id == n && x.status == "done"))
    }
}

fn read_status(story: &str, session: &str) -> String {
    std::fs::read_to_string(status_file(story, session)).unwrap_or_default()
}

/// Those to stop now, the longest idle first.
fn victims(
    running: Vec<Activity>,
    all: &[Process],
    front: &HashSet<String>,
    limit: Option<Duration>,
) -> Vec<Victim> {
    let now = SystemTime::now();
    let data = data_dir();
    let mut graphs = Graphs {
        data: &data,
        read: HashMap::new(),
    };
    let mut out: Vec<Victim> = running
        .into_iter()
        .filter_map(|a| {
            let claude = claude_in(all, a.pid, a.story.is_none())?;
            let report = match &a.story {
                // Without a report yet, it's starting.
                Some(story) => Some(parse_report(&read_status(story, &a.id), now)?),
                None => None,
            };
            let facts = Facts {
                in_front: front.contains(&a.id),
                typed: now.duration_since(a.typed).unwrap_or_default(),
                quiet: a.drew.elapsed(),
                draft: a.draft,
                busy: runs_something(all, claude),
                subtask_done: a
                    .story
                    .as_ref()
                    .is_some_and(|s| graphs.subtask_done(s, &a.id)),
                report,
            };
            let reason = why_stop(&facts, limit)?;
            Some(Victim {
                pid: claude.pid,
                idle: facts.report.map_or(facts.quiet, |r| r.ago),
                id: a.id,
                story: a.story,
                reason,
            })
        })
        .collect();
    out.sort_by_key(|v| std::cmp::Reverse(v.idle));
    out.truncate(AT_ONCE);
    out
}

/// Close a Claude's inbox, so a message from now on has Koda resume it instead
/// of reaching one that's leaving. False, with the inbox back, when a message
/// got in first and it's working on it.
fn close_inbox(story: &str, session: &str) -> bool {
    let status = status_file(story, session);
    let Some(plan) = status.parent().and_then(Path::parent) else {
        return false;
    };
    let inbox = inbox_file(plan, session);
    let before = read_status(story, session);
    let address = std::fs::read(&inbox).ok();
    let _ = std::fs::remove_file(&inbox);
    std::thread::sleep(Duration::from_millis(300));
    if read_status(story, session) == before {
        return true;
    }
    if let Some(address) = address {
        restore_inbox(&inbox, &address);
    }
    false
}

/// Put an inbox's address back, readable only by the user, as its hook writes it.
fn restore_inbox(inbox: &Path, address: &[u8]) {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(inbox);
    if let Ok(mut f) = file {
        let _ = f.write_all(address);
    }
}

fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc::kill(pid, 0) == 0 }
}

/// Ask a process to end, and end it if it hasn't after a while.
fn end(pid: i32, reap: impl Fn() -> bool) {
    // SAFETY: a plain signal to a process Koda started.
    unsafe { libc::kill(pid, libc::SIGTERM) };
    let asked = Instant::now();
    while !reap() && alive(pid) {
        if asked.elapsed() > SHUTDOWN {
            // SAFETY: as above.
            unsafe { libc::kill(pid, libc::SIGKILL) };
            reap();
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Stop the Claudes nobody is using (see the module's docs), except those
/// whose terminals are in `front`. `idle_hours` is how long one may be idle;
/// None never stops one for that. Returns once they've exited.
#[tauri::command(async)]
pub fn pty_stop_idle(
    webview: Webview,
    ptys: State<'_, Ptys>,
    front: Vec<String>,
    idle_hours: Option<f64>,
) -> Result<Vec<Stopped>, String> {
    ensure_app(&webview)?;
    let limit = idle_hours
        .filter(|h| h.is_finite() && *h > 0.0)
        .map(|h| Duration::from_secs_f64((h * 3600.0).min(1e9)));
    let running = ptys.claudes()?;
    if running.is_empty() {
        return Ok(Vec::new());
    }
    let front: HashSet<String> = front.into_iter().collect();
    let all = processes()?;
    wake_suspended(&running, &all);
    let chosen = victims(running, &all, &front, limit);
    let ptys: &Ptys = &ptys;
    Ok(std::thread::scope(|scope| {
        let stopping: Vec<_> = chosen
            .into_iter()
            .map(|v| scope.spawn(move || stop(ptys, v)))
            .collect();
        stopping
            .into_iter()
            .filter_map(|t| t.join().ok().flatten())
            .collect()
    }))
}

/// Stop one. None when it turned out to be in use after all.
fn stop(ptys: &Ptys, v: Victim) -> Option<Stopped> {
    if let Some(story) = &v.story {
        // From here, opening it waits for this one to be gone, then resumes it.
        ptys.set_stopping(&v.id, true);
        if !close_inbox(story, &v.id) {
            ptys.set_stopping(&v.id, false);
            return None;
        }
    }
    end(v.pid, || v.story.is_some() && ptys.reaped(&v.id));
    if let Some(story) = &v.story {
        let now = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        if let Some(text) = ended(&read_status(story, &v.id), now) {
            let _ = std::fs::write(status_file(story, &v.id), text);
        }
        ptys.stopped(&v.id);
    }
    Some(Stopped {
        id: v.id,
        story: v.story,
        reason: v.reason,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: Duration = Duration::from_secs(3600);
    const LIMIT: Option<Duration> = Some(Duration::from_secs(4 * 3600));

    /// A Claude whose turn ended `ago`, untouched since.
    fn facts(state: &str, ago: Duration) -> Facts {
        Facts {
            in_front: false,
            report: Some(Report {
                state: state.into(),
                ago,
            }),
            typed: 100 * HOUR,
            quiet: ago,
            draft: false,
            busy: false,
            subtask_done: false,
        }
    }

    #[test]
    fn stops_one_idle_past_the_limit() {
        assert_eq!(
            why_stop(&facts("done", 5 * HOUR), LIMIT),
            Some(Reason::Idle)
        );
        // Stopped on an API error.
        assert_eq!(
            why_stop(&facts("error", 5 * HOUR), LIMIT),
            Some(Reason::Idle)
        );
        // Started or resumed, and never asked anything.
        assert_eq!(
            why_stop(&facts("ready", 5 * HOUR), LIMIT),
            Some(Reason::Idle)
        );
        assert_eq!(why_stop(&facts("done", 3 * HOUR), LIMIT), None);
        assert_eq!(why_stop(&facts("done", 99 * HOUR), None), None);
        let typed_lately = Facts {
            typed: HOUR,
            ..facts("done", 5 * HOUR)
        };
        assert_eq!(why_stop(&typed_lately, LIMIT), None);
    }

    #[test]
    fn stops_a_done_subtasks_after_a_while() {
        let done = |ago| Facts {
            subtask_done: true,
            ..facts("done", ago)
        };
        assert_eq!(why_stop(&done(DONE_GRACE), LIMIT), Some(Reason::Done));
        // Whatever Settings says about idle ones.
        assert_eq!(why_stop(&done(DONE_GRACE), None), Some(Reason::Done));
        // It may be about to hear "clean up".
        assert_eq!(why_stop(&done(DONE_GRACE / 2), LIMIT), None);
        // It marked its own subtask done and is still at it.
        let working = Facts {
            subtask_done: true,
            ..facts("working", 2 * HOUR)
        };
        assert_eq!(why_stop(&working, LIMIT), None);
    }

    #[test]
    fn never_stops_one_in_use() {
        let idle = facts("done", 50 * HOUR);
        for f in [
            Facts {
                in_front: true,
                ..idle.clone()
            },
            Facts {
                draft: true,
                ..idle.clone()
            },
            Facts {
                busy: true,
                ..idle.clone()
            },
            // Still drawing: its background agents are at work, say.
            Facts {
                quiet: Duration::from_secs(5),
                ..idle.clone()
            },
            facts("waiting", 50 * HOUR),
            facts("ended", 50 * HOUR),
        ] {
            let f = Facts {
                subtask_done: true,
                ..f
            };
            assert_eq!(why_stop(&f, LIMIT), None, "{f:?}");
        }
    }

    #[test]
    fn a_long_turn_is_work_while_it_draws() {
        let working = |quiet| Facts {
            quiet,
            ..facts("working", 9 * HOUR)
        };
        assert_eq!(why_stop(&working(2 * DRAWING), LIMIT), None);
        // Its turn ended without a hook saying so: it still says "working", and hasn't drawn since.
        assert_eq!(why_stop(&working(5 * HOUR), LIMIT), Some(Reason::Idle));
        // In a shell tab there's no report, only its terminal.
        let tab = |quiet| Facts {
            report: None,
            ..working(quiet)
        };
        assert_eq!(why_stop(&tab(HOUR), LIMIT), None);
        assert_eq!(why_stop(&tab(5 * HOUR), LIMIT), Some(Reason::Idle));
    }

    #[test]
    fn reads_a_report() {
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(1000);
        let r = parse_report("done 400\n", now).unwrap();
        assert_eq!(
            (r.state.as_str(), r.ago),
            ("done", Duration::from_secs(600))
        );
        assert_eq!(parse_report("done 2000\n", now).unwrap().ago.as_secs(), 0);
        assert_eq!(parse_report("", now), None);
    }

    #[test]
    fn writes_the_end_its_hook_would() {
        assert_eq!(
            ended("done 400\n", 1000).as_deref(),
            Some("ended 1000 400\n")
        );
        assert_eq!(
            ended("error 400 {\"a\": \"b  c\"}\n", 1000).as_deref(),
            Some("ended 1000 400 error {\"a\": \"b  c\"}\n")
        );
        assert_eq!(ended("ready 400\n", 1000).as_deref(), Some("ended 1000 \n"));
        assert_eq!(ended("ended 999 400\n", 1000), None);
    }

    #[test]
    fn finds_the_claude_and_what_it_runs() {
        let all = parse_ps(
            "  10  1  10 Ss+ /Users/me/.local/bin/claude --resume abc\n\
             \x20 11 10  10 S+ node /plugins/mcp.mjs\n\
             \x20 12 10  12 S /bin/sh -c exec 3<&0; \"$@\" & watcher=$!; (read -r _ <&3; kill 0) sh git\n\
             \x20 20  1  20 Ss+ /bin/sh /data/launch/koda-claude-abc.command\n\
             \x20 21 20  20 T+ /Users/me/.local/bin/claude --resume abc\n\
             \x20 22 21  22 S /bin/zsh -c source snapshot.sh && npm run dev\n\
             \x20 30  1  30 Ss /bin/zsh -l\n\
             \x20 31 30  31 S+ /Users/me/.local/bin/claude\n",
        );
        let plan = claude_in(&all, 10, false).unwrap();
        assert_eq!(plan.pid, 10);
        assert!(!runs_something(&all, plan));
        let tab = claude_in(&all, 20, true).unwrap();
        assert_eq!(tab.pid, 21);
        assert!(tab.stopped && !plan.stopped);
        assert!(runs_something(&all, tab));
        // One the user started in their own shell is theirs.
        assert_eq!(claude_in(&all, 30, true), None);
        assert_eq!(claude_in(&all, 99, false), None);
    }

    #[test]
    fn wakes_a_suspended_claude() {
        use std::os::unix::process::CommandExt;
        let mut child = Command::new("/bin/sleep")
            .arg("60")
            .process_group(0)
            .spawn()
            .unwrap();
        let pid = child.id() as i32;
        let becomes = |stopped: bool| {
            let asked = Instant::now();
            while asked.elapsed() < Duration::from_secs(10) {
                let all = processes().unwrap();
                if all.iter().any(|p| p.pid == pid && p.stopped == stopped) {
                    return Some(all);
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            None
        };
        // SAFETY: a plain signal to the process started above.
        unsafe { libc::kill(pid, libc::SIGSTOP) };
        let all = becomes(true);
        let running = [Activity {
            id: "s-1".into(),
            pid,
            story: Some("plan".into()),
            typed: SystemTime::now(),
            draft: false,
            drew: Instant::now(),
        }];
        if let Some(all) = &all {
            wake_suspended(&running, all);
        }
        let woke = becomes(false).is_some();
        let _ = child.kill();
        let _ = child.wait();
        assert!(all.is_some() && woke);
    }

    #[test]
    fn ends_a_process_that_wont_leave() {
        let mut quick = Command::new("/bin/sleep").arg("60").spawn().unwrap();
        let pid = quick.id() as i32;
        let quick = std::cell::RefCell::new(&mut quick);
        end(pid, || !matches!(quick.borrow_mut().try_wait(), Ok(None)));
        assert!(!alive(pid));
    }
}
