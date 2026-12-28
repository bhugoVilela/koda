//! A plan's memory, by who keeps it:
//!
//! - `memory.md`: the plan's, kept by the plan's Claude.
//! - `subtasks/<subtask>/memory.md`: a subtask's, kept by its task Claude
//!   (its sections are in crate::subtasks).
//! - `log.jsonl`: the plan's journal (crate::journal): what happened, recorded
//!   by Koda, and what the plan's Claude must act on (`koda log`).
//! - `archive.md`: what was moved out of the memory when it was tidied.
//!   Tidying moves text, it never deletes it.
//!
//! One writer per file, and appends for everyone else, so no Claude
//! overwrites what another just wrote.

use std::io::Write;
use std::path::PathBuf;

use serde_json::json;

use crate::graph::Graph;
use crate::messages::{Sender, Target};
use crate::plan::Plan;

/// The kinds of knowledge `koda search --kind` finds: journal entries for
/// the planner (and old log entries), and sections headed so.
pub const KINDS: [&str; 5] = ["decision", "gotcha", "progress", "question", "note"];

/// Past this, writing memory.md suggests tidying it. Not a limit: the
/// memory grows as it needs to, and tidies keep it lean.
pub const TIDY_AT: usize = 10_000;

/// A subtask's memory file, relative to the plan.
pub fn subtask_file(subtask: &str) -> String {
    crate::subtasks::memory_file(subtask)
}

pub fn subtask_path(p: &Plan, subtask: &str) -> PathBuf {
    p.dir.join(subtask_file(subtask))
}

/// Whether `from` may write the memory of `whose` (`Plan` for memory.md). The
/// plan's Claude and you write any; a task Claude writes only its own
/// subtask's. A Claude outside this plan's conversations is treated as yours.
pub fn may_write(from: &Sender, whose: &Target) -> Result<(), String> {
    let Some(Target::Subtask(mine)) = &from.target else {
        return Ok(());
    };
    match whose {
        Target::Subtask(s) if s == mine => Ok(()),
        Target::Plan => Err(format!(
            "memory.md is kept by the plan's Claude. Log what it must act on instead: \
             `koda log --kind decision|gotcha|question \"…\"` (it folds what matters into memory.md). \
             Your subtask's own memory is `koda write memory.md --subtask {mine}`."
        )),
        Target::Subtask(s) => Err(format!(
            "\"{s}\"'s memory is kept by its own Claude. Log it (`koda log --subtask {s} \"…\"`), \
             or tell it: `koda send {s} \"…\"`."
        )),
    }
}

/// Append to a file in one write, so lines from two writers don't interleave.
fn append(p: &Plan, file: &str, text: &str) -> Result<(), String> {
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(p.dir.join(file))
        .map_err(|e| format!("couldn't write {file}: {e}"))?;
    f.write_all(text.as_bytes())
        .map_err(|e| format!("couldn't write {file}: {e}"))
}

/// Record a finished memory tidy in the journal (crate::tidy), with the done
/// subtasks memory.md still named then, as the tidy left them.
pub fn log_tidy(p: &Plan, from: &Sender, kept: &[&str]) {
    crate::journal::record_one(
        p,
        &From::from(from),
        crate::journal::Event::new(crate::tidy::KIND, None, "Tidied the memory.")
            .with(json!({ "kept": kept })),
    );
}

/// Move text out of the memory into archive.md, under a dated heading.
pub fn archive(p: &Plan, from: &Sender, what: Option<&str>, text: &str) -> Result<(), String> {
    if text.trim().is_empty() {
        return Err("Nothing to archive.".into());
    }
    let date = crate::plan::iso_now()
        .get(..10)
        .unwrap_or_default()
        .to_string();
    let about = what.map_or(String::new(), |w| format!(": {w}"));
    append(
        p,
        "archive.md",
        &format!(
            "\n## {date}{about} (archived by {})\n\n{}\n",
            from.who,
            text.trim()
        ),
    )
}

/// The subtask a `--subtask` names (its id or title), or the sender's own.
pub fn subtask_of(g: &Graph, from: &Sender, named: Option<&str>) -> Result<Option<String>, String> {
    match named {
        Some(n) => match crate::messages::resolve(g, n)? {
            Target::Subtask(id) => Ok(Some(id)),
            Target::Plan => Err("--subtask names a subtask; leave it out for the plan.".into()),
        },
        None => Ok(match &from.target {
            Some(Target::Subtask(id)) => Some(id.clone()),
            _ => None,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graph::parse_graph;

    fn sender(target: Option<Target>) -> Sender {
        Sender {
            who: "someone".into(),
            reply_to: None,
            session: target.as_ref().map(|_| "s1".to_string()),
            target,
            assistant: false,
        }
    }

    fn plan() -> Plan {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("koda-memory-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Plan {
            id: "t".into(),
            dir,
        }
    }

    #[test]
    fn one_writer_per_memory() {
        let task = sender(Some(Target::Subtask("search".into())));
        let mine = Target::Subtask("search".into());
        let other = Target::Subtask("tidy".into());
        assert!(may_write(&task, &mine).is_ok());
        assert!(
            may_write(&task, &Target::Plan)
                .unwrap_err()
                .contains("koda log")
        );
        assert!(
            may_write(&task, &other)
                .unwrap_err()
                .contains("koda send tidy")
        );
        for planner in [sender(Some(Target::Plan)), sender(None)] {
            for whose in [&mine, &other, &Target::Plan] {
                assert!(may_write(&planner, whose).is_ok());
            }
        }
    }

    #[test]
    fn archives_under_a_dated_heading() {
        let p = plan();
        let me = sender(Some(Target::Plan));
        archive(&p, &me, Some("Terminal tabs"), "Done in abc1234.\n").unwrap();
        archive(&p, &me, None, "More.").unwrap();
        let text = std::fs::read_to_string(p.dir.join("archive.md")).unwrap();
        assert!(
            text.contains(": Terminal tabs (archived by someone)\n\nDone in abc1234.\n"),
            "{text}"
        );
        assert!(
            text.ends_with(" (archived by someone)\n\nMore.\n"),
            "{text}"
        );
        assert!(archive(&p, &me, None, "").is_err());
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn finds_the_subtask() {
        let g = parse_graph(
            r#"{"version":1,"nodes":[{"id":"search","title":"Search box","status":"todo","prs":[]}],"edges":[]}"#,
        )
        .unwrap();
        let task = sender(Some(Target::Subtask("search".into())));
        let planner = sender(Some(Target::Plan));
        assert_eq!(subtask_of(&g, &task, None), Ok(Some("search".into())));
        assert_eq!(subtask_of(&g, &planner, None), Ok(None));
        assert_eq!(
            subtask_of(&g, &planner, Some("search box")),
            Ok(Some("search".into()))
        );
        assert!(subtask_of(&g, &planner, Some("plan")).is_err());
        assert!(subtask_of(&g, &planner, Some("nope")).is_err());
    }
}
