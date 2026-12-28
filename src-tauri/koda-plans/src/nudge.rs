//! The memory nudge (`koda prime --tool`, a PostToolUse hook): after a long
//! stretch without a memory write, one line that says to save what's worth
//! keeping. Mid-run, after a tool call, because a Claude at work can go
//! hundreds of thousands of tokens without a message to attach it to.
//!
//! A stretch is counted from the tokens in context when it began, kept in
//! `status/<session>.nudge`. A write and a compaction remove that file, and the
//! next tool call begins a new one. The hook runs after every tool call, so
//! it reads one small file and the end of the transcript, never all of it.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::Value;

use crate::messages::{Target, sessions};
use crate::plan::Plan;

/// Tokens without a memory write before a Claude is nudged, and between nudges.
pub const EVERY: u64 = 80_000;

/// How much of a transcript's end to look in for the latest turn: a little,
/// then more when a long tool output fills it.
const TAILS: [u64; 3] = [64 * 1024, 512 * 1024, 2 * 1024 * 1024];

fn file(p: &Plan, session: &str) -> PathBuf {
    p.dir.join("status").join(format!("{session}.nudge"))
}

/// A stretch ends here (a memory write, a compaction): the next tool call begins a new one.
pub fn restart(p: &Plan, session: &str) {
    let _ = std::fs::remove_file(file(p, session));
}

/// For the PostToolUse hook: the line, when this conversation is due one.
/// Nothing for a subagent's tool calls, or outside this plan's conversations.
pub fn after_tool(p: &Plan, input: &Value) -> Option<String> {
    if input["agent_id"].is_string() {
        return None;
    }
    let session = input["session_id"].as_str()?;
    let tokens = latest_tokens(Path::new(input["transcript_path"].as_str()?))?;
    let file = file(p, session);
    let began = count(&file);
    if began.is_some_and(|b| tokens >= b && tokens - b < EVERY) {
        return None;
    }
    let target = crate::prime::whose(&sessions(p), session)?;
    // Tools that ran side by side end together: only the one that takes away the count it read tells it.
    let mine = began.is_some_and(|b| tokens >= b && take(&file) == Some(b));
    // A new stretch: nothing kept yet, the context shrank, or it's told now.
    std::fs::write(&file, tokens.to_string()).ok()?;
    mine.then(|| line(&target))
}

/// The tokens a stretch began at, as kept in `file`.
fn count(file: &Path) -> Option<u64> {
    std::fs::read_to_string(file).ok()?.trim().parse().ok()
}

/// Take `file` away, and the count in it: one of several at once gets it.
fn take(file: &Path) -> Option<u64> {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let taken = file.with_extension(format!("nudge-{}-{n}", std::process::id()));
    std::fs::rename(file, &taken).ok()?;
    let began = count(&taken);
    let _ = std::fs::remove_file(taken);
    began
}

fn line(target: &Target) -> String {
    let write = match target {
        Target::Plan => "`koda write memory.md`".to_string(),
        Target::Subtask(id) => format!("`koda write memory.md --subtask {id}`"),
    };
    format!(
        "Koda: it's been a while since you wrote to memory. If something here is worth keeping and isn't \
         written down yet, write it now ({write}). If not, carry on; either way there's no need to mention it."
    )
}

/// The PostToolUse hook's JSON answer carrying `text` as context.
pub fn answer(text: &str) -> String {
    serde_json::json!({
        "hookSpecificOutput": { "hookEventName": "PostToolUse", "additionalContext": text }
    })
    .to_string()
}

/// The tokens in context at a transcript line's turn (everything the next
/// message re-reads), when it's one of the main conversation's.
pub fn tokens_at(line: &Value) -> Option<u64> {
    if line["type"] != "assistant" || line["isSidechain"] == true {
        return None;
    }
    let usage = line["message"].get("usage")?;
    let n = |k: &str| usage[k].as_u64().unwrap_or(0);
    let tokens = n("input_tokens")
        + n("cache_creation_input_tokens")
        + n("cache_read_input_tokens")
        + n("output_tokens");
    (tokens > 0).then_some(tokens)
}

/// The tokens in context now, from the end of a transcript. None when it
/// doesn't say: nothing answered yet, or not since a compaction.
fn latest_tokens(transcript: &Path) -> Option<u64> {
    let mut f = std::fs::File::open(transcript).ok()?;
    let len = f.metadata().ok()?.len();
    for tail in TAILS {
        f.seek(SeekFrom::Start(len.saturating_sub(tail))).ok()?;
        let mut bytes = Vec::new();
        f.read_to_end(&mut bytes).ok()?;
        for line in String::from_utf8_lossy(&bytes).lines().rev() {
            // Most lines are neither: don't parse them.
            if !line.contains("\"usage\"") && !line.contains("compact_boundary") {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if v["type"] == "system" && v["subtype"] == "compact_boundary" {
                return None;
            }
            if let Some(tokens) = tokens_at(&v) {
                return Some(tokens);
            }
        }
        if tail >= len {
            break;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn plan() -> Plan {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("koda-nudge-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("status")).unwrap();
        let p = Plan {
            id: "t".into(),
            dir,
        };
        p.write(
            "sessions.json",
            r#"[{"id":"p1","kind":"first","lastOpenedAt":""},{"id":"t1","kind":"task","node":"search","lastOpenedAt":""}]"#,
        )
        .unwrap();
        p
    }

    fn append(p: &Plan, line: &str) {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(p.dir.join("t.jsonl"))
            .unwrap();
        writeln!(f, "{line}").unwrap();
    }

    fn turn(tokens: u64) -> String {
        json!({"type": "assistant", "message": {"usage":
            {"input_tokens": 2, "cache_read_input_tokens": tokens - 2}}})
        .to_string()
    }

    /// A tool call by `session` with `tokens` in its context.
    fn tool(p: &Plan, session: &str, tokens: u64) -> Option<String> {
        append(p, &turn(tokens));
        after_tool(p, &input(p, session))
    }

    fn input(p: &Plan, session: &str) -> Value {
        json!({"session_id": session, "transcript_path": p.dir.join("t.jsonl"), "tool_name": "Bash"})
    }

    #[test]
    fn told_once_every_80k_from_where_it_starts() {
        let p = plan();
        assert_eq!(tool(&p, "t1", 80_000), None);
        assert_eq!(tool(&p, "t1", 159_999), None);
        let line = tool(&p, "t1", 160_000).unwrap();
        assert!(line.contains("--subtask search"), "{line}");
        assert_eq!(tool(&p, "t1", 200_000), None);
        assert!(tool(&p, "t1", 240_500).is_some());
        // The planner the same, about the plan's memory.
        assert_eq!(tool(&p, "p1", 50_000), None);
        let line = tool(&p, "p1", 130_000).unwrap();
        assert!(line.contains("(`koda write memory.md`)"), "{line}");
        // Not one of this plan's.
        assert_eq!(tool(&p, "x", 10_000), None);
        assert_eq!(tool(&p, "x", 500_000), None);
        assert!(!file(&p, "x").exists());
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn a_write_starts_the_count_again() {
        let p = plan();
        assert_eq!(tool(&p, "t1", 40_000), None);
        assert_eq!(tool(&p, "t1", 110_000), None);
        restart(&p, "t1");
        assert_eq!(tool(&p, "t1", 112_000), None);
        assert_eq!(tool(&p, "t1", 190_000), None);
        assert!(tool(&p, "t1", 192_000).is_some());
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn a_compaction_starts_the_count_again() {
        let p = plan();
        assert_eq!(tool(&p, "t1", 40_000), None);
        assert_eq!(tool(&p, "t1", 110_000), None);
        restart(&p, "t1");
        // Before the first answer since, the transcript's latest turn is the old one.
        append(&p, r#"{"type":"system","subtype":"compact_boundary"}"#);
        assert_eq!(after_tool(&p, &input(&p, "t1")), None);
        assert!(!file(&p, "t1").exists());
        assert_eq!(tool(&p, "t1", 45_000), None);
        assert_eq!(tool(&p, "t1", 124_000), None);
        assert!(tool(&p, "t1", 125_000).is_some());
        // One that wasn't told of: the context is smaller than when the stretch began.
        assert_eq!(tool(&p, "t1", 30_000), None);
        assert_eq!(tool(&p, "t1", 109_000), None);
        assert!(tool(&p, "t1", 110_000).is_some());
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn subagents_neither_count_nor_hear_it() {
        let p = plan();
        assert_eq!(tool(&p, "t1", 40_000), None);
        append(&p, &turn(130_000));
        let mut sub = input(&p, "t1");
        sub["agent_id"] = "a1".into();
        assert_eq!(after_tool(&p, &sub), None);
        // Nor does a subagent's turn in the transcript.
        append(
            &p,
            r#"{"type":"assistant","isSidechain":true,"message":{"usage":{"input_tokens":5}}}"#,
        );
        assert!(after_tool(&p, &input(&p, "t1")).is_some());
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn tools_side_by_side_tell_it_once() {
        let p = plan();
        assert_eq!(tool(&p, "t1", 40_000), None);
        append(&p, &turn(130_000));
        let told = std::thread::scope(|s| {
            let all: Vec<_> = (0..8)
                .map(|_| s.spawn(|| after_tool(&p, &input(&p, "t1")).is_some()))
                .collect();
            all.into_iter()
                .map(|h| h.join().unwrap())
                .filter(|t| *t)
                .count()
        });
        assert_eq!(told, 1);
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn finds_the_latest_turn_behind_a_long_output() {
        let p = plan();
        append(&p, &turn(70_000));
        append(
            &p,
            &json!({"type": "user", "message": {"content": "x".repeat(900_000)}}).to_string(),
        );
        assert_eq!(latest_tokens(&p.dir.join("t.jsonl")), Some(70_000));
        assert_eq!(latest_tokens(&p.dir.join("none.jsonl")), None);
        let _ = std::fs::remove_dir_all(&p.dir);
    }
}
