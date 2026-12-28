//! A subtask's own folder in its plan, `subtasks/<id>/`:
//!
//! - `spec.md`: what the subtask is to do, written by the planner with the
//!   user (it used to be the `plan` field of the subtask in graph.json).
//! - `memory.md`: kept by its task Claude, in fixed sections, in this order:
//!   Outcome, Decisions, Gotchas, Next. The Outcome is written when it's done:
//!   what was built, where it lives, its known limits.
//!
//! A removed subtask's folder moves to `subtasks/_removed/<id>/`, with a
//! `removed.json` saying when, why, and where it sat in the graph.
//!
//! Plans made before subtask folders are moved over by [`migrate`] the first
//! time the app or the CLI opens them: specs out of graph.json, `memory/<id>.md`
//! into the subtask's memory.md under "Earlier notes". Nothing is deleted:
//! graph.json and the old memory folder are kept in `.claude/before-subtask-folders/`.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};

use crate::graph::{self, Graph};
use crate::plan::Plan;

pub const DIR: &str = "subtasks";
pub const REMOVED: &str = "_removed";

/// The fixed sections of a subtask's memory.md, in order: (`--section` name, heading).
pub const SECTIONS: [(&str, &str); 4] = [
    ("outcome", "Outcome"),
    ("decisions", "Decisions"),
    ("gotchas", "Gotchas"),
    ("next", "Next"),
];

/// Where migrated free text goes, after the fixed sections.
pub const EARLIER: &str = "Earlier notes";

/// The plan layout this version writes. A plan records the one it has in
/// `.claude/plan-layout`; a plan without it is older and gets migrated.
pub const LAYOUT: &str = "2";
pub const LAYOUT_FILE: &str = ".claude/plan-layout";
pub const BACKUP: &str = ".claude/before-subtask-folders";

pub fn dir(subtask: &str) -> String {
    format!("{DIR}/{subtask}")
}
pub fn spec_file(subtask: &str) -> String {
    format!("{DIR}/{subtask}/spec.md")
}
pub fn memory_file(subtask: &str) -> String {
    format!("{DIR}/{subtask}/memory.md")
}

/// An empty subtask memory: its sections, in order.
pub fn memory_template() -> String {
    SECTIONS
        .iter()
        .map(|(_, h)| format!("## {h}\n\n"))
        .collect()
}

/// A section's heading from its `--section` name.
pub fn heading(name: &str) -> Result<&'static str, String> {
    SECTIONS
        .iter()
        .find(|(n, _)| n.eq_ignore_ascii_case(name))
        .map(|(_, h)| *h)
        .ok_or_else(|| {
            format!(
                "--section is one of {}",
                SECTIONS.map(|(n, _)| n).join(", ")
            )
        })
}

/// A `--section` write's text, which Koda heads itself: a leading heading
/// naming that section (any `#` level, any case) is dropped, one naming
/// another section is refused. Other headings stay as they are.
pub fn section_text(heading: &str, text: &str) -> Result<String, String> {
    let text = text.trim();
    let (first, rest) = text.split_once('\n').unwrap_or((text, ""));
    let named = first
        .strip_prefix('#')
        .map(|h| h.trim_start_matches('#'))
        .filter(|h| h.is_empty() || h.starts_with([' ', '\t']))
        .map(|h| h.trim().trim_end_matches('#').trim());
    let Some(named) = named else {
        return Ok(text.to_string());
    };
    if named.eq_ignore_ascii_case(heading) {
        return Ok(rest.trim().to_string());
    }
    match SECTIONS.iter().find(|(_, h)| h.eq_ignore_ascii_case(named)) {
        Some((name, other)) => Err(format!(
            "your text starts with a heading for {other}, not {heading}; nothing was written. \
             Send the section's text only (Koda writes its `## {heading}`), \
             or use `--section {name}` to write {other}."
        )),
        None => Ok(text.to_string()),
    }
}

/// A Markdown file cut at its `## ` headings (outside code fences): the text
/// before the first, then (heading, body) for each.
fn split(md: &str) -> (String, Vec<(String, String)>) {
    let mut head = String::new();
    let mut sections: Vec<(String, String)> = Vec::new();
    let mut fenced = false;
    for line in md.split_inclusive('\n') {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
        }
        if !fenced && let Some(h) = line.strip_prefix("## ") {
            sections.push((h.trim().to_string(), String::new()));
            continue;
        }
        match sections.last_mut() {
            Some((_, body)) => body.push_str(line),
            None => head.push_str(line),
        }
    }
    (head, sections)
}

fn join(head: &str, sections: &[(String, String)]) -> String {
    let mut out = head.to_string();
    for (h, body) in sections {
        if !out.is_empty() && !out.ends_with("\n\n") {
            out.push_str(if out.ends_with('\n') { "\n" } else { "\n\n" });
        }
        match body.trim() {
            "" => out.push_str(&format!("## {h}\n")),
            b => out.push_str(&format!("## {h}\n\n{b}\n")),
        }
    }
    out
}

/// Each `## ` section's heading and the size of its text (trimmed, in bytes).
pub fn sizes(md: &str) -> Vec<(String, usize)> {
    split(md)
        .1
        .into_iter()
        .map(|(h, b)| (h, b.trim().len()))
        .collect()
}

/// A section's text, trimmed; empty when it's missing or blank.
pub fn section(md: &str, heading: &str) -> String {
    split(md)
        .1
        .into_iter()
        .find(|(h, _)| h.eq_ignore_ascii_case(heading))
        .map(|(_, b)| b.trim().to_string())
        .unwrap_or_default()
}

/// The memory with one section's text replaced. A missing fixed section is
/// added in its place among the others.
pub fn with_section(md: &str, heading: &str, text: &str) -> String {
    let md = if md.trim().is_empty() {
        memory_template()
    } else {
        md.to_string()
    };
    let (head, mut sections) = split(&md);
    if let Some(s) = sections
        .iter_mut()
        .find(|(h, _)| h.eq_ignore_ascii_case(heading))
    {
        s.1 = text.to_string();
    } else {
        // Before the first section that comes after it in the fixed order, or
        // else after the last fixed section there is.
        let rank = |h: &str| SECTIONS.iter().position(|(_, x)| x.eq_ignore_ascii_case(h));
        let mine = rank(heading).unwrap_or(SECTIONS.len());
        let at = sections
            .iter()
            .position(|(h, _)| rank(h).is_some_and(|r| r > mine))
            .or_else(|| {
                sections
                    .iter()
                    .rposition(|(h, _)| rank(h).is_some())
                    .map(|i| i + 1)
            })
            .unwrap_or(0);
        sections.insert(at, (heading.to_string(), text.to_string()));
    }
    join(&head, &sections)
}

/// Whether a whole subtask memory has the fixed sections first, in order.
/// Anything may come before them (a title) or after them (Earlier notes…).
pub fn check_memory(md: &str) -> Result<(), String> {
    let (_, sections) = split(md);
    let first: Vec<&str> = sections
        .iter()
        .take(SECTIONS.len())
        .map(|(h, _)| h.as_str())
        .collect();
    let want: Vec<&str> = SECTIONS.iter().map(|(_, h)| *h).collect();
    if first == want {
        return Ok(());
    }
    Err(format!(
        "A subtask's memory.md has these sections first, in this order: {}. Then anything \
         else (such as `## {EARLIER}`). Found: {}. Nothing was written.\n\
         To change one section only: `koda write memory.md --subtask <id> --section outcome|decisions|gotchas|next`.",
        want.iter()
            .map(|h| format!("`## {h}`"))
            .collect::<Vec<_>>()
            .join(", "),
        if sections.is_empty() {
            "no `## ` sections".to_string()
        } else {
            sections
                .iter()
                .map(|(h, _)| format!("`## {h}`"))
                .collect::<Vec<_>>()
                .join(", ")
        }
    ))
}

/// A whole new subtask memory to write over `old`: checked, and keeping
/// `old`'s Earlier notes when the new text leaves them out (they're the
/// memory from before subtask folders, and nothing else holds them).
/// Returns the text to write and whether Earlier notes were kept.
pub fn whole_memory(old: &str, new: &str) -> Result<(String, bool), String> {
    check_memory(new)?;
    let earlier = section(old, EARLIER);
    let has = split(new)
        .1
        .iter()
        .any(|(h, _)| h.eq_ignore_ascii_case(EARLIER));
    if earlier.is_empty() || has {
        return Ok((new.to_string(), false));
    }
    Ok((with_section(new, EARLIER, &earlier), true))
}

/// What a subtask memory says, without its empty sections: blank when there's nothing.
pub fn is_blank(md: &str) -> bool {
    let (head, sections) = split(md);
    head.trim().is_empty() && sections.iter().all(|(_, b)| b.trim().is_empty())
}

/// The subtask's Outcome, or why marking it done is refused.
pub fn require_outcome(p: &Plan, subtask: &str) -> Result<(), String> {
    let mem = p.read(&memory_file(subtask))?.unwrap_or_default();
    if !section(&mem, "Outcome").is_empty() {
        return Ok(());
    }
    Err(format!(
        "\"{subtask}\" has no Outcome yet, so it wasn't marked done. Write one first: a short \
         paragraph on what was built, where it lives (files, commits, PRs) and its known limits, \
         so a fresh Claude knows what's there without reading the code. Send the text only; Koda \
         writes the heading:\n\n  \
         koda write memory.md --subtask {subtask} --section outcome <<'EOF'\n  …\n  EOF\n\n\
         Then mark it done again. For a trivial subtask, `--no-outcome` skips this."
    ))
}

// --- writing --------------------------------------------------------------------

fn write_in(p: &Plan, file: &str, text: &str) -> Result<(), String> {
    if let Some(parent) = p.dir.join(file).parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("couldn't make {file}'s folder: {e}"))?;
    }
    p.write(file, text)
}

/// Replace a subtask's spec.md. Empty text clears it (the file stays, empty).
pub fn write_spec(p: &Plan, subtask: &str, text: &str) -> Result<(), String> {
    write_in(p, &spec_file(subtask), text)
}

pub fn read_spec(p: &Plan, subtask: &str) -> Result<String, String> {
    Ok(p.read(&spec_file(subtask))?.unwrap_or_default())
}

pub fn write_memory(p: &Plan, subtask: &str, text: &str) -> Result<(), String> {
    write_in(p, &memory_file(subtask), text)
}

/// Replace one section of a subtask's memory with `text` (see
/// [`section_text`]), keeping the rest; empty text clears it. A refused
/// text, or a heading with nothing after it, writes nothing.
pub fn write_section(p: &Plan, subtask: &str, heading: &str, text: &str) -> Result<(), String> {
    let sent = text;
    let text = section_text(heading, sent)?;
    if text.is_empty() && !sent.trim().is_empty() {
        return Err(format!(
            "the text had only the {heading} heading; send the section's text, without it. \
             Nothing was written"
        ));
    }
    let mem = p.read(&memory_file(subtask))?.unwrap_or_default();
    write_memory(p, subtask, &with_section(&mem, heading, &text))
}

/// The specs a graph's subtasks still carry from before subtask folders,
/// written to their spec.md. A spec.md already there is kept, and a
/// different text from the graph goes beside it, in spec.from-graph.md.
pub fn move_specs(p: &Plan, g: &Graph) -> Result<bool, String> {
    let mut moved = false;
    for n in &g.nodes {
        let Some(text) = n.legacy_plan.as_deref() else {
            continue;
        };
        moved = true;
        let have = p.read(&spec_file(&n.id))?.unwrap_or_default();
        if have.trim().is_empty() {
            write_spec(p, &n.id, text)?;
        } else if have.trim() != text.trim() {
            write_in(p, &format!("{}/spec.from-graph.md", dir(&n.id)), text)?;
        }
    }
    Ok(moved)
}

// --- removed subtasks -----------------------------------------------------------

/// Where a subtask sat in the graph, kept with it when it's removed.
pub fn removal_record(g: &Graph, id: &str, why: Option<&str>) -> Value {
    let n = g.nodes.iter().find(|n| n.id == id);
    let series = g.groups.iter().find(|s| s.nodes.iter().any(|x| x == id));
    let area = g.areas.iter().find(|a| {
        a.nodes.iter().any(|x| x == id) || series.is_some_and(|s| a.groups.contains(&s.id))
    });
    let title_of = |id: &str| {
        g.nodes
            .iter()
            .find(|n| n.id == id)
            .map_or(id.to_string(), |n| n.title.clone())
    };
    let arrows = |mine: fn(&graph::Edge) -> &str, other: fn(&graph::Edge) -> &str| -> Vec<Value> {
        g.edges
            .iter()
            .filter(|e| mine(e) == id)
            .map(|e| json!({ "id": other(e), "title": title_of(other(e)) }))
            .collect()
    };
    json!({
        "at": crate::plan::iso_now(),
        "why": why.map(str::trim).filter(|w| !w.is_empty()),
        "title": n.map(|n| n.title.clone()),
        "summary": n.and_then(|n| n.summary.clone()),
        "status": n.map(|n| n.status.clone()),
        "area": area.map(|a| json!({ "id": a.id, "title": a.title })),
        "series": series.map(|s| json!({ "id": s.id, "title": s.title })),
        "needs": arrows(|e| &e.to, |e| &e.from),
        "neededBy": arrows(|e| &e.from, |e| &e.to),
    })
}

/// A folder under `_removed/` for `id` that isn't taken: `id`, else `id-2`…
fn removed_dir(p: &Plan, id: &str) -> String {
    let base = format!("{DIR}/{REMOVED}/{id}");
    let mut at = base.clone();
    let mut n = 2;
    while p.dir.join(&at).exists() {
        at = format!("{base}-{n}");
        n += 1;
    }
    at
}

/// Move a subtask's folder (made if it had none) to `_removed/`, with its
/// removal record. Returns the folder it's in now, relative to the plan.
pub fn keep_removed(p: &Plan, id: &str, record: &Value) -> Result<String, String> {
    let to = removed_dir(p, id);
    std::fs::create_dir_all(p.dir.join(DIR).join(REMOVED)).map_err(|e| e.to_string())?;
    let from = p.dir.join(dir(id));
    if from.is_dir() {
        std::fs::rename(&from, p.dir.join(&to))
            .map_err(|e| format!("couldn't move {} to {to}: {e}", dir(id)))?;
    } else {
        std::fs::create_dir_all(p.dir.join(&to)).map_err(|e| e.to_string())?;
    }
    write_in(p, &format!("{to}/removed.json"), &pretty(record))?;
    Ok(to)
}

fn pretty(v: &Value) -> String {
    let mut s = serde_json::to_string_pretty(v).expect("JSON serializes");
    s.push('\n');
    s
}

// --- migration ------------------------------------------------------------------

/// Whether the plan already has this version's layout.
pub fn migrated(p: &Plan) -> bool {
    p.read(LAYOUT_FILE)
        .ok()
        .flatten()
        .is_some_and(|t| t.trim() == LAYOUT)
}

/// Bring an older plan to subtask folders. Safe to run again (it then changes
/// nothing) and while the app and a CLI both run it: each part checks what's
/// already there, and a lock keeps two from rewriting graph.json at once.
/// Returns whether it changed anything.
pub fn migrate(p: &Plan) -> Result<bool, String> {
    if migrated(p) {
        // A Claude on an older version may still write a spec into graph.json.
        if p.read("graph.json")?.is_some_and(|t| has_spec_key(&t)) {
            return p.change_graph(|_| Ok(true));
        }
        return Ok(false);
    }
    let Some(_lock) = Lock::take(p)? else {
        // Someone else is migrating it right now and has finished, or will.
        return Ok(false);
    };
    if migrated(p) {
        return Ok(false);
    }
    let old = p.dir.join("memory");
    let graph_text = p.read("graph.json")?;
    let parsed = graph_text
        .as_deref()
        .map(graph::parse_graph)
        .transpose()
        .map_err(|e| {
            format!("{e}\nFix graph.json first; the plan wasn't moved to subtask folders.")
        })?;
    let specs = parsed
        .iter()
        .flat_map(|g| &g.nodes)
        .any(|n| n.legacy_plan.is_some());
    if !specs && !old.is_dir() {
        // Nothing to move (a new plan, or one without specs or subtask memories).
        p.write(LAYOUT_FILE, LAYOUT)?;
        return Ok(false);
    }
    let backup = p.dir.join(BACKUP);
    std::fs::create_dir_all(&backup).map_err(|e| format!("couldn't make {BACKUP}: {e}"))?;

    // graph.json as it was, before the first rewrite.
    if let Some(text) = &graph_text
        && !backup.join("graph.json").exists()
    {
        std::fs::write(backup.join("graph.json"), text)
            .map_err(|e| format!("couldn't back up graph.json: {e}"))?;
    }

    // Subtask memories. One whose subtask is gone goes to _removed/.
    let ids: Vec<String> = parsed
        .into_iter()
        .flat_map(|g| g.nodes)
        .map(|n| n.id)
        .collect();
    for (id, path) in md_files(&old) {
        let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let folder = if ids.contains(&id) {
            dir(&id)
        } else {
            let removed = format!("{DIR}/{REMOVED}/{id}");
            if !p.dir.join(&removed).join("removed.json").exists() {
                let at = modified(&path).map(crate::plan::iso_at);
                write_in(
                    p,
                    &format!("{removed}/removed.json"),
                    &pretty(&json!({
                        "at": at,
                        "why": "Removed before Koda kept removed subtasks: only its memory was left.",
                        "title": Value::Null,
                    })),
                )?;
            }
            removed
        };
        let file = format!("{folder}/memory.md");
        if p.read(&file)?.is_none() {
            let body = if text.trim().is_empty() {
                memory_template()
            } else if check_memory(&text).is_ok() {
                // Already in sections (written with an older koda, after this was planned).
                text.clone()
            } else {
                format!(
                    "{}## {EARLIER}\n\n{}\n",
                    memory_template(),
                    demoted(text.trim())
                )
            };
            write_in(p, &file, &body)?;
        }
    }

    // Specs out of graph.json, into spec.md, then graph.json without them.
    if graph_text.is_some() {
        p.change_graph(|_| Ok(()))?;
    }

    // The old memory folder, kept with the backup.
    if old.is_dir() {
        let dest = backup.join("memory");
        if dest.exists() {
            for (_, path) in md_files(&old) {
                let to = dest.join(path.file_name().unwrap());
                if !to.exists() {
                    let _ = std::fs::rename(&path, to);
                }
            }
            let _ = std::fs::remove_dir(&old);
        } else {
            match std::fs::rename(&old, &dest) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("couldn't move memory/ to {BACKUP}: {e}")),
            }
        }
    }
    p.write(LAYOUT_FILE, LAYOUT)?;
    Ok(true)
}

/// Markdown with every heading two levels down (to at most ######), so
/// free text put under `## Earlier notes` stays inside that one section.
fn demoted(md: &str) -> String {
    let mut fenced = false;
    md.split_inclusive('\n')
        .map(|line| {
            if line.trim_start().starts_with("```") {
                fenced = !fenced;
            }
            let level = line.chars().take_while(|c| *c == '#').count();
            let heading = (1..=6).contains(&level) && line[level..].starts_with([' ', '\n']);
            if fenced || !heading {
                return line.to_string();
            }
            format!("{}{}", "#".repeat((level + 2).min(6)), &line[level..])
        })
        .collect()
}

/// Whether graph.json's text has a `"plan":` key, cheaply, before reading it.
pub fn has_spec_key(text: &str) -> bool {
    text.match_indices("\"plan\"")
        .any(|(i, m)| text[i + m.len()..].trim_start().starts_with(':'))
}

fn modified(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

/// A folder's `.md` files, as (name without .md, path), sorted.
fn md_files(dir: &Path) -> Vec<(String, PathBuf)> {
    let mut out: Vec<(String, PathBuf)> = std::fs::read_dir(dir)
        .map(|d| {
            d.flatten()
                .filter_map(|e| {
                    let name = e.file_name().to_string_lossy().into_owned();
                    let id = name.strip_suffix(".md")?.to_string();
                    (e.path().is_file() && !id.starts_with('.')).then(|| (id, e.path()))
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort();
    out
}

/// Every subtask folder, as (id, folder, removed), removed ones last.
pub fn folders(p: &Plan) -> Vec<(String, PathBuf, bool)> {
    let list = |dir: &Path, removed: bool| -> Vec<(String, PathBuf, bool)> {
        let mut out: Vec<_> = std::fs::read_dir(dir)
            .map(|d| {
                d.flatten()
                    .filter(|e| e.path().is_dir())
                    .map(|e| {
                        (
                            e.file_name().to_string_lossy().into_owned(),
                            e.path(),
                            removed,
                        )
                    })
                    .filter(|(id, _, _)| !id.starts_with('.') && (removed || id != REMOVED))
                    .collect()
            })
            .unwrap_or_default();
        out.sort();
        out
    };
    let root = p.dir.join(DIR);
    let mut out = list(&root, false);
    out.extend(list(&root.join(REMOVED), true));
    out
}

/// A lock file held while migrating. Another holder's lock older than this is
/// taken as left behind by a run that died.
const STALE: Duration = Duration::from_secs(30);

struct Lock(PathBuf);

impl Lock {
    /// The lock, or None once another holder has finished (after waiting a little for it).
    fn take(p: &Plan) -> Result<Option<Lock>, String> {
        let path = p.dir.join(".claude/migrating.lock");
        std::fs::create_dir_all(p.dir.join(".claude")).map_err(|e| e.to_string())?;
        for _ in 0..50 {
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(_) => return Ok(Some(Lock(path))),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    let old = modified(&path)
                        .and_then(|t| t.elapsed().ok())
                        .is_some_and(|age| age > STALE);
                    if old {
                        let _ = std::fs::remove_file(&path);
                        continue;
                    }
                    if migrated(p) {
                        return Ok(None);
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(e) => return Err(format!("couldn't lock the plan to migrate it: {e}")),
            }
        }
        Ok(None)
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(name: &str) -> Plan {
        let dir = std::env::temp_dir().join(format!("koda-subtasks-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Plan {
            id: "t".into(),
            dir,
        }
    }

    /// A plan as it was before subtask folders.
    fn old_plan(name: &str) -> Plan {
        let p = plan(name);
        p.write("story.json", r#"{"title":"Old"}"#).unwrap();
        p.write(
            "graph.json",
            r#"{"version":1,"nodes":[
                {"id":"a","title":"A","status":"done","plan":"Spec of A\n\nDo it.","prs":[]},
                {"id":"b","title":"B","prs":[]}
            ],"edges":[{"from":"a","to":"b"}]}"#,
        )
        .unwrap();
        std::fs::create_dir_all(p.dir.join("memory")).unwrap();
        p.write(
            "memory/a.md",
            "# A\n\nBuilt the thing.\n\n## Next\n\nShip it.\n",
        )
        .unwrap();
        p.write(
            "memory/b.md",
            "## Outcome\n\nB is built.\n\n## Decisions\n\n## Gotchas\n\n## Next\n",
        )
        .unwrap();
        p.write("memory/gone.md", "Was removed long ago.\n")
            .unwrap();
        p
    }

    fn file(p: &Plan, f: &str) -> String {
        p.read(f)
            .unwrap()
            .unwrap_or_else(|| panic!("{f} is missing"))
    }

    #[test]
    fn sections_read_and_write() {
        let md = memory_template();
        assert_eq!(
            md,
            "## Outcome\n\n## Decisions\n\n## Gotchas\n\n## Next\n\n"
        );
        let md = with_section(&md, "Gotchas", "Mind the cache.");
        assert_eq!(section(&md, "Gotchas"), "Mind the cache.");
        assert_eq!(section(&md, "Outcome"), "");
        let md = with_section(&md, "Outcome", "Built X in x.rs.\n\nNo limits.");
        assert_eq!(section(&md, "Outcome"), "Built X in x.rs.\n\nNo limits.");
        assert_eq!(section(&md, "Gotchas"), "Mind the cache.");
        check_memory(&md).unwrap();
        // A heading inside a code fence isn't a section.
        let md = with_section(&md, "Decisions", "```\n## not one\n```");
        check_memory(&md).unwrap();
        assert_eq!(section(&md, "Decisions"), "```\n## not one\n```");
        // A missing section goes in its place.
        let md = with_section(
            "# Title\n\n## Outcome\n\nDone.\n\n## Next\n\nShip.\n",
            "Gotchas",
            "G",
        );
        assert_eq!(
            md,
            "# Title\n\n## Outcome\n\nDone.\n\n## Gotchas\n\nG\n\n## Next\n\nShip.\n"
        );
        assert_eq!(heading("NEXT").unwrap(), "Next");
        assert!(heading("later").is_err());
        assert!(is_blank(&memory_template()));
        assert!(!is_blank("## Outcome\n\nx"));
    }

    #[test]
    fn whole_memories_keep_their_shape() {
        let good = "# A\n\n## Outcome\n\n## Decisions\n\n## Gotchas\n\n## Next\n\n## Earlier notes\n\nOld.\n";
        check_memory(good).unwrap();
        let e = check_memory("Free text\n").unwrap_err();
        assert!(e.contains("no `## ` sections"), "{e}");
        let e = check_memory("## Outcome\n\n## Next\n\n## Gotchas\n\n## Decisions\n").unwrap_err();
        assert!(e.contains("`## Outcome`, `## Next`"), "{e}");
        // Earlier notes the new text leaves out are kept; given ones are as written.
        let new = memory_template();
        let (text, kept) = whole_memory(good, &new).unwrap();
        assert!(kept);
        assert_eq!(section(&text, EARLIER), "Old.");
        check_memory(&text).unwrap();
        let (text, kept) = whole_memory(good, good).unwrap();
        assert!(!kept);
        assert_eq!(text, good);
    }

    #[test]
    fn migrates_an_old_plan_once() {
        let p = old_plan("migrate");
        assert!(migrate(&p).unwrap());
        // Specs left graph.json for spec.md.
        assert_eq!(file(&p, "subtasks/a/spec.md"), "Spec of A\n\nDo it.");
        assert!(!file(&p, "graph.json").contains("\"plan\""));
        assert!(p.read("subtasks/b/spec.md").unwrap().is_none());
        // Memories moved under Earlier notes, with the empty sections above.
        let mem = file(&p, "subtasks/a/memory.md");
        check_memory(&mem).unwrap();
        // Its headings went two levels down, so they stay inside Earlier notes.
        assert_eq!(
            section(&mem, EARLIER),
            "### A\n\nBuilt the thing.\n\n#### Next\n\nShip it."
        );
        assert_eq!(section(&mem, "Next"), "");
        // One already in sections is kept as it is.
        assert_eq!(
            section(&file(&p, "subtasks/b/memory.md"), "Outcome"),
            "B is built."
        );
        // A memory whose subtask is gone is kept as a removed subtask's.
        assert!(file(&p, "subtasks/_removed/gone/memory.md").contains("Was removed long ago."));
        let why: Value =
            serde_json::from_str(&file(&p, "subtasks/_removed/gone/removed.json")).unwrap();
        assert!(why["at"].is_string());
        // Nothing deleted: the old graph and memory folder are in the backup.
        assert!(file(&p, &format!("{BACKUP}/graph.json")).contains("Spec of A"));
        assert_eq!(
            file(&p, &format!("{BACKUP}/memory/a.md")),
            "# A\n\nBuilt the thing.\n\n## Next\n\nShip it.\n"
        );
        assert!(!p.dir.join("memory").exists());
        assert!(migrated(&p));
        // A second run changes nothing.
        let before: Vec<_> = ["graph.json", "subtasks/a/memory.md", "subtasks/a/spec.md"]
            .iter()
            .map(|f| file(&p, f))
            .collect();
        assert!(!migrate(&p).unwrap());
        let after: Vec<_> = ["graph.json", "subtasks/a/memory.md", "subtasks/a/spec.md"]
            .iter()
            .map(|f| file(&p, f))
            .collect();
        assert_eq!(before, after);
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn migrates_safely_when_two_race() {
        let p = old_plan("race");
        let dir = p.dir.clone();
        let runs: Vec<_> = (0..4)
            .map(|_| {
                let dir = dir.clone();
                std::thread::spawn(move || {
                    migrate(&Plan {
                        id: "t".into(),
                        dir,
                    })
                    .unwrap()
                })
            })
            .collect();
        let changed = runs
            .into_iter()
            .map(|r| r.join().unwrap())
            .filter(|c| *c)
            .count();
        assert_eq!(changed, 1, "one run did the work");
        assert_eq!(file(&p, "subtasks/a/spec.md"), "Spec of A\n\nDo it.");
        assert_eq!(
            section(&file(&p, "subtasks/a/memory.md"), EARLIER),
            "### A\n\nBuilt the thing.\n\n#### Next\n\nShip it."
        );
        assert!(!p.dir.join(".claude/migrating.lock").exists());
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn a_spec_written_into_graph_json_later_moves_too() {
        let p = old_plan("later");
        migrate(&p).unwrap();
        // An older Claude writes specs into graph.json by hand.
        p.write(
            "graph.json",
            r#"{"version":1,"nodes":[
                {"id":"a","title":"A","plan":"A different spec","prs":[]},
                {"id":"b","title":"B","plan":"Spec of B","prs":[]}
            ],"edges":[]}"#,
        )
        .unwrap();
        assert!(migrate(&p).unwrap());
        assert_eq!(file(&p, "subtasks/b/spec.md"), "Spec of B");
        // spec.md wins; the graph's other text is kept beside it.
        assert_eq!(file(&p, "subtasks/a/spec.md"), "Spec of A\n\nDo it.");
        assert_eq!(
            file(&p, "subtasks/a/spec.from-graph.md"),
            "A different spec"
        );
        assert!(!file(&p, "graph.json").contains("\"plan\""));
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn a_plan_with_nothing_to_move_just_gets_the_marker() {
        let p = plan("nothing");
        p.write(
            "graph.json",
            r#"{"version":1,"nodes":[{"id":"a","title":"A","prs":[]}],"edges":[]}"#,
        )
        .unwrap();
        assert!(!migrate(&p).unwrap());
        assert!(migrated(&p));
        assert!(!p.dir.join(BACKUP).exists());
        // A broken graph.json is refused, not overwritten.
        let q = plan("broken");
        q.write("graph.json", "{").unwrap();
        assert!(migrate(&q).unwrap_err().contains("Fix graph.json first"));
        assert!(!migrated(&q));
        let _ = std::fs::remove_dir_all(&p.dir);
        let _ = std::fs::remove_dir_all(&q.dir);
    }

    #[test]
    fn done_needs_an_outcome() {
        let p = plan("outcome");
        let e = require_outcome(&p, "a").unwrap_err();
        assert!(
            e.contains("--section outcome") && e.contains("--no-outcome"),
            "{e}"
        );
        write_section(&p, "a", "Gotchas", "Something.").unwrap();
        assert!(require_outcome(&p, "a").is_err());
        write_section(&p, "a", "Outcome", "Built it in a.rs; no known limits.").unwrap();
        require_outcome(&p, "a").unwrap();
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn section_writes_take_text_without_a_heading() {
        // A leading heading for the same section is dropped: any level, any case.
        let plain = "Built it in a.rs.\n\n### Limits\n\nNone.";
        for sent in [
            "## Outcome\n\nBuilt it in a.rs.\n\n### Limits\n\nNone.",
            "\n\n# outcome\nBuilt it in a.rs.\n\n### Limits\n\nNone.\n",
            "### OUTCOME ###\n\n\nBuilt it in a.rs.\n\n### Limits\n\nNone.",
        ] {
            assert_eq!(section_text("Outcome", sent).unwrap(), plain, "{sent:?}");
        }
        // Text without one, or with another kind of heading, is kept as it is.
        assert_eq!(section_text("Outcome", plain).unwrap(), plain);
        assert_eq!(
            section_text("Outcome", "### Built\n\nIt.").unwrap(),
            "### Built\n\nIt."
        );
        assert_eq!(section_text("Outcome", "#hashtag").unwrap(), "#hashtag");
        // Another section's heading is refused, saying what to send.
        let e = section_text("Outcome", "## Next\n\nShip it.").unwrap_err();
        assert!(e.contains("Next") && e.contains("--section next"), "{e}");

        // Written to a subtask: the same file as the plain text gives.
        let p = plan("headings");
        write_section(&p, "a", "Gotchas", "Mind the cache.").unwrap();
        write_section(&p, "a", "Outcome", plain).unwrap();
        let want = file(&p, &memory_file("a"));
        write_section(&p, "a", "Outcome", "Old.").unwrap();
        write_section(&p, "a", "Outcome", &format!("## Outcome\n\n{plain}")).unwrap();
        assert_eq!(file(&p, &memory_file("a")), want);
        // A refused text, or a heading alone, leaves the file unchanged.
        assert!(write_section(&p, "a", "Outcome", "## Next\n\nShip it.").is_err());
        assert!(write_section(&p, "a", "Outcome", "## Outcome\n\n").is_err());
        assert_eq!(file(&p, &memory_file("a")), want);
        // Empty text still clears a section.
        write_section(&p, "a", "Gotchas", "").unwrap();
        write_section(&p, "a", "Outcome", " \n").unwrap();
        assert!(is_blank(&file(&p, &memory_file("a"))));
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn keeps_removed_subtasks() {
        let p = old_plan("removed");
        migrate(&p).unwrap();
        let mut g = p.graph().unwrap();
        g.areas.push(graph::Area {
            id: "area".into(),
            title: "Area".into(),
            nodes: vec!["b".into()],
            ..Default::default()
        });
        let record = removal_record(&g, "b", Some(" Not needed "));
        assert_eq!(record["why"], "Not needed");
        assert_eq!(record["title"], "B");
        assert_eq!(record["area"]["title"], "Area");
        assert_eq!(record["needs"], json!([{ "id": "a", "title": "A" }]));
        assert_eq!(record["neededBy"], json!([]));
        assert_eq!(
            keep_removed(&p, "a", &record).unwrap(),
            "subtasks/_removed/a"
        );
        assert!(!p.dir.join("subtasks/a").exists());
        assert!(file(&p, "subtasks/_removed/a/spec.md").contains("Spec of A"));
        assert!(file(&p, "subtasks/_removed/a/removed.json").contains("Not needed"));
        // The same id removed again gets its own folder; one without a folder gets one.
        assert_eq!(
            keep_removed(&p, "a", &record).unwrap(),
            "subtasks/_removed/a-2"
        );
        let found: Vec<_> = folders(&p).into_iter().map(|(id, _, r)| (id, r)).collect();
        assert_eq!(
            found,
            [("b", false), ("a", true), ("a-2", true), ("gone", true)]
                .map(|(i, r)| (i.to_string(), r))
        );
        let _ = std::fs::remove_dir_all(&p.dir);
    }
}
