//! Programs running in a pseudo-terminal, drawn by the page (xterm.js):
//! Claude Code for a story's conversations, and the user's own shells in the
//! tabs of the app's floating terminal.
//!
//! Each Claude terminal is keyed by its Claude session id; each shell tab by
//! `shell-<n>`, which can't clash with a session id (those are hex). A
//! terminal keeps running while the page that shows it goes away (another
//! tab, a reload): its recent output is kept here and replayed when the page
//! attaches again. All of them end when the app quits.

use std::borrow::Cow;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime};

use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{State, Webview};

use crate::ensure_app;
use crate::env::{ShellEnv, home, which};
use crate::idle::runs_launch_script;
use crate::sessions::has_transcript;
use crate::terminals::{
    fresh_system_prompt, prepare_status, snapshot_args, story_allowed_tools, story_dirs, story_env,
    story_settings, valid_session, valid_story,
};

/// What a shell tab's key starts with; a number follows. Claude session ids are hex, so they can't clash.
const SHELL_PREFIX: &str = "shell-";

/// A shell tab's key: `shell-<n>`.
fn shell_number(id: &str) -> Option<u64> {
    let n = id.strip_prefix(SHELL_PREFIX)?;
    if n.is_empty() || n.len() > 19 || !n.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    n.parse().ok()
}

/// How much output is kept for replay: enough for Claude Code's screen and a good stretch of scrollback.
const KEEP_BYTES: usize = 2 * 1024 * 1024;

/// What the page receives.
#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PtyEvent {
    /// Output, as text. Split UTF-8 sequences are held back until whole.
    Data { text: String },
    /// The program (Claude Code, the shell) exited.
    Exit { code: Option<u32> },
}

struct Term {
    writer: Box<dyn Write + Send>,
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    shared: Arc<Mutex<Shared>>,
    /// Set for a shell tab of the floating terminal; None for Claude.
    tab: Option<ShellTab>,
    /// The plan whose Claude it is; None for a shell tab.
    story: Option<String>,
    /// When the user last typed in it, or it started.
    typed: SystemTime,
    /// Text typed and not sent (see `leaves_draft`).
    draft: bool,
    /// It's being stopped for being idle (crate::idle): gone in a moment, not to be attached to.
    stopping: bool,
}

/// A terminal that may hold an idle Claude, for crate::idle.
pub(crate) struct Activity {
    pub id: String,
    pub pid: i32,
    pub story: Option<String>,
    pub typed: SystemTime,
    pub draft: bool,
    /// When it last drew. An `Instant` doesn't count the time the Mac sleeps,
    /// so a Claude that was working then doesn't look idle on waking.
    pub drew: Instant,
}

/// What a shell tab was opened with, for the page to show it again after a reload.
#[derive(Clone)]
struct ShellTab {
    label: Option<String>,
    /// The folder it was opened in, when it wasn't the home folder.
    dir: Option<String>,
}

/// A shell tab, as the page lists it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellInfo {
    id: String,
    /// The label it was opened with or renamed to, if any.
    label: Option<String>,
    /// The folder it was opened in, if not the home folder.
    dir: Option<String>,
    /// Its working folder now, with the home folder as `~`.
    cwd: Option<String>,
    /// The program in the foreground, when it isn't the shell itself (`vim`, `claude`).
    program: Option<String>,
    /// Something other than the shell has the foreground, named or not: a
    /// pipeline's first program, which names it, may have exited.
    busy: bool,
    exited: bool,
}

/// What the reader thread and the commands share.
struct Shared {
    /// The page's channel, while a page is attached.
    channel: Option<Channel<PtyEvent>>,
    /// Recent output, for replay.
    kept: String,
    /// When it last printed anything.
    drew: Instant,
    exited: Option<Option<u32>>,
}

#[derive(Default)]
pub struct Ptys(Mutex<HashMap<String, Term>>);

impl Ptys {
    /// End every terminal (the app is quitting).
    pub fn kill_all(&self) {
        if let Ok(mut terms) = self.0.lock() {
            for (_, mut t) in terms.drain() {
                let _ = t.child.kill();
            }
        }
    }

    /// The terminals still running, but for those already being stopped.
    pub(crate) fn claudes(&self) -> Result<Vec<Activity>, String> {
        let terms = self.0.lock().map_err(|_| "terminal lock")?;
        Ok(terms
            .iter()
            .filter(|(_, t)| !t.stopping)
            .filter_map(|(id, t)| {
                let drew = {
                    let s = t.shared.lock().ok()?;
                    s.exited.is_none().then_some(s.drew)?
                };
                Some(Activity {
                    id: id.clone(),
                    pid: i32::try_from(t.child.process_id()?).ok()?,
                    story: t.story.clone(),
                    typed: t.typed,
                    draft: t.draft,
                    drew,
                })
            })
            .collect())
    }

    /// Mark a Claude as being stopped, or not after all.
    pub(crate) fn set_stopping(&self, session: &str, on: bool) {
        if let Ok(mut terms) = self.0.lock()
            && let Some(t) = terms.get_mut(session)
        {
            t.stopping = on;
        }
    }

    /// Whether a Claude's process has exited; it's reaped if so.
    pub(crate) fn reaped(&self, session: &str) -> bool {
        let Ok(mut terms) = self.0.lock() else {
            return false;
        };
        terms
            .get_mut(session)
            .is_none_or(|t| !matches!(t.child.try_wait(), Ok(None)))
    }

    /// A Claude has been stopped: forget its terminal.
    pub(crate) fn stopped(&self, session: &str) {
        if let Ok(mut terms) = self.0.lock()
            && terms.get(session).is_some_and(|t| t.stopping)
        {
            terms.remove(session);
        }
    }

    /// The terminals, once `session` isn't being stopped any more.
    fn once_stopped(&self, session: &str) -> Result<MutexGuard<'_, HashMap<String, Term>>, String> {
        loop {
            let terms = self.0.lock().map_err(|_| "terminal lock")?;
            if !terms.get(session).is_some_and(|t| t.stopping) {
                return Ok(terms);
            }
            drop(terms);
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

/// Scripts a shell tab runs on its first start instead of a plain login shell
/// (Claude Code in a worktree, then the shell: see `terminals::launch`), by
/// tab id. Taken when the tab's shell starts, so a restarted tab, or a new
/// shell after the first exited, is a plain login shell: never a second
/// Claude on the same session.
#[derive(Default)]
pub struct FirstRuns(Mutex<HashMap<String, PathBuf>>);

impl FirstRuns {
    /// Run `script` when shell tab `id` first starts.
    pub(crate) fn queue(&self, id: &str, script: PathBuf) -> Result<(), String> {
        if shell_number(id).is_none() {
            return Err(format!("not a shell tab: {id}"));
        }
        let mut runs = self.0.lock().map_err(|_| "terminal lock")?;
        runs.insert(id.to_string(), script);
        Ok(())
    }

    /// The script tab `id` runs as it starts, if it has one waiting: only once.
    fn take(&self, id: &str) -> Option<PathBuf> {
        self.0.lock().ok()?.remove(id)
    }
}

/// Start a story's Claude in a terminal, or attach to it when it's already
/// running. A session with a transcript is resumed (with `prompt` as its next
/// message when `resume`); one without starts under its id, with `prompt` as
/// its first message, or none: a planner waits for the user. Returns whether it was already running
/// (its recent output is sent first, for the page to replay). One being
/// stopped for being idle is waited for, then resumed: off the main thread.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn pty_story_claude(
    webview: Webview,
    env: State<'_, ShellEnv>,
    ptys: State<'_, Ptys>,
    story: String,
    session: String,
    prompt: Option<String>,
    resume: Option<bool>,
    add_dirs: Vec<String>,
    cwd: Option<String>,
    system: Option<String>,
    cols: u16,
    rows: u16,
    on_event: Channel<PtyEvent>,
) -> Result<bool, String> {
    ensure_app(&webview)?;
    if !valid_story(&story) {
        return Err(format!("not a story: {story}"));
    }
    if !valid_session(&session) {
        return Err(format!("not a session id: {session}"));
    }
    let mut terms = ptys.once_stopped(&session)?;
    if let Some(t) = terms.get(&session) {
        if !t.exited() {
            attach(&t.shared, on_event);
            let _ = t.master.resize(size(cols, rows));
            return Ok(true);
        }
        // It exited: resuming it (from the drawer, or with a message) starts it again.
        if let Some(mut old) = terms.remove(&session) {
            let _ = old.child.kill();
        }
    }

    let vars = env.get();
    let claude = which("claude", &vars).ok_or("claude was not found on the login shell's PATH")?;
    let (dir, add_dirs) = story_dirs(&story, &session, cwd.as_deref(), &add_dirs)?;
    let fresh_system = fresh_system_prompt(&claude, &vars);
    // Without a transcript (a new one, or one closed before the user typed), it starts under its id.
    let resume = has_transcript(&vars, &session) && (prompt.is_none() || resume.unwrap_or(false));

    let mut cmd = CommandBuilder::new(claude);
    prepare_status(&story, &session)?;
    let settings = story_settings(&story, &session, &add_dirs);
    cmd.args(story_args(
        &session,
        prompt.as_deref(),
        resume,
        fresh_system,
        system.as_deref(),
        &add_dirs,
        &settings,
        &story_allowed_tools(&story),
    ));
    cmd.cwd(&dir);
    cmd.env_clear();
    for (k, v) in &vars {
        cmd.env(k, v);
    }
    let path = vars.get("PATH").cloned().unwrap_or_default();
    for (k, v) in story_env(&story, &path)? {
        cmd.env(k, v);
    }
    terminal_env(&mut cmd, &vars);
    let mut term =
        start(cmd, cols, rows, on_event).map_err(|e| format!("couldn't start claude: {e}"))?;
    term.story = Some(story);
    terms.insert(session, term);
    Ok(false)
}

/// Start the user's login shell in the floating terminal's tab `id`
/// (`shell-<n>`), or attach to it when it's running. One that has exited is
/// replaced by a fresh one. A new shell starts in `cwd` (the home folder
/// without one) and keeps `label` for the tab, both kept for `pty_shells`.
/// The tab's first shell runs its script from `FirstRuns`, if it has one.
/// Returns whether it was already running (its recent output is sent first,
/// for the page to replay).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn pty_shell(
    webview: Webview,
    env: State<'_, ShellEnv>,
    ptys: State<'_, Ptys>,
    runs: State<'_, FirstRuns>,
    id: String,
    cwd: Option<String>,
    label: Option<String>,
    cols: u16,
    rows: u16,
    on_event: Channel<PtyEvent>,
) -> Result<bool, String> {
    ensure_app(&webview)?;
    if shell_number(&id).is_none() {
        return Err(format!("not a shell tab: {id}"));
    }
    let mut terms = ptys.0.lock().map_err(|_| "terminal lock")?;
    if let Some(t) = terms.get(&id) {
        if !t.exited() {
            attach(&t.shared, on_event);
            let _ = t.master.resize(size(cols, rows));
            return Ok(true);
        }
        if let Some(mut old) = terms.remove(&id) {
            let _ = old.child.kill();
        }
    }
    let home = home();
    let dir = shell_dir(cwd.as_deref(), &home)?;
    let script = runs.take(&id);
    let cmd = shell_command(&env.get(), &dir, script.as_deref());
    let mut term =
        start(cmd, cols, rows, on_event).map_err(|e| format!("couldn't start the shell: {e}"))?;
    term.tab = Some(ShellTab {
        label: tab_label(label),
        dir: (dir != home).then(|| dir.display().to_string()),
    });
    terms.insert(id, term);
    Ok(false)
}

/// The floating terminal's shell tabs, oldest first: running or exited,
/// until the page closes them with `pty_kill`.
#[tauri::command]
pub fn pty_shells(webview: Webview, ptys: State<'_, Ptys>) -> Result<Vec<ShellInfo>, String> {
    ensure_app(&webview)?;
    let terms = ptys.0.lock().map_err(|_| "terminal lock")?;
    let home = home();
    let mut tabs: Vec<(u64, ShellInfo)> = terms
        .iter()
        .filter_map(|(id, t)| {
            let tab = t.tab.as_ref()?;
            let n = shell_number(id)?;
            let exited = t.exited();
            let (cwd, program, busy) = if exited {
                (None, None, false)
            } else {
                let fg = t.foreground();
                let shell = t.child.process_id().and_then(|p| i32::try_from(p).ok());
                let other = fg.filter(|&p| Some(p) != shell);
                (
                    fg.and_then(cwd_of).map(|dir| tilde(&dir, &home)),
                    other.and_then(name_of),
                    other.is_some(),
                )
            };
            Some((
                n,
                ShellInfo {
                    id: id.clone(),
                    label: tab.label.clone(),
                    dir: tab.dir.clone(),
                    cwd,
                    program,
                    busy,
                    exited,
                },
            ))
        })
        .collect();
    tabs.sort_by_key(|(n, _)| *n);
    Ok(tabs.into_iter().map(|(_, info)| info).collect())
}

/// Rename shell tab `id`: `label` is shown instead of its foreground program
/// or folder, and None (or a blank one) goes back to those. It's kept for
/// `pty_shells`, so the name outlives a page reload. Returns whether the tab
/// has a shell here: one never started keeps nothing, its label goes to
/// `pty_shell` when it starts.
#[tauri::command]
pub fn pty_shell_label(
    webview: Webview,
    ptys: State<'_, Ptys>,
    id: String,
    label: Option<String>,
) -> Result<bool, String> {
    ensure_app(&webview)?;
    let mut terms = ptys.0.lock().map_err(|_| "terminal lock")?;
    let Some(tab) = terms.get_mut(&id).and_then(|t| t.tab.as_mut()) else {
        return Ok(false);
    };
    tab.label = tab_label(label);
    Ok(true)
}

/// A shell tab's label as kept: trimmed, and None when blank.
fn tab_label(label: Option<String>) -> Option<String> {
    label
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
}

/// A shell tab's working folder, as its foreground program sees it, with the
/// home folder as `~`. None when it isn't running.
#[tauri::command]
pub fn pty_shell_cwd(
    webview: Webview,
    ptys: State<'_, Ptys>,
    id: String,
) -> Result<Option<String>, String> {
    ensure_app(&webview)?;
    let terms = ptys.0.lock().map_err(|_| "terminal lock")?;
    let Some(t) = terms.get(&id).filter(|t| t.tab.is_some() && !t.exited()) else {
        return Ok(None);
    };
    Ok(t.foreground()
        .and_then(cwd_of)
        .map(|dir| tilde(&dir, &home())))
}

/// The folder a new shell tab starts in: `cwd` (`~` expanded), which must be
/// a folder, or the home folder.
fn shell_dir(cwd: Option<&str>, home: &Path) -> Result<PathBuf, String> {
    let Some(cwd) = cwd.map(str::trim).filter(|c| !c.is_empty()) else {
        return Ok(home.to_path_buf());
    };
    let dir = if cwd == "~" {
        home.to_path_buf()
    } else if let Some(rest) = cwd.strip_prefix("~/") {
        home.join(rest)
    } else {
        PathBuf::from(cwd)
    };
    if dir.is_absolute() && dir.is_dir() {
        Ok(dir)
    } else {
        Err(format!("not a folder: {cwd}"))
    }
}

/// The user's login shell (`$SHELL -l`) in `dir`, with the login shell's
/// environment. With `script`, POSIX sh runs it instead, whatever the user's
/// shell: it ends by exec'ing that login shell.
fn shell_command(
    vars: &HashMap<String, String>,
    dir: &Path,
    script: Option<&Path>,
) -> CommandBuilder {
    let shell = vars
        .get("SHELL")
        .filter(|s| !s.is_empty())
        .map_or("/bin/zsh", String::as_str);
    let mut cmd = match script {
        Some(script) => {
            let mut c = CommandBuilder::new("/bin/sh");
            c.arg(script);
            c
        }
        None => {
            let mut c = CommandBuilder::new(shell);
            c.arg("-l");
            c
        }
    };
    cmd.cwd(dir);
    cmd.env_clear();
    // The variables describe the shell that captured them; this one sets its own.
    for (k, v) in vars {
        if !matches!(k.as_str(), "SHLVL" | "OLDPWD" | "_") {
            cmd.env(k, v);
        }
    }
    cmd.env("PWD", dir);
    terminal_env(&mut cmd, vars);
    cmd
}

/// What every program in a terminal here is told about it.
fn terminal_env(cmd: &mut CommandBuilder, vars: &HashMap<String, String>) {
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    if !vars.contains_key("LANG") {
        cmd.env("LANG", "en_US.UTF-8");
    }
}

/// Run `cmd` in a new terminal, its output streaming to `on_event`.
fn start(
    cmd: CommandBuilder,
    cols: u16,
    rows: u16,
    on_event: Channel<PtyEvent>,
) -> Result<Term, String> {
    let pair = native_pty_system()
        .openpty(size(cols, rows))
        .map_err(|e| format!("couldn't open a terminal: {e}"))?;
    let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);
    let reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    let shared = Arc::new(Mutex::new(Shared {
        channel: Some(on_event),
        kept: String::new(),
        drew: Instant::now(),
        exited: None,
    }));
    spawn_reader(reader, shared.clone());
    Ok(Term {
        writer,
        master: pair.master,
        child,
        shared,
        tab: None,
        story: None,
        typed: SystemTime::now(),
        draft: false,
        stopping: false,
    })
}

impl Term {
    fn exited(&self) -> bool {
        self.shared
            .lock()
            .map(|s| s.exited.is_some())
            .unwrap_or(true)
    }

    /// Whether the user's shell runs here, with its job control. Not in a
    /// Claude's own terminal, nor in a shell tab while the script Koda opened
    /// it with still runs Claude: the shell comes after.
    fn has_shell(&self) -> bool {
        self.tab.is_some() && !self.child.process_id().is_some_and(runs_launch_script)
    }

    /// Write keys or pasted text to the program, without Ctrl-Z when there's no shell.
    fn send(&mut self, data: &str) -> Result<(), String> {
        let data = if data.contains(CTRL_Z) && !self.has_shell() {
            without_ctrl_z(data)
        } else {
            Cow::Borrowed(data)
        };
        if data.is_empty() {
            return Ok(());
        }
        if is_typing(&data) {
            self.typed = SystemTime::now();
            self.draft = leaves_draft(&data, self.draft);
        }
        self.writer
            .write_all(data.as_bytes())
            .map_err(|e| e.to_string())?;
        self.writer.flush().map_err(|e| e.to_string())
    }

    /// The terminal's foreground process (its group's leader), or its own program.
    fn foreground(&self) -> Option<i32> {
        self.master
            .process_group_leader()
            .or_else(|| self.child.process_id().and_then(|p| i32::try_from(p).ok()))
    }
}

/// A process's program name.
#[cfg(target_os = "macos")]
fn name_of(pid: libc::pid_t) -> Option<String> {
    let mut buf = [0u8; 256];
    // SAFETY: proc_name writes at most `buf.len()` bytes into `buf`.
    let n = unsafe { libc::proc_name(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    let n = usize::try_from(n).ok().filter(|&n| n > 0)?;
    Some(String::from_utf8_lossy(&buf[..n.min(buf.len())]).into_owned())
}

#[cfg(not(target_os = "macos"))]
fn name_of(pid: i32) -> Option<String> {
    let name = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
    Some(name.trim().to_string()).filter(|n| !n.is_empty())
}

/// A process's current working folder.
#[cfg(target_os = "macos")]
pub(crate) fn cwd_of(pid: libc::pid_t) -> Option<PathBuf> {
    use std::ffi::CStr;
    use std::os::unix::ffi::OsStrExt;
    // SAFETY: proc_pidinfo fills at most `size` bytes of a plain C struct, which all-zeroes is a valid value of.
    let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
    // SAFETY: `info` is `size` bytes long, and the call writes no more than that.
    let n = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDVNODEPATHINFO,
            0,
            (&raw mut info).cast(),
            size,
        )
    };
    if n != size {
        return None;
    }
    let path = info.pvi_cdir.vip_path.as_flattened();
    // SAFETY: c_char and u8 have the same size; the slice is the array's own memory.
    let bytes = unsafe { std::slice::from_raw_parts(path.as_ptr().cast::<u8>(), path.len()) };
    let dir = CStr::from_bytes_until_nul(bytes).ok()?;
    (!dir.is_empty()).then(|| PathBuf::from(std::ffi::OsStr::from_bytes(dir.to_bytes())))
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn cwd_of(pid: i32) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/cwd")).ok()
}

/// A folder as a shell prompt shows it: the home folder as `~`.
fn tilde(dir: &Path, home: &Path) -> String {
    match dir.strip_prefix(home) {
        Ok(rest) if rest.as_os_str().is_empty() => "~".into(),
        Ok(rest) if home != Path::new("/") => format!("~/{}", rest.display()),
        _ => dir.display().to_string(),
    }
}

const PASTE: &str = "\x1b[200~";

/// Whether input is the user's doing: keys, a paste or the mouse, not what
/// xterm.js answers by itself (it was asked about itself, it got or lost the focus).
fn is_typing(data: &str) -> bool {
    let answer = data.strip_prefix("\x1b[").is_some_and(|rest| {
        matches!(rest, "I" | "O")
            || (rest.starts_with(['?', '>']) || rest.ends_with(['R', 'n', 't']))
    });
    !answer && !data.starts_with("\x1b]") && !data.starts_with("\x1bP")
}

/// Whether text is left unsent in a terminal's prompt after this input:
/// stopping its Claude would lose it. Enter sends it and Ctrl-C clears it. A
/// lone digit answers a menu. Text the user deleted again still counts, so its
/// Claude is kept rather than stopped.
fn leaves_draft(data: &str, before: bool) -> bool {
    if data.starts_with(PASTE) {
        return true;
    }
    // Other keys: arrows, Escape, Shift-Enter.
    if data.starts_with('\x1b') {
        return before;
    }
    if data.ends_with('\r') || data.contains('\x03') {
        return false;
    }
    let digit = data.len() == 1 && data.bytes().all(|b| b.is_ascii_digit());
    before || (!digit && data.chars().any(|c| !c.is_control() && !c.is_whitespace()))
}

/// Ctrl-Z, as a terminal sends it.
const CTRL_Z: char = '\x1a';

/// Keys for a Claude with no shell around it, without Ctrl-Z: Claude Code would
/// suspend itself, and there's no `fg` to bring it back. A paste is only text,
/// so it stays whole.
fn without_ctrl_z(data: &str) -> Cow<'_, str> {
    if data.starts_with(PASTE) || !data.contains(CTRL_Z) {
        Cow::Borrowed(data)
    } else {
        Cow::Owned(data.replace(CTRL_Z, ""))
    }
}

/// Send keys or pasted text to a terminal. Ctrl-Z only goes to a shell.
#[tauri::command]
pub fn pty_write(
    webview: Webview,
    ptys: State<'_, Ptys>,
    session: String,
    data: String,
) -> Result<(), String> {
    ensure_app(&webview)?;
    let mut terms = ptys.0.lock().map_err(|_| "terminal lock")?;
    let t = terms
        .get_mut(&session)
        .ok_or("that terminal isn't running")?;
    t.send(&data)
}

#[tauri::command]
pub fn pty_resize(
    webview: Webview,
    ptys: State<'_, Ptys>,
    session: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    ensure_app(&webview)?;
    let terms = ptys.0.lock().map_err(|_| "terminal lock")?;
    let t = terms.get(&session).ok_or("that terminal isn't running")?;
    t.master.resize(size(cols, rows)).map_err(|e| e.to_string())
}

/// End a terminal's program. A Claude session can be resumed later. A shell
/// tab closed before it started drops the script it would have run.
#[tauri::command]
pub fn pty_kill(
    webview: Webview,
    ptys: State<'_, Ptys>,
    runs: State<'_, FirstRuns>,
    session: String,
) -> Result<(), String> {
    ensure_app(&webview)?;
    runs.take(&session);
    let mut terms = ptys.0.lock().map_err(|_| "terminal lock")?;
    // One being stopped is on its way out; it stays listed until then, so nothing resumes it too early.
    if terms.get(&session).is_some_and(|t| t.stopping) {
        return Ok(());
    }
    if let Some(mut t) = terms.remove(&session) {
        let _ = t.child.kill();
    }
    Ok(())
}

/// The Claude sessions with a terminal running (not the shell tabs).
#[tauri::command]
pub fn pty_running(webview: Webview, ptys: State<'_, Ptys>) -> Result<Vec<String>, String> {
    ensure_app(&webview)?;
    let terms = ptys.0.lock().map_err(|_| "terminal lock")?;
    Ok(terms
        .iter()
        .filter(|(_, t)| t.tab.is_none() && !t.stopping && !t.exited())
        .map(|(id, _)| id.clone())
        .collect())
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: rows.max(2),
        cols: cols.max(10),
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// Claude Code's arguments for a story: a new conversation (with its first
/// message, when there's a prompt) or, with `resume`, one resumed (with a next
/// message, when there's a prompt), the repos it may read, and edits to the
/// story's files without asking.
#[allow(clippy::too_many_arguments)]
pub(crate) fn story_args(
    session: &str,
    prompt: Option<&str>,
    resume: bool,
    fresh_system: bool,
    system: Option<&str>,
    add_dirs: &[PathBuf],
    settings: &str,
    edits: &[String],
) -> Vec<String> {
    // The prompt goes first: `--add-dir` and `--allowedTools` take any number of values.
    let mut args: Vec<String> = prompt.iter().map(|p| p.to_string()).collect();
    let how = if resume { "--resume" } else { "--session-id" };
    args.extend([how.into(), session.into()]);
    // The user's instructions for this Claude, at every start and resume.
    args.extend(snapshot_args(fresh_system).iter().map(|a| a.to_string()));
    if let Some(text) = system.filter(|t| !t.trim().is_empty()) {
        args.extend(["--append-system-prompt".into(), text.to_string()]);
    }
    for d in add_dirs {
        args.extend(["--add-dir".into(), d.to_string_lossy().into_owned()]);
    }
    args.extend(["--settings".into(), settings.into()]);
    args.push("--allowedTools".into());
    args.extend(edits.iter().cloned());
    args
}

/// A new page shows this terminal: replay what it missed, then stream to it.
fn attach(shared: &Arc<Mutex<Shared>>, channel: Channel<PtyEvent>) {
    let Ok(mut s) = shared.lock() else { return };
    if !s.kept.is_empty() {
        let _ = channel.send(PtyEvent::Data {
            text: s.kept.clone(),
        });
    }
    if let Some(code) = s.exited {
        let _ = channel.send(PtyEvent::Exit { code });
    }
    s.channel = Some(channel);
}

fn spawn_reader(mut reader: Box<dyn Read + Send>, shared: Arc<Mutex<Shared>>) {
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        let mut pending: Vec<u8> = Vec::new();
        loop {
            let n = match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            pending.extend_from_slice(&buf[..n]);
            let text = take_utf8(&mut pending);
            if text.is_empty() {
                continue;
            }
            let Ok(mut s) = shared.lock() else { break };
            s.drew = Instant::now();
            s.kept.push_str(&text);
            trim_kept(&mut s.kept);
            // When the page has gone away, keep collecting for the next one.
            if let Some(ch) = &s.channel
                && ch.send(PtyEvent::Data { text }).is_err()
            {
                s.channel = None;
            }
        }
        if let Ok(mut s) = shared.lock() {
            s.exited = Some(None);
            if let Some(ch) = &s.channel {
                let _ = ch.send(PtyEvent::Exit { code: None });
            }
        }
    });
}

/// The longest whole-UTF-8 prefix of `pending`, removed from it. Invalid
/// bytes become U+FFFD; an incomplete sequence at the end waits for more.
fn take_utf8(pending: &mut Vec<u8>) -> String {
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(s) => {
                out.push_str(s);
                pending.clear();
                return out;
            }
            Err(e) => {
                let valid = e.valid_up_to();
                out.push_str(std::str::from_utf8(&pending[..valid]).unwrap_or_default());
                match e.error_len() {
                    // Incomplete at the end: keep it for the next read.
                    None => {
                        pending.drain(..valid);
                        return out;
                    }
                    Some(bad) => {
                        out.push('\u{FFFD}');
                        pending.drain(..valid + bad);
                    }
                }
            }
        }
    }
}

/// Keep the last `KEEP_BYTES` of output, cut at a line start so replay begins cleanly.
fn trim_kept(kept: &mut String) {
    if kept.len() <= KEEP_BYTES {
        return;
    }
    let mut cut = kept.len() - KEEP_BYTES;
    while !kept.is_char_boundary(cut) {
        cut += 1;
    }
    let cut = kept[cut..].find('\n').map(|i| cut + i + 1).unwrap_or(cut);
    kept.drain(..cut);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_a_tab_label_trimmed_or_none() {
        assert_eq!(
            tab_label(Some("  web#317 ".into())).as_deref(),
            Some("web#317")
        );
        assert_eq!(tab_label(Some("   ".into())), None);
        assert_eq!(tab_label(Some(String::new())), None);
        assert_eq!(tab_label(None), None);
    }

    #[test]
    fn knows_unsent_text() {
        let after = |keys: &[&str]| keys.iter().fold(false, |d, k| leaves_draft(k, d));
        assert!(after(&["f", "i", "x"]));
        assert!(after(&["\x1b[200~a paste\x1b[201~"]));
        // Shift-Enter is a new line in it; arrows move in it.
        assert!(after(&["a", "\x1b\r", "\x1b[A"]));
        // Sent (also a message Koda types in), cleared, or a menu's answer.
        assert!(!after(&["a", "\r"]));
        assert!(!after(&["a message", "\r"]));
        assert!(!after(&["a", "\x03"]));
        assert!(!after(&["2"]));
        assert!(!after(&["\x1b[B", " ", "\x7f"]));
    }

    #[test]
    fn tells_typing_from_the_terminals_own_answers() {
        for typed in [
            "a",
            "\r",
            "\x1b",
            "\x1b[A",
            "\x1b[200~x\x1b[201~",
            "\x1b[<64;10;5M",
        ] {
            assert!(is_typing(typed), "{typed:?}");
        }
        for answer in [
            "\x1b[I",
            "\x1b[O",
            "\x1b[?1;2c",
            "\x1b[>0;276;0c",
            "\x1b[12;40R",
            "\x1b[0n",
            "\x1b]11;rgb:0000/0000/0000\x1b\\",
        ] {
            assert!(!is_typing(answer), "{answer:?}");
        }
    }

    #[test]
    fn drops_ctrl_z_but_not_from_a_paste() {
        assert_eq!(without_ctrl_z("\x1a"), "");
        assert_eq!(without_ctrl_z("a\x1ab"), "ab");
        for kept in ["a", "\x03", "\x1b[A", "\x1b[200~a\x1ab\x1b[201~"] {
            assert_eq!(without_ctrl_z(kept), kept);
        }
    }

    /// A terminal running `cmd`, in a shell tab or not.
    #[cfg(unix)]
    fn term_running(cmd: CommandBuilder, tab: bool) -> Term {
        let mut term = start(cmd, 80, 24, Channel::new(|_| Ok(()))).unwrap();
        term.tab = tab.then_some(ShellTab {
            label: None,
            dir: None,
        });
        term
    }

    #[cfg(unix)]
    fn wait_for(what: &str, done: impl Fn() -> bool) {
        let asked = Instant::now();
        while !done() {
            assert!(asked.elapsed() < Duration::from_secs(10), "never: {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[cfg(unix)]
    #[test]
    fn ctrl_z_suspends_in_a_shell_tab_and_fg_resumes() {
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.arg("-i");
        let mut tab = term_running(cmd, true);
        let shell = tab.child.process_id().and_then(|p| i32::try_from(p).ok());
        tab.send("sleep 60\r").unwrap();
        wait_for("sleep runs", || tab.foreground() != shell);
        let sleep = tab.foreground();
        tab.send("\x1a").unwrap();
        wait_for("the shell is back", || tab.foreground() == shell);
        tab.send("fg\r").unwrap();
        wait_for("sleep is back", || tab.foreground() == sleep);
        tab.send("\x03").unwrap();
        let _ = tab.child.kill();
    }

    #[cfg(unix)]
    #[test]
    fn ctrl_z_never_reaches_a_program_without_a_shell() {
        let mut term = term_running(CommandBuilder::new("/bin/cat"), false);
        term.send("\x1a").unwrap();
        term.send("still here\r").unwrap();
        let kept = || term.shared.lock().unwrap().kept.clone();
        // Once echoed by the terminal, once by cat. Ctrl-Z would be echoed as ^Z.
        wait_for("cat answers", || kept().matches("still here").count() == 2);
        assert!(!kept().contains("^Z"), "{:?}", kept());
        let _ = term.child.kill();
    }

    #[cfg(unix)]
    #[test]
    fn a_tab_has_a_shell_once_its_script_ends() {
        let dir = std::env::temp_dir()
            .join(format!("koda-ctrl-z-{}", std::process::id()))
            .join("launch");
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("koda-claude-1.command");
        // As Koda's script: Claude (here `read`), then the shell takes over.
        std::fs::write(&script, "read -r _\nexec /bin/sh\n").unwrap();
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.arg(&script);
        let mut tab = term_running(cmd, true);
        assert!(!tab.has_shell());
        tab.writer.write_all(b"\r").unwrap();
        wait_for("the shell takes over", || tab.has_shell());
        let _ = tab.child.kill();
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());

        // A plain shell tab, and a Claude's own terminal.
        for in_tab in [true, false] {
            let mut term = term_running(CommandBuilder::new("/bin/sh"), in_tab);
            assert_eq!(term.has_shell(), in_tab);
            let _ = term.child.kill();
        }
    }

    #[test]
    fn holds_back_split_utf8() {
        let bytes = "héllo ✓".as_bytes();
        let mut pending = bytes[..bytes.len() - 1].to_vec();
        assert_eq!(take_utf8(&mut pending), "héllo ");
        assert_eq!(pending.len(), 2);
        pending.push(*bytes.last().unwrap());
        assert_eq!(take_utf8(&mut pending), "✓");
        assert!(pending.is_empty());

        let mut bad = vec![b'a', 0xff, b'b'];
        assert_eq!(take_utf8(&mut bad), "a\u{FFFD}b");
    }

    #[test]
    fn keeps_the_end_from_a_line_start() {
        let mut kept = "x".repeat(KEEP_BYTES) + "\nlast line";
        trim_kept(&mut kept);
        assert_eq!(kept, "last line");
    }

    #[test]
    fn builds_story_arguments() {
        let dirs = [PathBuf::from("/a b")];
        let edits = ["Edit(//x/graph.json)".to_string()];
        let first = story_args(
            "s-1",
            Some("hi there"),
            false,
            false,
            None,
            &dirs,
            "{}",
            &edits,
        );
        assert_eq!(
            &first[..5],
            ["hi there", "--session-id", "s-1", "--add-dir", "/a b"]
        );
        assert_eq!(first.last().unwrap(), "Edit(//x/graph.json)");
        let resume = story_args("s-1", None, true, false, None, &[], "{}", &edits);
        assert_eq!(
            &resume[..5],
            ["--resume", "s-1", "--settings", "{}", "--allowedTools"]
        );
        let next = story_args(
            "s-1",
            Some("and now this"),
            true,
            false,
            None,
            &[],
            "{}",
            &edits,
        );
        assert_eq!(&next[..3], ["and now this", "--resume", "s-1"]);
        // A planner starts with no first message; one without a transcript starts again under its id.
        let idle = story_args("s-1", None, false, false, None, &[], "{}", &edits);
        assert_eq!(&idle[..3], ["--session-id", "s-1", "--settings"]);
        assert!(
            !first
                .iter()
                .chain(&resume)
                .chain(&next)
                .any(|a| a == "--append-system-prompt")
        );
    }

    #[test]
    fn a_story_claude_gets_the_users_instructions_at_every_launch() {
        let dirs = [PathBuf::from("/a")];
        let new = story_args(
            "s-1",
            Some("hi"),
            false,
            true,
            Some("Be terse."),
            &dirs,
            "{}",
            &[],
        );
        assert_eq!(
            &new[..9],
            [
                "hi",
                "--session-id",
                "s-1",
                "--system-prompt-snapshot",
                "off",
                "--append-system-prompt",
                "Be terse.",
                "--add-dir",
                "/a"
            ]
        );
        let resume = story_args("s-1", None, true, true, Some("Be terse."), &dirs, "{}", &[]);
        assert_eq!(
            &resume[..6],
            [
                "--resume",
                "s-1",
                "--system-prompt-snapshot",
                "off",
                "--append-system-prompt",
                "Be terse."
            ]
        );
        let next = story_args(
            "s-1",
            Some("go"),
            true,
            true,
            Some("Be terse."),
            &[],
            "{}",
            &[],
        );
        assert_eq!(
            &next[3..7],
            [
                "--system-prompt-snapshot",
                "off",
                "--append-system-prompt",
                "Be terse."
            ]
        );
        // A blank field adds nothing, but the snapshot stays off, so text cleared since leaves a resumed one.
        let blank = story_args("s-1", None, true, true, Some("  \n"), &[], "{}", &[]);
        assert!(!blank.iter().any(|a| a == "--append-system-prompt"));
        assert_eq!(&blank[2..4], ["--system-prompt-snapshot", "off"]);
        // An older claude, without the flag, gets none.
        let old = story_args("s-1", None, true, false, None, &[], "{}", &[]);
        assert!(!old.iter().any(|a| a == "--system-prompt-snapshot"));
    }

    #[test]
    fn starts_a_login_shell_at_home() {
        let vars = HashMap::from([
            ("SHELL".to_string(), "/opt/homebrew/bin/fish".to_string()),
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
            ("SHLVL".to_string(), "2".to_string()),
            ("PWD".to_string(), "/Applications".to_string()),
        ]);
        let cmd = shell_command(&vars, Path::new("/Users/me"), None);
        assert_eq!(cmd.get_argv(), &["/opt/homebrew/bin/fish", "-l"]);
        assert_eq!(cmd.get_cwd().unwrap(), "/Users/me");
        assert_eq!(cmd.get_env("PATH").unwrap(), "/usr/bin:/bin");
        assert_eq!(cmd.get_env("PWD").unwrap(), "/Users/me");
        assert_eq!(cmd.get_env("TERM").unwrap(), "xterm-256color");
        assert!(cmd.get_env("SHLVL").is_none());

        let without = shell_command(&HashMap::new(), Path::new("/Users/me"), None);
        assert_eq!(without.get_argv(), &["/bin/zsh", "-l"]);
        assert_eq!(without.get_env("LANG").unwrap(), "en_US.UTF-8");
    }

    #[test]
    fn runs_a_script_with_sh_whatever_the_shell() {
        let vars = HashMap::from([
            ("SHELL".to_string(), "/opt/homebrew/bin/fish".to_string()),
            ("SHLVL".to_string(), "2".to_string()),
        ]);
        let script = Path::new("/data/launch/koda-claude-1.command");
        let cmd = shell_command(&vars, Path::new("/w/t"), Some(script));
        assert_eq!(
            cmd.get_argv(),
            &["/bin/sh", "/data/launch/koda-claude-1.command"]
        );
        assert_eq!(cmd.get_cwd().unwrap(), "/w/t");
        // The script ends in the user's shell, so it keeps $SHELL.
        assert_eq!(cmd.get_env("SHELL").unwrap(), "/opt/homebrew/bin/fish");
        assert!(cmd.get_env("SHLVL").is_none());
    }

    #[test]
    fn runs_a_tab_script_on_its_first_start_only() {
        let runs = FirstRuns::default();
        assert!(runs.queue("0f3c2a1b-77aa", PathBuf::from("/s")).is_err());
        runs.queue("shell-7", PathBuf::from("/s")).unwrap();
        assert_eq!(runs.take("shell-8"), None);
        assert_eq!(runs.take("shell-7"), Some(PathBuf::from("/s")));
        // A restart, or a new shell after Claude's has exited: a plain login shell.
        assert_eq!(runs.take("shell-7"), None);
    }

    #[test]
    fn knows_a_shell_tab_key() {
        assert_eq!(shell_number("shell-1"), Some(1));
        assert_eq!(shell_number("shell-1765270000123"), Some(1_765_270_000_123));
        assert_eq!(shell_number("shell"), None);
        assert_eq!(shell_number("shell-"), None);
        assert_eq!(shell_number("shell-1a"), None);
        assert_eq!(shell_number("shell--1"), None);
        assert_eq!(shell_number("0f3c2a1b-77aa-4e5d-9c1e-1234567890ab"), None);
        // Never a Claude session id, and the other way round.
        assert!(!crate::terminals::valid_session("shell-1"));
    }

    #[test]
    fn opens_a_shell_tab_in_a_folder() {
        let home = std::env::temp_dir().canonicalize().unwrap();
        assert_eq!(shell_dir(None, &home).unwrap(), home);
        assert_eq!(shell_dir(Some(" "), &home).unwrap(), home);
        assert_eq!(shell_dir(Some("~"), &home).unwrap(), home);
        let here = std::env::current_dir().unwrap();
        assert_eq!(
            shell_dir(Some(here.to_str().unwrap()), &home).unwrap(),
            here
        );
        assert!(shell_dir(Some("relative/dir"), &home).is_err());
        assert!(shell_dir(Some("/no/such/folder/here"), &home).is_err());
        assert!(shell_dir(Some("~/no-such-folder-here-xyz"), &home).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn knows_a_process_name() {
        let pid = i32::try_from(std::process::id()).unwrap();
        assert!(name_of(pid).is_some_and(|n| !n.is_empty()));
    }

    #[test]
    fn shows_home_as_a_tilde() {
        let home = Path::new("/Users/me");
        assert_eq!(tilde(Path::new("/Users/me"), home), "~");
        assert_eq!(tilde(Path::new("/Users/me/code/x"), home), "~/code/x");
        assert_eq!(tilde(Path::new("/Users/meg"), home), "/Users/meg");
        assert_eq!(tilde(Path::new("/tmp"), home), "/tmp");
    }

    #[cfg(unix)]
    #[test]
    fn knows_a_process_cwd() {
        let here = std::env::current_dir().unwrap();
        let pid = i32::try_from(std::process::id()).unwrap();
        assert_eq!(
            cwd_of(pid).map(|p| p.canonicalize().unwrap()),
            Some(here.canonicalize().unwrap())
        );
    }
}
