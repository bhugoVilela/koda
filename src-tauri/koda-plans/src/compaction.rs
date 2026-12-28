//! What a compaction's summary keeps (`koda prime --compact`, a PreCompact
//! hook): Claude Code adds what the hook prints to what it asks the
//! summarizer. A text by role: a planner's keeps the discussion, a task
//! Claude's the work in progress. The user can write their own in Settings ›
//! Instructions, read here when the compaction happens, so a change
//! reaches Claudes already running.
//!
//! The same for every kind of compaction: typed, idle, and mid-work. For a
//! mid-work one Claude Code writes the summary ahead, so the hook runs a while
//! before the conversation is compacted, and may run for nothing.

use std::path::Path;

use serde_json::Value;

use crate::files::{PLANNER_COMPACTION, TASK_COMPACTION};
use crate::messages::{Target, sessions};
use crate::plan::Plan;

/// For the PreCompact hook: the text for this conversation's role. Nothing
/// for a subagent, a conversation that isn't this plan's, or a text the user emptied.
pub fn for_hook(p: &Plan, data_dir: &Path, input: &Value) -> Option<String> {
    if input["agent_id"].is_string() {
        return None;
    }
    let target = crate::prime::whose(&sessions(p), input["session_id"].as_str()?)?;
    let (key, koda) = match target {
        Target::Plan => ("plannerCompaction", PLANNER_COMPACTION),
        Target::Subtask(_) => ("taskCompaction", TASK_COMPACTION),
    };
    let text = yours(data_dir, key).unwrap_or_else(|| koda.to_string());
    (!text.trim().is_empty()).then_some(text)
}

/// The user's text, from the app's saved settings; None when they haven't changed Koda's.
fn yours(data_dir: &Path, key: &str) -> Option<String> {
    let state = std::fs::read_to_string(data_dir.join("state.json")).ok()?;
    let state: Value = serde_json::from_str(&state).ok()?;
    state["settings"][key].as_str().map(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn by_role_and_the_users_own() {
        let dir = std::env::temp_dir().join(format!("koda-compaction-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = Plan {
            id: "t".into(),
            dir: dir.clone(),
        };
        p.write(
            "sessions.json",
            r#"[{"id":"p1","kind":"first","lastOpenedAt":""},{"id":"t1","kind":"task","node":"search","lastOpenedAt":""}]"#,
        )
        .unwrap();
        let text = |input: Value| for_hook(&p, &dir, &input);
        let of = |session: &str| text(json!({"session_id": session, "trigger": "auto"}));
        let settings = |s: Value| {
            std::fs::write(
                dir.join("state.json"),
                json!({"version": 1, "settings": s}).to_string(),
            )
            .unwrap()
        };

        assert_eq!(of("p1").as_deref(), Some(PLANNER_COMPACTION));
        assert_eq!(of("t1").as_deref(), Some(TASK_COMPACTION));
        assert_eq!(of("x"), None);
        assert_eq!(text(json!({"session_id": "t1", "agent_id": "a1"})), None);

        settings(json!({"plannerCompaction": null, "taskCompaction": "Only the work."}));
        assert_eq!(of("p1").as_deref(), Some(PLANNER_COMPACTION));
        assert_eq!(of("t1").as_deref(), Some("Only the work."));
        // Emptied on purpose: Claude Code's own summary.
        settings(json!({"plannerCompaction": ""}));
        assert_eq!(of("p1"), None);
        assert_eq!(of("t1").as_deref(), Some(TASK_COMPACTION));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Claude Code takes at most 10,000 characters from a hook.
    #[test]
    fn kodas_texts_fit() {
        for t in [PLANNER_COMPACTION, TASK_COMPACTION] {
            assert!(t.chars().count() < 5_000);
        }
    }
}
