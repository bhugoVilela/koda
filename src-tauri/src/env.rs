//! The environment of the user's login shell.
//!
//! An app started from Finder or the Dock does not inherit the shell's PATH or
//! GITHUB_TOKEN, so `gh`, `git` and `claude` would be missing or use a stale
//! token. We run the login shell once, read its environment, and use it for
//! every process we spawn. It is re-read on demand (after an auth error).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::RwLock;
use std::time::Duration;

const MARKER: &str = "__REVIEW_ASSISTANT_ENV__";

pub struct ShellEnv(pub RwLock<HashMap<String, String>>);

impl ShellEnv {
    pub fn get(&self) -> HashMap<String, String> {
        self.0.read().expect("env lock").clone()
    }
}

/// Variables a Claude Code session sets for what it runs. The app started
/// from one (in development) must not pass them on: every Claude it starts
/// would think it's a child of that session (and, for one, keep no transcript).
fn from_claude_session(key: &str) -> bool {
    key.starts_with("CLAUDE")
}

pub async fn capture() -> HashMap<String, String> {
    let mut env: HashMap<String, String> = std::env::vars()
        .filter(|(k, _)| !from_claude_session(k))
        .collect();
    let shell = env
        .get("SHELL")
        .cloned()
        .unwrap_or_else(|| "/bin/zsh".into());
    let mut cmd = tokio::process::Command::new(&shell);
    // The login shell sets the user's own CLAUDE* variables, if any; those are kept.
    for (k, _) in std::env::vars().filter(|(k, _)| from_claude_session(k)) {
        cmd.env_remove(k);
    }
    let cmd = cmd
        .args(["-ilc", &format!("printf '{MARKER}'; env -0")])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output();
    match tokio::time::timeout(Duration::from_secs(15), cmd).await {
        Ok(Ok(out)) => {
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some(idx) = text.find(MARKER) {
                for entry in text[idx + MARKER.len()..].split('\0') {
                    if let Some((k, v)) = entry.split_once('=')
                        && !k.is_empty()
                        && !k.contains('\n')
                    {
                        env.insert(k.to_string(), v.to_string());
                    }
                }
            }
        }
        _ => eprintln!("review-assistant: could not read the login shell environment"),
    }
    env
}

/// Resolve a bare program name against the PATH of `env`.
pub fn which(program: &str, env: &HashMap<String, String>) -> Option<PathBuf> {
    if program.contains('/') {
        return Some(PathBuf::from(program));
    }
    let path = env.get("PATH")?;
    path.split(':')
        .map(|dir| Path::new(dir).join(program))
        .find(|candidate| candidate.is_file())
}

pub fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"))
}

pub fn expand_tilde(p: &str) -> PathBuf {
    if p == "~" {
        home()
    } else if let Some(rest) = p.strip_prefix("~/") {
        home().join(rest)
    } else {
        PathBuf::from(p)
    }
}
