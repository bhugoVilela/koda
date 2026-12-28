//! What Claude Code's own transcripts say about a conversation: how much
//! context its latest turn used. A transcript is a JSON line per event, at
//! `<config>/projects/<the folder it ran in, escaped>/<session id>.jsonl`.

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;
use tauri::{State, Webview};

use crate::ensure_app;
use crate::env::{ShellEnv, home};

/// Enough of a transcript's end to find the latest turn, even after a long tool output.
const TAIL_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContextUse {
    /// Tokens in the context at the latest turn: everything the next message re-reads.
    tokens: u64,
    model: Option<String>,
    /// When that turn happened (ISO time).
    at: Option<String>,
}

/// How much context each session's latest turn used, for those with a transcript.
#[tauri::command]
pub fn claude_context(
    webview: Webview,
    env: State<'_, ShellEnv>,
    sessions: Vec<String>,
) -> Result<HashMap<String, ContextUse>, String> {
    ensure_app(&webview)?;
    let projects = projects(&env.get());
    let mut out = HashMap::new();
    for id in sessions {
        if !crate::terminals::valid_session(&id) {
            continue;
        }
        if let Some(use_) = transcript_in(&projects, &id).and_then(|f| latest_use(&f)) {
            out.insert(id, use_);
        }
    }
    Ok(out)
}

/// Claude Code's project folders, under its config folder (`CLAUDE_CONFIG_DIR`
/// in the login shell's environment, else `~/.claude`).
pub(crate) fn projects(vars: &HashMap<String, String>) -> Vec<PathBuf> {
    let config = vars
        .get("CLAUDE_CONFIG_DIR")
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".claude"));
    std::fs::read_dir(config.join("projects"))
        .map(|d| {
            d.flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect()
        })
        .unwrap_or_default()
}

/// A session's transcript in any of `projects`.
fn transcript_in(projects: &[PathBuf], id: &str) -> Option<PathBuf> {
    projects
        .iter()
        .map(|p| p.join(format!("{id}.jsonl")))
        .find(|f| f.is_file())
}

/// Whether Claude Code has a transcript for this session, so `--resume` can
/// open it. A conversation started without a first message and closed before
/// the user typed has none: Claude Code writes it on the first message, and
/// `claude --resume` then says "No conversation found".
pub(crate) fn has_transcript(vars: &HashMap<String, String>, id: &str) -> bool {
    transcript(vars, id).is_some()
}

/// A session's transcript, if Claude Code has one.
pub(crate) fn transcript(vars: &HashMap<String, String>, id: &str) -> Option<PathBuf> {
    transcript_in(&projects(vars), id)
}

fn latest_use(file: &Path) -> Option<ContextUse> {
    let mut f = std::fs::File::open(file).ok()?;
    let len = f.metadata().ok()?.len();
    f.seek(SeekFrom::Start(len.saturating_sub(TAIL_BYTES)))
        .ok()?;
    let mut bytes = Vec::new();
    f.read_to_end(&mut bytes).ok()?;
    latest_use_in(&String::from_utf8_lossy(&bytes))
}

/// The latest main-conversation turn with usage, from the end of a transcript.
fn latest_use_in(text: &str) -> Option<ContextUse> {
    text.lines().rev().find_map(|line| {
        let v: Value = serde_json::from_str(line).ok()?;
        Some(ContextUse {
            tokens: koda_plans::nudge::tokens_at(&v)?,
            model: v["message"]["model"].as_str().map(String::from),
            at: v["timestamp"].as_str().map(String::from),
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_latest_turn() {
        let text = [
            r#"{"type":"assistant","message":{"model":"m1","usage":{"input_tokens":10,"output_tokens":5}},"timestamp":"t1"}"#,
            r#"{"type":"assistant","isSidechain":true,"message":{"usage":{"input_tokens":99999}}}"#,
            r#"{"type":"assistant","message":{"model":"m2","usage":{"input_tokens":2,"cache_creation_input_tokens":100,"cache_read_input_tokens":40000,"output_tokens":300}},"timestamp":"t2"}"#,
            r#"{"type":"user","message":{"content":"hi"}}"#,
            "not json, a cut-off line",
        ]
        .join("\n");
        assert_eq!(
            latest_use_in(&text),
            Some(ContextUse {
                tokens: 40402,
                model: Some("m2".into()),
                at: Some("t2".into())
            })
        );
        assert_eq!(latest_use_in("{}"), None);
    }
}
