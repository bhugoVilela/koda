//! Tidying a plan's memory, so it holds what's current: the plan's Claude
//! folds the log into memory.md, moves finished work's history out (to the
//! subtask's memory or the archive), and proposes repo lessons to the user.
//! `koda tidy` prints what to look at; `koda tidy --done` records the tidy
//! in the log, so the next one starts from there.

use std::path::Path;

use serde_json::Value;

use crate::graph::Graph;
use crate::journal;
use crate::memory;
use crate::plan::Plan;

/// The log entry a finished tidy leaves.
pub const KIND: &str = "tidy";

/// Open entries for the planner that make a tidy due.
const DUE_AFTER: usize = 15;

/// At most this many entries in the brief; the rest are a `koda log --unhandled --all` away.
const SHOWN: usize = 40;

/// When the memory was last tidied.
pub fn last(entries: &[Value]) -> Option<&str> {
    entries
        .iter()
        .rev()
        .find(|e| journal::is_tidy(e))
        .and_then(|e| e["at"].as_str())
}

/// Done subtasks memory.md still names (by id or title): their history
/// belongs in their own memory now.
pub fn done_in_memory<'a>(g: &'a Graph, memory_md: &str) -> Vec<(&'a str, &'a str)> {
    let text = memory_md.to_lowercase();
    g.nodes
        .iter()
        .filter(|n| n.status == "done")
        .filter(|n| text.contains(&n.id.to_lowercase()) || text.contains(&n.title.to_lowercase()))
        .map(|n| (n.id.as_str(), n.title.as_str()))
        .collect()
}

/// The done subtasks the last tidy left in memory.md, as it meant to.
fn kept(entries: &[Value]) -> Vec<String> {
    entries
        .iter()
        .rev()
        .find(|e| journal::is_tidy(e))
        .and_then(|e| e["data"]["kept"].as_array().or(e["kept"].as_array()))
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default()
}

/// Done subtasks memory.md names that no tidy has looked at yet.
pub fn to_move<'a>(g: &'a Graph, memory_md: &str, entries: &[Value]) -> Vec<(&'a str, &'a str)> {
    let kept = kept(entries);
    done_in_memory(g, memory_md)
        .into_iter()
        .filter(|(id, _)| !kept.iter().any(|k| k == id))
        .collect()
}

/// Why a tidy is due, if it is.
pub fn due(p: &Plan, g: &Graph) -> Option<String> {
    let mem = p.read("memory.md").ok().flatten().unwrap_or_default();
    let entries = journal::entries(p).unwrap_or_default();
    let mut why = Vec::new();
    let size = mem.chars().count();
    if size > memory::TIDY_AT {
        why.push(format!("memory.md is {size} characters"));
    }
    let open = journal::unhandled(&entries).len();
    if open >= DUE_AFTER {
        why.push(format!("{open} journal entries for you not handled yet"));
    }
    let done = to_move(g, &mem, &entries);
    if !done.is_empty() {
        let names: Vec<String> = done.iter().map(|(_, t)| format!("\"{t}\"")).collect();
        why.push(format!(
            "memory.md still has done subtasks ({})",
            names.join(", ")
        ));
    }
    (!why.is_empty()).then(|| why.join("; "))
}

/// The memories in Claude Code's memory folder for the plan (MEMORY.md, its
/// index, left out).
fn auto_memories(p: &Plan) -> usize {
    std::fs::read_dir(p.dir.join("auto-memory"))
        .map(|d| {
            d.flatten()
                .filter(|e| {
                    let name = e.file_name();
                    let name = name.to_string_lossy();
                    name.ends_with(".md") && name != "MEMORY.md"
                })
                .count()
        })
        .unwrap_or(0)
}

/// What the plan's Claude looks at to tidy the memory, and what to do.
pub fn brief(p: &Plan, g: &Graph, data_dir: &Path) -> String {
    let story = p.story().unwrap_or_default();
    let title = story
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("Untitled");
    let mem = p.read("memory.md").ok().flatten().unwrap_or_default();
    let entries = journal::entries(p).unwrap_or_default();
    let mut out = format!(
        "# Memory tidy: plan \"{title}\"\n\nmemory.md is {} characters ({} is when it's long). \
         Keep what's current, and move the rest rather than delete it.\n",
        mem.chars().count(),
        memory::TIDY_AT
    );

    let open = journal::unhandled(&entries);
    out.push_str("\n## 1. Handle what's for you in the journal\n");
    if open.is_empty() {
        out.push_str("Nothing for you is open in the journal.\n");
    } else {
        let skip = open.len().saturating_sub(SHOWN);
        out.push_str(&format!(
            "{} not handled yet{}. For each: put what the whole plan should know into memory.md \
             (a decision, a plan-wide gotcha, an open question), act on it, or let it go when it \
             was only one subtask's (that belongs in its memory). Then mark it handled: \
             `koda log --handled <id>…`.\n\n",
            match open.len() {
                1 => "1 entry".to_string(),
                n => format!("{n} entries"),
            },
            if skip > 0 {
                format!(", the last {SHOWN} here (`koda log --unhandled --all` has the rest)")
            } else {
                String::new()
            }
        ));
        let ids = journal::open_ids(&entries);
        out.push_str(&journal::describe(&open[skip..], &ids));
    }
    if let Some(t) = last(&entries) {
        out.push_str(&format!(
            "\nWhat happened since the last tidy ({}): `koda log --since {}`.\n",
            t.get(..16).unwrap_or(t).replace('T', " "),
            t.get(..16).unwrap_or(t)
        ));
    }

    out.push_str("\n## 2. Move finished work out\n");
    let done = to_move(g, &mem, &entries);
    if done.is_empty() {
        out.push_str("memory.md names no done subtask that a tidy hasn't seen.\n");
    } else {
        out.push_str("memory.md still names these done subtasks:\n");
        for (id, t) in &done {
            out.push_str(&format!("- {t} ({id})\n"));
        }
        out.push_str(
            "\nMove their history into their own memory (`koda read memory.md --subtask <id>`, then \
             `koda write memory.md --subtask <id>` with it added), or to the archive (`koda archive \
             --about \"<title>\" -`). Leave a line at most, for what later work needs from them.\n",
        );
    }

    out.push_str("\n## 3. Repo lessons\n");
    out.push_str(
        "A gotcha above that holds for a repo in any plan, not just this one, belongs in the repo's \
         knowledge. Propose each to the user, with the repo and the text. Once they agree, add it: \
         `koda repo show <repo>`, then `koda repo write <repo>` with the whole file.\n",
    );
    let repos: Vec<&str> = story
        .get("repos")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    for r in repos {
        if let Some(d) = crate::knowledge::dir(data_dir, r) {
            out.push_str(&format!("- {r}: {}\n", d.join("CLAUDE.md").display()));
        }
    }

    let auto = auto_memories(p);
    if auto > 0 {
        out.push_str(&format!(
            "\n## 4. Claude Code's memory\nauto-memory/ has {auto} memories. They're for the user: their \
             preferences, how they work, their corrections. A plan fact in there belongs in \
             memory.md, and a repo fact in the repo's knowledge.\n"
        ));
    }

    out.push_str(
        "\n## Then\nWrite memory.md (`koda write memory.md`), mark what you handled \
         (`koda log --handled <id>…`), and record the tidy with `koda tidy --done`.\n",
    );
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graph::parse_graph;
    use serde_json::json;

    fn graph() -> Graph {
        parse_graph(
            r#"{"version":1,"nodes":[
              {"id":"drawer","title":"Invoice drawer","status":"done","prs":[]},
              {"id":"tiles","title":"Status tiles","status":"done","prs":[]},
              {"id":"search","title":"Search","status":"in_progress","prs":[]}
            ],"edges":[]}"#,
        )
        .unwrap()
    }

    #[test]
    fn a_review_from_before_the_rename_counts_as_a_tidy() {
        let log = vec![
            json!({ "kind": "decision", "at": "2026-01-01T00:00", "text": "x" }),
            json!({ "kind": "review", "at": "2026-01-02T00:00", "kept": ["tiles"] }),
            json!({ "kind": "gotcha", "at": "2026-01-03T00:00", "text": "x" }),
        ];
        assert_eq!(last(&log), Some("2026-01-02T00:00"));
        assert_eq!(journal::unhandled(&log), vec![log[2].clone()]);
        assert_eq!(kept(&log), vec!["tiles".to_string()]);
        let now =
            vec![json!({ "kind": KIND, "at": "2026-01-04T00:00", "data": { "kept": ["drawer"] } })];
        assert_eq!(kept(&now), vec!["drawer".to_string()]);
    }

    #[test]
    fn finds_done_subtasks_the_memory_still_has() {
        let mem = "## Where we are\n- invoice drawer: merged.\n- Status tiles: done.\n- search: in review.\n";
        let g = graph();
        assert_eq!(
            to_move(&g, mem, &[]),
            vec![("drawer", "Invoice drawer"), ("tiles", "Status tiles")]
        );
        // What the last tidy chose to keep isn't asked about again.
        let tidied = json!({ "kind": KIND, "at": "2026-01-01T00:00", "kept": ["tiles"] });
        assert_eq!(
            to_move(&g, mem, &[tidied]),
            vec![("drawer", "Invoice drawer")]
        );
    }
}
