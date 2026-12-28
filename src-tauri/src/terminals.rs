//! Opening a review's Claude Code session in a tab of Koda's floating terminal
//! (see `launch`), and what every plan's Claude is launched with (see pty.rs).
//!
//! The session is resumed with `claude --resume <id>` in the PR's worktree,
//! loading only the user's own and local settings: the worktree is the PR's
//! code, and its project settings could add hooks that run on this machine.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime};

use tauri::{State, Webview};

use crate::ensure_app;
use crate::env::{ShellEnv, expand_tilde, which};
use crate::pty::FirstRuns;
use crate::store::data_dir;

/// Quote for a POSIX shell: wrap in single quotes, escaping any inside.
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

pub(crate) fn valid_session(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

/// What the launched script runs in the worktree.
enum Run<'a> {
    /// Resume a review's session (read-only reviewer settings, as it ran),
    /// and for a PR's review (`owner/repo#123`), tell it about `koda review`.
    Resume(&'a str, Option<&'a str>),
    /// Start a new session whose first message is this file's text.
    Prompt(&'a Path),
}

/// Whether `claude` knows `--system-prompt-snapshot`, asked once per run
/// (`claude --help`, with the login shell's environment). Since Claude Code
/// snapshots a conversation's system prompt and reuses it on every resume, a
/// story's Claude is launched with it off, so the user's instructions as they
/// are now reach a resumed conversation too, and cleared ones leave it. An
/// older `claude` would refuse the flag: it then gets none.
pub(crate) fn fresh_system_prompt(
    claude: &Path,
    vars: &std::collections::HashMap<String, String>,
) -> bool {
    static KNOWS: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *KNOWS.get_or_init(|| {
        Command::new(claude)
            .arg("--help")
            .env_clear()
            .envs(vars)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .map(|o| knows_snapshot_flag(&String::from_utf8_lossy(&o.stdout)))
            .unwrap_or(false)
    })
}

/// Whether `claude --help` lists `--system-prompt-snapshot`.
fn knows_snapshot_flag(help: &str) -> bool {
    help.contains("--system-prompt-snapshot")
}

/// The arguments that turn the system prompt snapshot off, when `claude` knows them.
pub(crate) fn snapshot_args(fresh: bool) -> &'static [&'static str] {
    if fresh {
        &["--system-prompt-snapshot", "off"]
    } else {
        &[]
    }
}

/// The login shell a launch script ends in, as POSIX sh: the user's
/// own (`$SHELL`, whatever its syntax, is only ever exec'd), else zsh as in
/// the app's terminal.
const STAY_AS_SHELL: &str = "exec \"${SHELL:-/bin/zsh}\" -l\n";

/// The repo a worktree is a checkout of, from its `origin`, as owner/repo.
fn origin_repo(worktree: &Path) -> Option<String> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(worktree)
        .args(["remote", "get-url", "origin"])
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| koda_plans::knowledge::repo_from_remote(&String::from_utf8_lossy(&out.stdout)))
        .flatten()
}

/// For a review's Claude in a PR's worktree: `--add-dir` for each folder of
/// what Koda knows about its repo (by its origin, so every worktree of a repo
/// gets the same), with Claude Code told to load their CLAUDE.md.
fn knowledge_args(worktree: &Path, exports: &mut String) -> String {
    let Some(repo) = origin_repo(worktree) else {
        return String::new();
    };
    let folders = koda_plans::knowledge::folders(&data_dir(), &repo).unwrap_or_default();
    if folders.is_empty() {
        return String::new();
    }
    // KODA_KNOWLEDGE: it has the knowledge, so `koda prime --outside` keeps quiet.
    exports.push_str("export CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1 KODA_KNOWLEDGE=1\n");
    folders
        .iter()
        .map(|d| format!(" --add-dir {}", sh_quote(&d.to_string_lossy())))
        .collect()
}

/// Whether `pr` names a PR as `owner/repo#123`.
fn valid_pr(pr: &str) -> bool {
    let ok = |s: &str| {
        !s.is_empty()
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    };
    match pr.split_once('#') {
        Some((repo, n)) => {
            repo.split_once('/').is_some_and(|(o, r)| ok(o) && ok(r))
                && !n.is_empty()
                && n.chars().all(|c| c.is_ascii_digit())
        }
        None => false,
    }
}

/// For a PR review's Claude: `koda` on its PATH (on this app's data), a
/// SessionStart hook that tells it how to change the findings Koda shows
/// (`koda review brief`, on every start and resume, so it works however the
/// conversation began), and `koda review` allowed without asking: the user
/// agrees each change in the conversation.
fn review_args(pr: &str, path: &mut String, exports: &mut String) -> Result<String, String> {
    if !valid_pr(pr) {
        return Err(format!("not a PR: {pr}"));
    }
    let bin = koda_bin_dir()?;
    *path = format!("{}:{path}", bin.to_string_lossy());
    exports.push_str(&format!(
        "export KODA_DATA_DIR={}\n",
        sh_quote(&data_dir().to_string_lossy())
    ));
    let koda = bin.join("koda");
    let settings = serde_json::json!({
        "hooks": {
            "SessionStart": [{ "hooks": [{
                "type": "command",
                "command": format!("{} review brief {} --hook", sh_quote(&koda.to_string_lossy()), sh_quote(pr)),
                "timeout": 15,
            }] }],
        }
    });
    Ok(format!(
        " --settings {} --allowedTools {}",
        sh_quote(&settings.to_string()),
        sh_quote("Bash(koda review:*)")
    ))
}

/// The launch script for `run` in `worktree`, with `claude` and `path` from
/// the login shell, and the file name it's saved as (without extension).
fn script_text(
    claude: &Path,
    path: &str,
    worktree: &Path,
    run: Run,
) -> Result<(String, String), String> {
    let claude = sh_quote(&claude.to_string_lossy());
    let mut path = path.to_string();
    let mut exports = String::new();
    let (what, exec, name) = match run {
        Run::Resume(session, review) => {
            let knowledge = knowledge_args(worktree, &mut exports);
            let findings = match review {
                Some(pr) => review_args(pr, &mut path, &mut exports)?,
                None => String::new(),
            };
            (
                "resumes a review's Claude Code session",
                format!(
                    "{claude} --resume {} --setting-sources user,local{knowledge}{findings}",
                    sh_quote(session),
                ),
                format!("koda-claude-{session}"),
            )
        }
        Run::Prompt(file) => (
            "starts Claude Code with a prepared prompt",
            format!(
                "{claude} \"$(cat {})\"{}",
                sh_quote(&file.to_string_lossy()),
                knowledge_args(worktree, &mut exports)
            ),
            format!(
                "koda-claude-start-{}",
                SystemTime::now()
                    .duration_since(SystemTime::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis()
            ),
        ),
    };
    // Ctrl-C is Claude's: the script outlives it to start the shell. A
    // handler (not an ignored signal) isn't inherited by Claude.
    let script = format!(
        "#!/bin/sh\n\
         # Opened by Koda: {what}, then stays as a login shell.\n\
         export PATH={path}\n\
         {exports}\
         cd {dir} || exit 1\n\
         clear\n\
         trap : INT\n\
         {exec}\n\
         {STAY_AS_SHELL}",
        path = sh_quote(&path),
        dir = sh_quote(&worktree.to_string_lossy()),
    );
    Ok((script, name))
}

/// Write the launch script for `run` (see `script_text`) to the app's data
/// folder. Old scripts are cleaned up.
fn write_script(env: &ShellEnv, worktree: &Path, run: Run) -> Result<PathBuf, String> {
    let vars = env.get();
    let claude = which("claude", &vars).ok_or("claude was not found on the login shell's PATH")?;
    let path = vars.get("PATH").cloned().unwrap_or_default();
    let (script, name) = script_text(&claude, &path, worktree, run)?;
    let dir = data_dir().join("launch");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    if let Ok(entries) = std::fs::read_dir(&dir) {
        let day = Duration::from_secs(24 * 3600);
        for e in entries.flatten() {
            let old = e
                .metadata()
                .and_then(|m| m.modified())
                .map(|t| SystemTime::now().duration_since(t).unwrap_or_default() > day)
                .unwrap_or(false);
            if old {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    let file = dir.join(format!("{name}.command"));
    std::fs::write(&file, script).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
    }
    Ok(file)
}

/// Resume a review's Claude Code session in `worktree`, in the floating
/// terminal's new tab `tab` (see `launch`).
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri's states and the frontend's arguments
pub fn terminal_open_claude(
    webview: Webview,
    env: State<'_, ShellEnv>,
    runs: State<'_, FirstRuns>,
    worktree: String,
    session: String,
    tab: String,
    pr: Option<String>,
) -> Result<(), String> {
    ensure_app(&webview)?;
    if !valid_session(&session) {
        return Err(format!("not a session id: {session}"));
    }
    launch(
        &env,
        &runs,
        &tab,
        &worktree,
        Run::Resume(&session, pr.as_deref()),
    )
}

/// Start Claude Code in `worktree` with the text of `prompt` (a file in the
/// app's data folder, under `address/`) as its first message, in `tab`
/// (as for `terminal_open_claude`).
#[tauri::command]
pub fn terminal_start_claude(
    webview: Webview,
    env: State<'_, ShellEnv>,
    runs: State<'_, FirstRuns>,
    worktree: String,
    prompt: String,
    tab: String,
) -> Result<(), String> {
    ensure_app(&webview)?;
    if !prompt.starts_with("address/") {
        return Err(format!("not a prompt file: {prompt}"));
    }
    let file = crate::store::resolve(&prompt)?;
    if !file.is_file() {
        return Err(format!("the prompt {} doesn't exist", file.display()));
    }
    launch(&env, &runs, &tab, &worktree, Run::Prompt(&file))
}

/// The files a story's Claude writes (see CLAUDE.md in a story's folder).
pub(crate) const STORY_FILES: &[&str] = &["story.json", "plan.md", "graph.json", "memory.md"];

/// Where a story's Claude runs, and what else it may read: the story's own
/// folder, or `cwd` (a task Claude's own folder, made here on its first start,
/// or from before, a task's workspace; either then reads the story folder too),
/// and the knowledge folder of each repo `session` works on, whose CLAUDE.md
/// it loads (koda_plans::knowledge).
pub(crate) fn story_dirs(
    story: &str,
    session: &str,
    cwd: Option<&str>,
    add_dirs: &[String],
) -> Result<(PathBuf, Vec<PathBuf>), String> {
    let story_dir = data_dir().join("stories").join(story);
    let dir = match cwd.filter(|c| !c.is_empty()) {
        Some(c) => {
            let d = expand_tilde(c);
            // A task Claude's own folder (`<data>/tasks/<story>/<subtask>`) is made when it first starts.
            let own = data_dir().join("tasks").join(story);
            if !d.is_dir() && d.parent() == Some(own.as_path()) && d.file_name().is_some() {
                std::fs::create_dir_all(&d)
                    .map_err(|e| format!("couldn't make {}: {e}", d.display()))?;
            }
            if !d.is_dir() {
                return Err(format!("the folder {} doesn't exist", d.display()));
            }
            d
        }
        None => story_dir.clone(),
    };
    let mut dirs: Vec<PathBuf> = add_dirs
        .iter()
        .map(|d| expand_tilde(d))
        .filter(|d| d.is_dir())
        .collect();
    if dir != story_dir {
        dirs.push(story_dir.clone());
    }
    let plan = koda_plans::plan::Plan {
        id: story.to_string(),
        dir: story_dir,
    };
    for repo in koda_plans::knowledge::repos_for(&plan, session) {
        // A folder it can't make is left out, rather than failing the launch.
        for d in koda_plans::knowledge::folders(&data_dir(), &repo).unwrap_or_default() {
            if !dirs.contains(&d) {
                dirs.push(d);
            }
        }
    }
    Ok((dir, dirs))
}

/// What a story's Claude may do without asking: edit the story's own files,
/// wherever it runs (`//` starts an absolute path in a permission rule), and
/// run `koda`.
pub(crate) fn story_allowed_tools(story: &str) -> Vec<String> {
    let dir = data_dir().join("stories").join(story);
    STORY_FILES
        .iter()
        .map(|f| format!("Edit(/{})", dir.join(f).to_string_lossy()))
        .chain(["Bash(koda:*)".to_string()])
        .collect()
}

/// A folder holding `koda` for the Claudes this app starts: a link to this
/// app's own binary, which runs the CLI when started as `koda`. So they get
/// the CLI of the app that started them (a dev build's too), whether or not
/// it's installed from Settings.
pub(crate) fn koda_bin_dir() -> Result<PathBuf, String> {
    let dir = data_dir().join("bin");
    let link = dir.join("koda");
    let exe = std::env::current_exe().map_err(|e| format!("can't find Koda's own binary: {e}"))?;
    // A test binary isn't Koda: don't leave a link to it.
    if cfg!(test) {
        return Ok(dir);
    }
    if std::fs::read_link(&link).ok().as_deref() != Some(exe.as_path()) {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink(&exe, &link).map_err(|e| format!("couldn't link koda: {e}"))?;
    }
    Ok(dir)
}

/// A story's Claude's environment, on top of the login shell's: its plan and
/// this app's data folder, for `koda`, and `koda` first on the PATH.
pub(crate) fn story_env(story: &str, path: &str) -> Result<Vec<(String, String)>, String> {
    let bin = koda_bin_dir()?;
    Ok(vec![
        ("KODA_PLAN".into(), story.into()),
        (
            "KODA_DATA_DIR".into(),
            data_dir().to_string_lossy().into_owned(),
        ),
        ("PATH".into(), format!("{}:{path}", bin.to_string_lossy())),
        // Load the CLAUDE.md of added folders: the repos' knowledge (story_dirs).
        (
            "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD".into(),
            "1".into(),
        ),
    ])
}

/// Where a story's Claude session reports what it's doing: `<state> <unix time>`,
/// for error, the StopFailure hook's input after it, and for ended, when it last replied
/// (or stopped on an error: `error` and that input follow).
pub(crate) fn status_file(story: &str, session: &str) -> PathBuf {
    data_dir()
        .join("stories")
        .join(story)
        .join("status")
        .join(session)
}

/// Settings for a story's Claude with hooks that keep its status file
/// current: ready when it starts, working on a message or after a tool,
/// waiting at a permission prompt or when it asks you something (its
/// question and plan-approval tools, answered once the tool returns), done when it finishes its
/// turn, error when an API error ends it, ready again when you interrupt it,
/// ended when it exits. Given on the command line, so they work in a folder
/// Claude Code hasn't trusted yet.
pub(crate) fn status_settings(file: &Path) -> String {
    let target = sh_quote(&file.to_string_lossy());
    let hook = |state: &str| {
        serde_json::json!({
            "type": "command",
            "command": format!("printf '{state} %s\\n' \"$(date +%s)\" > {target}"),
        })
    };
    let on = |state: &str| serde_json::json!([{ "hooks": [hook(state)] }]);
    // Ending keeps when it last replied (`ended <time> <replied>`), or its error
    // (`ended <time> <stopped> error <input>`), so a reply
    // I haven't read still shows after the conversation has gone.
    let ended = serde_json::json!({
        "type": "command",
        "command": format!(
            "r=; {{ read -r s t r < {target}; }} 2>/dev/null; case \"$s\" in done) r=$t;; error) r=\"$t error $r\";; esac; printf 'ended %s %s\\n' \"$(date +%s)\" \"$r\" > {target}"
        ),
    });
    // An API error ended the turn. The hook's input says which (`last_assistant_message`):
    // kept whole, on the state's line, since the shell can't be counted on to read JSON.
    let error = serde_json::json!({
        "type": "command",
        "command": format!(
            "i=$(tr '\\n' ' '); printf 'error %s %s\\n' \"$(date +%s)\" \"$i\" > {target}"
        ),
    });
    // Its inbox's address, for `koda send` (koda_plans::messages): Claude Code's
    // per-session socket and token, kept while it runs, readable only by you.
    let inbox = sh_quote(&format!("{}.inbox", file.to_string_lossy()));
    let address = serde_json::json!({
        "type": "command",
        "command": format!(
            "[ -n \"$CLAUDE_CODE_MESSAGING_SOCKET\" ] && (umask 077; printf '%s\\n%s\\n' \"$CLAUDE_CODE_MESSAGING_SOCKET\" \"$CLAUDE_CODE_MESSAGING_TOKEN\" > {inbox}); true"
        ),
    });
    let gone = serde_json::json!({ "type": "command", "command": format!("rm -f {inbox}") });
    // The briefing (`koda prime`): on start, resume and after a compaction.
    let koda = koda_bin_dir()
        .map(|d| d.join("koda"))
        .unwrap_or_else(|_| PathBuf::from("koda"));
    let prime = serde_json::json!({
        "type": "command",
        "command": format!("{} prime --hook", sh_quote(&koda.to_string_lossy())),
        "timeout": 15,
    });
    // The plan at a glance for the planner, a task Claude's spec, folder and
    // checkouts (`koda prime --overview`): a hook of its own, since Claude
    // Code's cap on hook context is per hook.
    let overview = serde_json::json!({
        "type": "command",
        "command": format!("{} prime --hook --overview", sh_quote(&koda.to_string_lossy())),
        "timeout": 15,
    });
    // What others changed since its last turn, one line (`koda prime --turn`):
    // the planner hears about the plan, a task Claude about its subtask.
    let turn = serde_json::json!({
        "type": "command",
        "command": format!("{} prime --turn", sh_quote(&koda.to_string_lossy())),
        "timeout": 5,
    });
    // After 80k tokens without a memory write, a line on saving (`koda prime --tool`).
    let nudge = serde_json::json!({
        "type": "command",
        "command": format!("{} prime --tool", sh_quote(&koda.to_string_lossy())),
        "timeout": 5,
    });
    // What the summary of a compaction keeps (`koda prime --compact`).
    let compact = serde_json::json!({
        "type": "command",
        "command": format!("{} prime --compact", sh_quote(&koda.to_string_lossy())),
        "timeout": 5,
    });
    let mut settings = serde_json::json!({
        // Messages from the plan's other Claudes arrive without asking you first.
        "crossSessionInbound": "accept",
        "hooks": {
            "SessionStart": [{ "hooks": [hook("ready"), address, prime, overview] }],
            "UserPromptSubmit": [{ "hooks": [hook("working"), turn] }],
            "PreToolUse": [{ "matcher": "AskUserQuestion|ExitPlanMode", "hooks": [hook("waiting")] }],
            "PostToolUse": [{ "hooks": [hook("working"), nudge] }],
            "PreCompact": [{ "hooks": [compact] }],
            "Notification": [{ "matcher": "permission_prompt|elicitation_dialog", "hooks": [hook("waiting")] }],
            "Stop": on("done"),
            // Stop doesn't fire for a turn the user interrupts, or one that ends on an API error
            // (once Claude Code has given up retrying). You were there for the first: it's just idle.
            "Interrupt": on("ready"),
            "StopFailure": [{ "hooks": [error] }],
            "SessionEnd": [{ "hooks": [ended, gone] }],
        }
    });
    // Claude Code's own memory goes to the plan's folder, shared by its Claudes.
    if let Some(story) = file.parent().and_then(Path::parent) {
        settings["autoMemoryDirectory"] = auto_memory_dir(story).to_string_lossy().into();
    }
    settings.to_string()
}

/// Where Claude Code keeps its own memory (what it learns about you and how you
/// like to work) for a plan's Claudes: in the plan's folder, so every Claude of
/// the plan shares it and Koda can show it.
pub(crate) fn auto_memory_dir(story: &Path) -> PathBuf {
    story.join("auto-memory")
}

/// The first time, copy what the plan's Claude saved in Claude Code's default
/// memory folder for the plan's folder (`~/.claude/projects/<folder>/memory`),
/// so it carries on where it was. The old folder stays as it was.
fn adopt_auto_memory(story: &Path, claude_config: &Path) -> std::io::Result<()> {
    let dir = auto_memory_dir(story);
    if dir.exists() {
        return Ok(());
    }
    std::fs::create_dir_all(&dir)?;
    let old = claude_config
        .join("projects")
        .join(claude_project_name(story))
        .join("memory");
    let Ok(entries) = std::fs::read_dir(old) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        if entry.file_type().is_ok_and(|t| t.is_file()) {
            std::fs::copy(entry.path(), dir.join(entry.file_name()))?;
        }
    }
    Ok(())
}

/// Claude Code's name for a folder's project: every character but letters and
/// digits becomes `-`.
pub(crate) fn claude_project_name(dir: &Path) -> String {
    dir.to_string_lossy()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

/// The settings for a story's Claude: its status hooks (status_settings),
/// and which of its folders' instructions it doesn't load.
pub(crate) fn story_settings(story: &str, session: &str, add_dirs: &[PathBuf]) -> String {
    with_quiet(
        status_settings(&status_file(story, session)),
        &quiet_dirs(story, session, add_dirs),
    )
}

/// The folders a story's Claude reads without loading their CLAUDE.md and
/// rules: all but the repos' knowledge folders. Claude Code loads every added
/// folder's instructions (CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD, for the
/// knowledge), but a repo checkout's coding rules would only crowd a plan's
/// Claude, and the plan folder's CLAUDE.md speaks to the plan's Claude, not a
/// task Claude.
fn quiet_dirs(story: &str, session: &str, add_dirs: &[PathBuf]) -> Vec<PathBuf> {
    let plan = koda_plans::plan::Plan {
        id: story.to_string(),
        dir: data_dir().join("stories").join(story),
    };
    let knowledge: Vec<PathBuf> = koda_plans::knowledge::repos_for(&plan, session)
        .iter()
        .flat_map(|r| koda_plans::knowledge::folders(&data_dir(), r).unwrap_or_default())
        .collect();
    add_dirs
        .iter()
        .filter(|d| !knowledge.contains(d))
        .cloned()
        .collect()
}

/// `settings` with `claudeMdExcludes` for the instructions at the top of each
/// quiet folder (its CLAUDE.md files and rules). Files further down still load
/// when Claude reads there, as in any folder.
fn with_quiet(settings: String, quiet: &[PathBuf]) -> String {
    if quiet.is_empty() {
        return settings;
    }
    let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&settings) else {
        return settings;
    };
    // Matched as globs (picomatch) against absolute paths.
    let glob = |p: &Path| {
        p.to_string_lossy()
            .chars()
            .flat_map(|c| match c {
                '*' | '?' | '[' | ']' | '{' | '}' | '(' | ')' | '!' | '+' | '@' | '\\' => {
                    vec!['\\', c]
                }
                c => vec![c],
            })
            .collect::<String>()
    };
    let mut excludes: Vec<String> = Vec::new();
    for d in quiet {
        let mut forms = vec![d.clone()];
        if let Ok(real) = d.canonicalize()
            && &real != d
        {
            forms.push(real);
        }
        for f in forms {
            let g = glob(&f);
            for file in [
                "CLAUDE.md",
                "CLAUDE.local.md",
                ".claude/CLAUDE.md",
                ".claude/rules/**",
            ] {
                excludes.push(format!("{g}/{file}"));
            }
        }
    }
    v["claudeMdExcludes"] = excludes.into();
    v.to_string()
}

/// The status settings for a session, with its status folder made.
pub(crate) fn prepare_status(story: &str, session: &str) -> Result<String, String> {
    let file = status_file(story, session);
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        if let Some(story) = dir.parent() {
            let config = std::env::var_os("CLAUDE_CONFIG_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| crate::env::home().join(".claude"));
            adopt_auto_memory(story, &config)
                .map_err(|e| format!("the plan's auto memory: {e}"))?;
        }
    }
    Ok(status_settings(&file))
}

/// A story's folder name: what `newStoryId` makes, nothing that could leave `stories/`.
pub(crate) fn valid_story(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 32
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

/// Have the floating terminal's new tab `tab` run a script for `run` in
/// `worktree` on its first start (the page opens the tab once this has
/// returned). The tab stays open as a login shell after Claude exits.
fn launch(
    env: &ShellEnv,
    runs: &FirstRuns,
    tab: &str,
    worktree: &str,
    run: Run,
) -> Result<(), String> {
    let dir = expand_tilde(worktree);
    if !dir.is_dir() {
        return Err(format!("the worktree {} doesn't exist", dir.display()));
    }
    runs.queue(tab, write_script(env, &dir, run)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_for_the_shell() {
        assert_eq!(sh_quote("/a b/c"), "'/a b/c'");
        assert_eq!(sh_quote("it's"), r"'it'\''s'");
    }

    #[test]
    fn writes_a_valid_script() {
        let vars: std::collections::HashMap<String, String> = std::env::vars().collect();
        if which("claude", &vars).is_none() {
            return; // claude isn't installed where the tests run
        }
        let env = ShellEnv(std::sync::RwLock::new(vars));
        let dir = std::env::temp_dir().join("ra term test/it's here");
        std::fs::create_dir_all(&dir).unwrap();
        let script = write_script(&env, &dir, Run::Resume("0000aaaa-test", None)).unwrap();
        let text = std::fs::read_to_string(&script).unwrap();
        assert!(text.contains("--resume '0000aaaa-test' --setting-sources user,local"));
        let check = Command::new("/bin/sh")
            .arg("-n")
            .arg(&script)
            .status()
            .unwrap();
        assert!(check.success(), "script isn't valid sh:\n{text}");
        std::fs::remove_file(script).unwrap();

        let prompt = dir.join("prompt's.md");
        std::fs::write(&prompt, "hi").unwrap();
        let script = write_script(&env, &dir, Run::Prompt(&prompt)).unwrap();
        let text = std::fs::read_to_string(&script).unwrap();
        assert!(text.contains(r#""$(cat '"#), "{text}");
        let check = Command::new("/bin/sh")
            .arg("-n")
            .arg(&script)
            .status()
            .unwrap();
        assert!(check.success(), "script isn't valid sh:\n{text}");
        std::fs::remove_file(script).unwrap();
    }

    #[test]
    fn a_tab_runs_claude_then_stays_as_a_shell() {
        let claude = Path::new("/opt/bin/claude");
        let dir = Path::new("/w/web apps");
        let text = |run| script_text(claude, "/a:/b", dir, run).unwrap();
        let (tab, name) = text(Run::Resume("0000aaaa-test", None));
        let cmd = "'/opt/bin/claude' --resume '0000aaaa-test' --setting-sources user,local";
        assert!(
            tab.ends_with(&format!(
                "clear\ntrap : INT\n{cmd}\nexec \"${{SHELL:-/bin/zsh}}\" -l\n"
            )),
            "{tab}"
        );
        assert!(tab.contains("export PATH='/a:/b'\ncd '/w/web apps' || exit 1\n"));
        assert_eq!(name, "koda-claude-0000aaaa-test");

        let (tab, _) = text(Run::Prompt(Path::new("/d/p.md")));
        let cmd = r#"'/opt/bin/claude' "$(cat '/d/p.md')""#;
        assert!(tab.contains(&format!("\n{cmd}\nexec ")), "{tab}");
    }

    #[test]
    fn a_pr_review_hears_about_koda_review() {
        let claude = Path::new("/opt/bin/claude");
        let (text, _) = script_text(
            claude,
            "/a:/b",
            Path::new("/w/web"),
            Run::Resume("0000aaaa-test", Some("acme/web.js#12")),
        )
        .unwrap();
        let bin = koda_bin_dir().unwrap();
        assert!(
            text.contains(&format!("export PATH='{}:/a:/b'\n", bin.display())),
            "{text}"
        );
        assert!(text.contains("export KODA_DATA_DIR="), "{text}");
        assert!(
            text.contains("--resume '0000aaaa-test' --setting-sources user,local --settings '{"),
            "{text}"
        );
        assert!(
            text.contains(r#"review brief '\''acme/web.js#12'\'' --hook"#),
            "{text}"
        );
        assert!(
            text.contains(" --allowedTools 'Bash(koda review:*)'\nexec "),
            "{text}"
        );
        let bad = script_text(
            claude,
            "/a",
            Path::new("/w"),
            Run::Resume("0000aaaa-test", Some("x'; rm -rf ~")),
        );
        assert!(bad.is_err());
        assert!(valid_pr("o/r#1") && !valid_pr("o/r#") && !valid_pr("r#1") && !valid_pr("o/r/x#1"));
    }

    #[cfg(unix)]
    #[test]
    fn a_koda_tab_script_starts_the_shell_when_claude_exits() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("ra koda tab {}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // A stand-in for claude that says what it was given, and fails as Claude might.
        let claude = dir.join("claude");
        std::fs::write(&claude, "#!/bin/sh\necho \"claude $*\"\nexit 3\n").unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let (script, _) = script_text(
            &claude,
            "/usr/bin:/bin",
            &dir,
            Run::Resume("0000aaaa-x", None),
        )
        .unwrap();
        let file = dir.join("run.command");
        std::fs::write(&file, script).unwrap();
        // The "login shell" says how it was started and where.
        let out = Command::new("/bin/sh")
            .arg(&file)
            .env_clear()
            .env("SHELL", "/bin/echo")
            .output()
            .unwrap();
        // Without TERM, `clear` only complains on stderr.
        let out = String::from_utf8_lossy(&out.stdout);
        assert_eq!(
            out.lines().collect::<Vec<_>>(),
            [
                "claude --resume 0000aaaa-x --setting-sources user,local",
                "-l"
            ],
            "{out:?}"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_storys_claude_gets_its_plan_and_koda() {
        let env: std::collections::HashMap<_, _> = story_env("teststory", "/usr/bin")
            .unwrap()
            .into_iter()
            .collect();
        assert_eq!(env["KODA_PLAN"], "teststory");
        // Koda's folder goes first on the PATH.
        assert_eq!(
            env["PATH"],
            format!("{}:/usr/bin", koda_bin_dir().unwrap().display())
        );
        let tools = story_allowed_tools("teststory");
        assert!(tools[0].starts_with("Edit(//"), "{tools:?}");
        assert!(tools.contains(&"Bash(koda:*)".to_string()), "{tools:?}");
    }

    #[test]
    fn knows_the_snapshot_flag_from_claudes_help() {
        assert!(knows_snapshot_flag(
            "  --system-prompt-snapshot <on|off>     Record the system prompt once"
        ));
        assert!(!knows_snapshot_flag(
            "  --system-prompt <prompt>  System prompt"
        ));
        assert_eq!(snapshot_args(true), ["--system-prompt-snapshot", "off"]);
        assert!(snapshot_args(false).is_empty());
    }

    #[test]
    fn a_plans_claudes_keep_their_auto_memory_in_the_plan() {
        let root = std::env::temp_dir().join(format!("ra auto memory {}", std::process::id()));
        let story = root.join("stories").join("abc123");
        let config = root.join("claude");
        let old = config
            .join("projects")
            .join(claude_project_name(&story))
            .join("memory");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("MEMORY.md"), "- [A](a.md)\n").unwrap();
        std::fs::write(old.join("a.md"), "a fact\n").unwrap();

        let settings: serde_json::Value =
            serde_json::from_str(&status_settings(&story.join("status").join("s1"))).unwrap();
        let dir = story.join("auto-memory");
        assert_eq!(
            settings["autoMemoryDirectory"],
            dir.to_string_lossy().as_ref()
        );

        // The first time, what it saved in Claude Code's folder for the plan comes along.
        adopt_auto_memory(&story, &config).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("a.md")).unwrap(),
            "a fact\n"
        );
        assert!(old.join("a.md").exists());
        // After that, the plan's own copy is kept.
        std::fs::write(dir.join("a.md"), "changed\n").unwrap();
        adopt_auto_memory(&story, &config).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("a.md")).unwrap(),
            "changed\n"
        );

        assert_eq!(
            claude_project_name(Path::new("/Users/me/.review-assistant-app/stories/a5")),
            "-Users-me--review-assistant-app-stories-a5"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_checkouts_instructions_stay_quiet() {
        let settings = r#"{"crossSessionInbound":"accept"}"#.to_string();
        assert_eq!(with_quiet(settings.clone(), &[]), settings);
        let v: serde_json::Value = serde_json::from_str(&with_quiet(
            settings,
            &[PathBuf::from("/nowhere/code/my [repo]")],
        ))
        .unwrap();
        assert_eq!(v["crossSessionInbound"], "accept");
        assert_eq!(
            v["claudeMdExcludes"],
            serde_json::json!([
                "/nowhere/code/my \\[repo\\]/CLAUDE.md",
                "/nowhere/code/my \\[repo\\]/CLAUDE.local.md",
                "/nowhere/code/my \\[repo\\]/.claude/CLAUDE.md",
                "/nowhere/code/my \\[repo\\]/.claude/rules/**",
            ])
        );
    }

    #[test]
    fn a_turn_that_ends_without_a_reply_stops_working() {
        let dir = std::env::temp_dir().join("ra turn end test");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("s1");
        let settings: serde_json::Value = serde_json::from_str(&status_settings(&file)).unwrap();
        let after = |event: &str| {
            let hook = &settings["hooks"][event][0]["hooks"][0]["command"];
            let ran = Command::new("/bin/sh")
                .arg("-c")
                .arg(hook.as_str().unwrap())
                .status()
                .unwrap();
            assert!(ran.success());
            let text = std::fs::read_to_string(&file).unwrap();
            text.split_whitespace().next().unwrap().to_string()
        };
        assert_eq!(after("UserPromptSubmit"), "working");
        assert_eq!(after("Interrupt"), "ready");
        assert_eq!(after("UserPromptSubmit"), "working");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_api_error_is_kept_with_its_text() {
        use std::io::Write;
        let dir = std::env::temp_dir().join("ra api error test/it's");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("s1");
        let settings: serde_json::Value = serde_json::from_str(&status_settings(&file)).unwrap();
        let run = |event: &str, input: &str| {
            let hook = &settings["hooks"][event][0]["hooks"][0]["command"];
            let mut sh = Command::new("/bin/sh")
                .arg("-c")
                .arg(hook.as_str().unwrap())
                .stdin(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            // A hook that doesn't read its input may have closed it already.
            let _ = sh.stdin.take().unwrap().write_all(input.as_bytes());
            assert!(sh.wait().unwrap().success());
            std::fs::read_to_string(&file).unwrap()
        };
        // Quotes, escapes and what a shell would expand arrive as they were.
        let input = r#"{"error":"server_error","last_assistant_message":"API Error: \"$HOME\" `x` 100%\n\\ it's"}"#;
        let text = run("StopFailure", &format!("{input}\n"));
        let (state, rest) = text.trim_end().split_once(' ').unwrap();
        let (at, kept) = rest.split_once(' ').unwrap();
        assert_eq!((state, kept.trim_end()), ("error", input));
        // Still there once the conversation has ended.
        let text = run("SessionEnd", "{}");
        assert!(text.starts_with("ended "), "{text}");
        assert!(
            text.trim_end().ends_with(&format!(" {at} error {input}")),
            "{text}"
        );
        std::fs::remove_dir_all(dir.parent().unwrap()).unwrap();
    }

    #[test]
    fn hooks_keep_the_inbox_address_while_it_runs() {
        let dir = std::env::temp_dir().join("ra inbox test/it's");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("s1");
        let inbox = dir.join("s1.inbox");
        let settings: serde_json::Value = serde_json::from_str(&status_settings(&file)).unwrap();
        assert_eq!(settings["crossSessionInbound"], "accept");
        let run = |cmd: &serde_json::Value, socket: &str| {
            Command::new("/bin/sh")
                .arg("-c")
                .arg(cmd.as_str().unwrap())
                .env("CLAUDE_CODE_MESSAGING_SOCKET", socket)
                .env("CLAUDE_CODE_MESSAGING_TOKEN", "tok")
                .status()
                .unwrap()
                .success()
        };
        let start = &settings["hooks"]["SessionStart"][0]["hooks"];
        assert!(
            start[2]["command"]
                .as_str()
                .unwrap()
                .ends_with(" prime --hook")
        );
        assert!(
            start[3]["command"]
                .as_str()
                .unwrap()
                .ends_with(" prime --hook --overview")
        );
        assert!(run(&start[0]["command"], "/tmp/x.sock"));
        assert!(run(&start[1]["command"], "/tmp/x.sock"));
        assert_eq!(
            std::fs::read_to_string(&inbox).unwrap(),
            "/tmp/x.sock\ntok\n"
        );
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&inbox).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(run(
            &settings["hooks"]["SessionEnd"][0]["hooks"][1]["command"],
            ""
        ));
        assert!(!inbox.exists());
        // Without messaging (an older Claude Code), nothing is kept, and the hook still succeeds.
        assert!(run(&start[1]["command"], ""));
        assert!(!inbox.exists());
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
    }

    #[test]
    fn each_turn_hears_what_others_changed() {
        let settings: serde_json::Value =
            serde_json::from_str(&status_settings(Path::new("/nowhere/status/s1"))).unwrap();
        let turn = &settings["hooks"]["UserPromptSubmit"][0]["hooks"];
        assert!(
            turn[0]["command"]
                .as_str()
                .unwrap()
                .starts_with("printf 'working ")
        );
        assert!(
            turn[1]["command"]
                .as_str()
                .unwrap()
                .ends_with("koda' prime --turn")
        );
        assert_eq!(turn[1]["timeout"], 5);
        let tool = &settings["hooks"]["PostToolUse"][0]["hooks"];
        assert!(
            tool[0]["command"]
                .as_str()
                .unwrap()
                .starts_with("printf 'working ")
        );
        assert!(
            tool[1]["command"]
                .as_str()
                .unwrap()
                .ends_with("koda' prime --tool")
        );
        assert!(
            settings["hooks"]["PreCompact"][0]["hooks"][0]["command"]
                .as_str()
                .unwrap()
                .ends_with("koda' prime --compact")
        );
    }

    #[test]
    fn status_hooks_write_the_state() {
        let dir = std::env::temp_dir().join("ra status test/it's");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("s1");
        let settings: serde_json::Value = serde_json::from_str(&status_settings(&file)).unwrap();
        let cmd = settings["hooks"]["Stop"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap();
        let ok = Command::new("/bin/sh").arg("-c").arg(cmd).status().unwrap();
        assert!(ok.success());
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(
            text.starts_with("done ") && text.ends_with('\n'),
            "{text:?}"
        );
        // Ending after a reply keeps the reply's time; ending again keeps it too.
        let end = settings["hooks"]["SessionEnd"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap();
        let replied = text.split_whitespace().nth(1).unwrap().to_string();
        for _ in 0..2 {
            assert!(
                Command::new("/bin/sh")
                    .arg("-c")
                    .arg(end)
                    .status()
                    .unwrap()
                    .success()
            );
            let ended = std::fs::read_to_string(&file).unwrap();
            let parts: Vec<_> = ended.split_whitespace().collect();
            assert_eq!(
                (parts[0], parts.get(2)),
                ("ended", Some(&replied.as_str())),
                "{ended:?}"
            );
        }
        // Ending without a reply since starting has none.
        std::fs::write(&file, "ready 5\n").unwrap();
        assert!(
            Command::new("/bin/sh")
                .arg("-c")
                .arg(end)
                .status()
                .unwrap()
                .success()
        );
        assert_eq!(
            std::fs::read_to_string(&file)
                .unwrap()
                .split_whitespace()
                .count(),
            2
        );
        assert_eq!(
            settings["hooks"]["PreToolUse"][0]["matcher"],
            "AskUserQuestion|ExitPlanMode"
        );
        let ask = settings["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap();
        assert!(
            Command::new("/bin/sh")
                .arg("-c")
                .arg(ask)
                .status()
                .unwrap()
                .success()
        );
        assert!(
            std::fs::read_to_string(&file)
                .unwrap()
                .starts_with("waiting ")
        );
        assert_eq!(
            settings["hooks"]["Notification"][0]["matcher"],
            "permission_prompt|elicitation_dialog"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn story_edits_are_absolute_rules() {
        let rules = story_allowed_tools("abc");
        let (edits, other): (Vec<_>, Vec<_>) = rules.iter().partition(|r| r.starts_with("Edit("));
        assert!(
            edits
                .iter()
                .all(|r| r.starts_with("Edit(//") && r.contains("/stories/abc/")),
            "{rules:?}"
        );
        assert!(edits.iter().any(|r| r.ends_with("/graph.json)")));
        assert_eq!(other, ["Bash(koda:*)"]);
    }

    #[test]
    fn accepts_only_story_ids() {
        assert!(valid_story("k3f9q2ab"));
        assert!(!valid_story("../x"));
        assert!(!valid_story(""));
    }

    #[test]
    fn accepts_only_session_ids() {
        assert!(valid_session("0f3c2a1b-77aa-4e5d-9c1e-1234567890ab"));
        assert!(!valid_session("x; rm -rf ~"));
        assert!(!valid_session(""));
    }
}
