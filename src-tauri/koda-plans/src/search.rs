//! `koda search`: find what Koda knows, best first.
//!
//! Everything is cut into passages (a paragraph, a list item, a log entry, a
//! message, a subtask's summary) from:
//!
//! - every plan: its memory, subtask folders (specs and memories, removed
//!   ones too), archive, plan, graph, log, messages and Claude Code's memory (`auto-memory/`);
//! - the repos' knowledge: their CLAUDE.md and rules, with what they include.
//!
//! Passages are ranked by BM25 over the words (lightly stemmed), so a word
//! that's everywhere (a plan's own subject, say) counts for little and the
//! rarer words decide. A passage needs one of the words; having them all
//! ranks it higher. This plan's passages, and recent log entries and
//! messages, get a small lift. Filters narrow it by where, kind, repo and date.
//! No index: at Koda's size, reading everything takes milliseconds.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

use crate::graph::Graph;
use crate::knowledge;
use crate::plan::{Plan, Plans};

/// Where a passage can come from, for `--in`.
pub const PLACES: [&str; 6] = [
    "memory",
    "plan",
    "log",
    "messages",
    "auto-memory",
    "knowledge",
];

/// Passages shown by default.
pub const LIMIT: usize = 15;

/// Longest passage shown, in characters, around the first word found.
const WIDTH: usize = 320;

/// Words too common to search for.
const STOP: [&str; 34] = [
    "a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "has", "have", "how",
    "in", "is", "it", "its", "not", "of", "on", "or", "so", "that", "the", "this", "to", "was",
    "we", "what", "when", "which", "with", "why",
];

/// What to find, and where.
#[derive(Default)]
pub struct Query {
    pub words: Vec<String>,
    /// Only the current plan.
    pub here: bool,
    /// Only passages of these kinds (decision, gotcha, progress, question, note).
    pub kinds: Vec<String>,
    /// Only passages about this repo (`owner/repo`).
    pub repo: Option<String>,
    /// Only passages from this day on (days since 1970), by entry or file date.
    pub since: Option<i64>,
    /// Only passages from these places (PLACES).
    pub within: Vec<String>,
    /// How many to show; 0 for LIMIT.
    pub limit: usize,
}

struct Passage {
    /// The plan's id and title; None for repo knowledge.
    plan: Option<(String, String)>,
    /// The file, as shown: relative to the data folder when it's in it.
    file: String,
    /// Its first line in the file; 0 when it has none (graph.json).
    line: usize,
    /// Where it is in the file: the headings above it, or the entry's header.
    place: String,
    within: &'static str,
    kind: Option<String>,
    subtask: Option<String>,
    /// Repos it's about: `owner/repo`, or an owner for all its repos.
    repos: Vec<String>,
    /// Its day (days since 1970): an entry's own, or its file's last change.
    day: Option<i64>,
    /// A log entry or message, dated on its own: recent ones get a lift.
    entry: bool,
    text: String,
}

// --- words --------------------------------------------------------------------------

/// A word's stem, so "update", "updates", "updated" and "updating" match.
fn stem(w: &str) -> String {
    let mut s = w.to_string();
    let n = s.chars().count();
    if n > 5 && s.ends_with("ing") {
        s.truncate(s.len() - 3);
    } else if n > 4 && s.ends_with("ed") {
        s.truncate(s.len() - 2);
    } else if n > 3 && s.ends_with('s') && !s.ends_with("ss") {
        s.truncate(s.len() - 1);
    }
    if s.chars().count() > 4 && s.ends_with('e') {
        s.truncate(s.len() - 1);
    }
    s
}

/// The stems in a text, in order.
fn tokens(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(|w| stem(&w.to_lowercase()))
        .collect()
}

/// The words to search for: stems, once each, common words left out (unless
/// that leaves nothing).
pub fn words(query: &[String]) -> Vec<String> {
    let all: Vec<String> = query
        .iter()
        .flat_map(|q| q.split(|c: char| !c.is_alphanumeric()))
        .filter(|w| !w.is_empty())
        .map(str::to_lowercase)
        .collect();
    let kept: Vec<&String> = all.iter().filter(|w| !STOP.contains(&w.as_str())).collect();
    let chosen: Vec<&String> = if kept.is_empty() {
        all.iter().collect()
    } else {
        kept
    };
    let mut out: Vec<String> = Vec::new();
    for w in chosen {
        let s = stem(w);
        if !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

// --- dates --------------------------------------------------------------------------

/// Days since 1970 for a civil date.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// The day of an ISO date or time (`2026-12-10…`).
fn day_of(iso: &str) -> Option<i64> {
    let d = iso.get(..10)?;
    let mut parts = d.split('-').map(|p| p.parse::<i64>().ok());
    let (y, m, dd) = (parts.next()??, parts.next()??, parts.next()??);
    ((1..=12).contains(&m) && (1..=31).contains(&dd)).then(|| days_from_civil(y, m, dd))
}

fn today() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| (d.as_secs() / 86_400) as i64)
}

fn file_day(path: &Path) -> Option<i64> {
    let t = std::fs::metadata(path).ok()?.modified().ok()?;
    Some((t.duration_since(UNIX_EPOCH).ok()?.as_secs() / 86_400) as i64)
}

/// `--since`: a date (`2026-12-01`) or a number of days back (`7d`).
pub fn since(text: &str) -> Result<i64, String> {
    if let Some(n) = text.strip_suffix('d').and_then(|n| n.parse::<i64>().ok()) {
        return Ok(today() - n);
    }
    day_of(text).ok_or_else(|| {
        format!("--since takes a date (2026-12-01) or a number of days back (7d), not \"{text}\"")
    })
}

// --- passages -----------------------------------------------------------------------

/// What a heading says its section holds, for `--kind`.
fn kind_of_heading(heading: &str) -> Option<String> {
    let h = heading.to_lowercase();
    let kind = if h.contains("gotcha") || h.contains("pitfall") || h.contains("lesson") {
        "gotcha"
    } else if h.contains("decision") || h.contains("decided") {
        "decision"
    } else if h.contains("question") {
        "question"
    } else if h.contains("where we are") || h.contains("progress") || h.contains("status") {
        "progress"
    } else {
        return None;
    };
    Some(kind.into())
}

fn list_item(line: &str) -> bool {
    let t = line.trim_start();
    if t.starts_with("- ") || t.starts_with("* ") || t.starts_with("+ ") {
        return true;
    }
    let digits = t.chars().take_while(char::is_ascii_digit).count();
    digits > 0 && (t[digits..].starts_with(". ") || t[digits..].starts_with(") "))
}

/// Markdown cut into passages: (first line, headings above it, text). A blank
/// line, a heading or a top-level list item starts a new one; a fenced block
/// stays whole.
fn md_passages(text: &str) -> Vec<(usize, String, String)> {
    let mut out = Vec::new();
    let mut headings: Vec<(usize, String)> = Vec::new();
    let mut cur: Option<(usize, String)> = None;
    let mut fenced = false;
    let flush = |out: &mut Vec<(usize, String, String)>,
                 cur: &mut Option<(usize, String)>,
                 h: &[(usize, String)]| {
        if let Some((line, text)) = cur.take()
            && !text.trim().is_empty()
        {
            let path = h
                .iter()
                .map(|(_, t)| t.as_str())
                .collect::<Vec<_>>()
                .join(" › ");
            out.push((line, path, text));
        }
    };
    for (i, line) in text.lines().enumerate() {
        let t = line.trim_start();
        if t.starts_with("```") {
            if !fenced {
                flush(&mut out, &mut cur, &headings);
            }
            fenced = !fenced;
        } else if !fenced {
            if t.starts_with('#') {
                flush(&mut out, &mut cur, &headings);
                let level = t.chars().take_while(|c| *c == '#').count();
                headings.retain(|(l, _)| *l < level);
                headings.push((level, t.trim_start_matches('#').trim().to_string()));
                continue;
            }
            if t.is_empty() {
                flush(&mut out, &mut cur, &headings);
                continue;
            }
            if list_item(line) && !line.starts_with(' ') && !line.starts_with('\t') {
                flush(&mut out, &mut cur, &headings);
            }
        }
        let (_, text) = cur.get_or_insert_with(|| (i + 1, String::new()));
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(line);
        if !fenced && t.starts_with("```") {
            // A fenced block ends its passage.
            flush(&mut out, &mut cur, &headings);
        }
    }
    flush(&mut out, &mut cur, &headings);
    out
}

fn shown_path(path: &Path, data_dir: &Path) -> String {
    if let Ok(rest) = path.strip_prefix(data_dir) {
        return rest.to_string_lossy().into_owned();
    }
    if let Some(home) = dirs::home_dir()
        && let Ok(rest) = path.strip_prefix(home)
    {
        return format!("~/{}", rest.to_string_lossy());
    }
    path.to_string_lossy().into_owned()
}

/// What passages from one plan, or one knowledge folder, share.
struct Source<'a> {
    plan: Option<(String, String)>,
    data_dir: &'a Path,
    repos: Vec<String>,
}

impl Source<'_> {
    fn passage(
        &self,
        path: &Path,
        line: usize,
        place: String,
        within: &'static str,
        text: String,
    ) -> Passage {
        Passage {
            plan: self.plan.clone(),
            file: shown_path(path, self.data_dir),
            line,
            place,
            within,
            kind: None,
            subtask: None,
            repos: self.repos.clone(),
            day: file_day(path),
            entry: false,
            text,
        }
    }

    fn markdown(&self, path: &Path, within: &'static str, subtask: Option<&str>) -> Vec<Passage> {
        let Ok(text) = std::fs::read_to_string(path) else {
            return Vec::new();
        };
        md_passages(&text)
            .into_iter()
            .map(|(line, headings, body)| {
                let mut p = self.passage(path, line, headings.clone(), within, body);
                p.kind = kind_of_heading(&headings);
                p.subtask = subtask.map(String::from);
                p
            })
            .collect()
    }

    /// A subtask's spec.md, its passages placed as "subtask <id>'s spec › …".
    fn spec(&self, path: &Path, id: &str, removed: bool) -> Vec<Passage> {
        let Ok(text) = std::fs::read_to_string(path) else {
            return Vec::new();
        };
        let whose = if removed {
            format!("removed subtask {id}'s spec")
        } else {
            format!("subtask {id}'s spec")
        };
        md_passages(&text)
            .into_iter()
            .map(|(line, headings, body)| {
                let place = match headings.as_str() {
                    "" => whose.clone(),
                    h => format!("{whose} › {h}"),
                };
                let mut p = self.passage(path, line, place, "plan", body);
                p.kind = kind_of_heading(&headings);
                p.subtask = Some(id.to_string());
                p
            })
            .collect()
    }

    /// A subtask in graph.json: its title, summary, PRs and steps. Its spec
    /// is in its folder (Source::spec).
    fn subtask(&self, file: &Path, n: &crate::graph::Node) -> Vec<Passage> {
        let mut head = format!("{}: {}", n.title, n.summary.as_deref().unwrap_or_default());
        for pr in &n.prs {
            head.push_str(&format!("\nPR in {}: {}", pr.repo, pr.title));
        }
        for s in &n.steps {
            head.push_str(&format!("\nStep: {}", s.title));
        }
        let mut first = self.passage(
            file,
            0,
            format!("subtask {} ({})", n.id, n.status),
            "plan",
            head,
        );
        first.subtask = Some(n.id.clone());
        vec![first]
    }

    /// The log's entries, or the messages.
    fn entries(&self, path: &Path, within: &'static str) -> Vec<Passage> {
        let Ok(text) = std::fs::read_to_string(path) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for (i, line) in text.lines().enumerate() {
            let Ok(e) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let s = |v: &Value| v.as_str().unwrap_or_default().to_string();
            let at = s(&e["at"]);
            // What Koda recorded itself is in the plan's files already (statuses,
            // messages): only what was written for the planner is searched.
            if within == "log" && !crate::journal::is_for_planner(&e) {
                continue;
            }
            let mut p = if within == "log" {
                let subtask = e["subtask"]
                    .as_str()
                    .map_or(String::new(), |t| format!(" [{t}]"));
                let who = e["by"]["who"].as_str().unwrap_or("someone");
                let place = format!("{} {}{subtask} by {who}", short(&at), s(&e["kind"]));
                let mut p = self.passage(path, i + 1, place, within, s(&e["text"]));
                p.kind = e["kind"].as_str().map(String::from);
                p.subtask = e["subtask"].as_str().map(String::from);
                p
            } else {
                let place = format!("{} {} → {}", short(&at), s(&e["from"]["who"]), s(&e["to"]));
                let mut p = self.passage(path, i + 1, place, within, s(&e["body"]));
                let not_plan = |v: &Value| v.as_str().filter(|t| *t != "plan").map(String::from);
                p.subtask = not_plan(&e["to"]).or_else(|| not_plan(&e["from"]["to"]));
                p
            };
            p.day = day_of(&at).or(p.day);
            p.entry = true;
            out.push(p);
        }
        out
    }
}

/// Every passage of a plan.
fn plan_passages(p: &Plan, data_dir: &Path) -> Vec<Passage> {
    let story = p.story().unwrap_or_default();
    let title = story
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("Untitled")
        .to_string();
    let src = Source {
        plan: Some((p.id.clone(), title)),
        data_dir,
        repos: Vec::new(),
    };
    let g: Graph = p.graph().unwrap_or_default();
    let mut out = Vec::new();

    out.extend(src.markdown(&p.dir.join("memory.md"), "memory", None));
    for (id, dir, removed) in crate::subtasks::folders(p) {
        out.extend(src.markdown(&dir.join("memory.md"), "memory", Some(&id)));
        out.extend(src.spec(&dir.join("spec.md"), &id, removed));
    }
    out.extend(src.markdown(&p.dir.join("archive.md"), "memory", None));
    out.extend(src.markdown(&p.dir.join("plan.md"), "plan", None));
    for n in &g.nodes {
        out.extend(src.subtask(&p.dir.join("graph.json"), n));
    }

    out.extend(src.entries(&p.dir.join("log.jsonl"), "log"));
    out.extend(src.entries(&p.dir.join("messages.jsonl"), "messages"));
    for (_, path) in md_files(&p.dir.join("auto-memory")) {
        out.extend(src.markdown(&path, "auto-memory", None));
    }

    // A subtask's passages are about the repos its PRs and steps are in.
    let repos: HashMap<&str, Vec<String>> = g
        .nodes
        .iter()
        .map(|n| {
            let mut r: Vec<String> = n.prs.iter().map(|p| p.repo.clone()).collect();
            r.extend(n.steps.iter().filter_map(|s| s.repo.clone()));
            (n.id.as_str(), r)
        })
        .collect();
    for p in &mut out {
        if let Some(r) = p.subtask.as_deref().and_then(|s| repos.get(s)) {
            p.repos.extend(r.iter().cloned());
        }
    }
    out
}

/// `2026-12-10T09:41:…` as `2026-12-10 09:41`.
fn short(at: &str) -> String {
    at.get(..16).unwrap_or(at).replace('T', " ")
}

/// A folder's .md files, by name.
fn md_files(dir: &Path) -> Vec<(String, PathBuf)> {
    let mut v: Vec<(String, PathBuf)> = std::fs::read_dir(dir)
        .map(|d| {
            d.flatten()
                .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
                .filter(|(n, _)| n.ends_with(".md"))
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

fn subdirs(d: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(d)
        .map(|d| {
            d.flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

/// The repos' knowledge: each repo's folder, and the folders repos and owners
/// include (once each, about every repo or owner that includes them).
fn knowledge_passages(data_dir: &Path) -> Vec<Passage> {
    let mut folders: Vec<(PathBuf, Vec<String>)> = Vec::new();
    let mut add = |d: PathBuf, about: &str| {
        if !d.is_dir() {
            return;
        }
        match folders.iter_mut().find(|(f, _)| f == &d) {
            Some((_, a)) => a.push(about.to_string()),
            None => folders.push((d, vec![about.to_string()])),
        }
    };
    let root = data_dir.join("repos");
    for owner in subdirs(&root) {
        for repo in subdirs(&root.join(&owner)) {
            let name = format!("{owner}/{repo}");
            if let Some(d) = knowledge::dir(data_dir, &name) {
                add(d, &name);
            }
            for f in knowledge::includes(data_dir, &name) {
                add(knowledge::expand(&f), &name);
            }
        }
        for f in knowledge::includes(data_dir, &owner) {
            add(knowledge::expand(&f), &owner);
        }
    }
    let mut out = Vec::new();
    for (d, about) in folders {
        let src = Source {
            plan: None,
            data_dir,
            repos: about,
        };
        out.extend(src.markdown(&d.join("CLAUDE.md"), "knowledge", None));
        for (_, path) in md_files(&d.join(".claude").join("rules")) {
            out.extend(src.markdown(&path, "knowledge", None));
        }
    }
    out
}

// --- filters and ranking ------------------------------------------------------------

fn about_repo(p: &Passage, repo: &str) -> bool {
    let repo = repo.to_lowercase();
    p.repos.iter().any(|r| {
        let r = r.to_lowercase();
        r == repo || (!r.contains('/') && repo.starts_with(&format!("{r}/")))
    }) || p.text.to_lowercase().contains(&repo)
}

fn wanted(p: &Passage, q: &Query) -> bool {
    (q.within.is_empty() || q.within.iter().any(|w| w == p.within))
        && (q.kinds.is_empty() || p.kind.as_ref().is_some_and(|k| q.kinds.contains(k)))
        && q.repo.as_deref().is_none_or(|r| about_repo(p, r))
        && q.since.is_none_or(|s| p.day.is_some_and(|d| d >= s))
}

/// BM25 scores, with lifts for this plan, recent entries and having every word.
fn scores(passages: &[Passage], words: &[String], current: Option<&str>) -> Vec<f64> {
    const K1: f64 = 1.2;
    const B: f64 = 0.75;
    // A passage's words, and its headings' at half weight: an entry's header
    // (date, kind, who) isn't searched.
    let docs: Vec<(Vec<String>, Vec<String>)> = passages
        .iter()
        .map(|p| {
            let heading = if p.entry {
                Vec::new()
            } else {
                tokens(&p.place)
            };
            (tokens(&p.text), heading)
        })
        .collect();
    let length = |d: &(Vec<String>, Vec<String>)| d.0.len() as f64 + d.1.len() as f64 / 2.0;
    let n = docs.len().max(1) as f64;
    let avg = (docs.iter().map(length).sum::<f64>() / n).max(1.0);
    let idf: Vec<f64> = words
        .iter()
        .map(|w| {
            let df = docs
                .iter()
                .filter(|d| d.0.contains(w) || d.1.contains(w))
                .count() as f64;
            (1.0 + (n - df + 0.5) / (df + 0.5)).ln()
        })
        .collect();
    let now = today();
    passages
        .iter()
        .zip(&docs)
        .map(|(p, d)| {
            let len = length(d);
            let mut found = 0;
            let mut score = 0.0;
            for (w, idf) in words.iter().zip(&idf) {
                let count = |ts: &[String]| ts.iter().filter(|t| *t == w).count() as f64;
                let tf = count(&d.0) + count(&d.1) / 2.0;
                if tf > 0.0 {
                    found += 1;
                    score += idf * tf * (K1 + 1.0) / (tf + K1 * (1.0 - B + B * len / avg));
                }
            }
            if found == 0 {
                return 0.0;
            }
            score *= found as f64 / words.len() as f64;
            if current.is_some() && p.plan.as_ref().map(|(id, _)| id.as_str()) == current {
                score *= 1.2;
            }
            if p.entry
                && let Some(day) = p.day
            {
                score *= 1.0 + 0.3 * (-((now - day).max(0) as f64) / 30.0).exp();
            }
            score
        })
        .collect()
}

/// The passage on one line, cut to WIDTH around the first word found.
fn snippet(text: &str, words: &[String]) -> String {
    let flat: Vec<char> = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .collect();
    if flat.len() <= WIDTH {
        return flat.into_iter().collect();
    }
    let lower: String = flat.iter().collect::<String>().to_lowercase();
    let at = words
        .iter()
        .filter_map(|w| lower.find(w.as_str()))
        .min()
        .map_or(0, |byte| lower[..byte].chars().count());
    let start = at.saturating_sub(WIDTH / 4).min(flat.len() - WIDTH);
    let end = start + WIDTH;
    format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        flat[start..end].iter().collect::<String>(),
        if end < flat.len() { "…" } else { "" }
    )
}

/// Search, and what to print.
pub fn run(data_dir: &Path, current: Option<&Plan>, q: &Query) -> String {
    let mut passages: Vec<Passage> = Vec::new();
    if let Some(p) = current {
        passages.extend(plan_passages(p, data_dir));
    }
    if !q.here {
        let plans = Plans::at(data_dir);
        for (id, _) in plans.list() {
            if current.is_some_and(|c| c.id == id) {
                continue;
            }
            if let Ok(p) = plans.open(&id) {
                passages.extend(plan_passages(&p, data_dir));
            }
        }
        passages.extend(knowledge_passages(data_dir));
    }
    passages.retain(|p| wanted(p, q));

    let current_id = current.map(|p| p.id.as_str());
    let scored = scores(&passages, &q.words, current_id);
    let mut ranked: Vec<(f64, &Passage)> = scored
        .into_iter()
        .zip(&passages)
        .filter(|(s, _)| *s > 0.0)
        .collect();
    ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
    if ranked.is_empty() {
        return format!(
            "Nothing matched \"{}\".{}\n",
            q.words.join(" "),
            if q.here {
                " Only this plan was searched: leave out --here for the rest."
            } else {
                ""
            }
        );
    }

    let limit = if q.limit == 0 { LIMIT } else { q.limit };
    let all = ranked.len();
    let mut out = format!("{} of {all} passages, best first:\n\n", limit.min(all));
    let whose = |p: &Passage| match &p.plan {
        Some((id, _)) if Some(id.as_str()) == current_id => "this plan".to_string(),
        Some((id, title)) => format!("plan \"{title}\" ({id})"),
        None => format!("knowledge of {}", p.repos.join(", ")),
    };
    for (i, (_, p)) in ranked.iter().take(limit).enumerate() {
        let at = if p.line > 0 {
            format!("{}:{}", p.file, p.line)
        } else {
            p.file.clone()
        };
        let place = if p.place.is_empty() {
            String::new()
        } else {
            format!(" › {}", p.place)
        };
        out.push_str(&format!(
            "{}. {at}  ({}{place})\n   {}\n\n",
            i + 1,
            whose(p),
            snippet(&p.text, &q.words)
        ));
    }

    if all > limit {
        let mut left: Vec<(String, usize)> = Vec::new();
        for (_, p) in &ranked[limit..] {
            let name = match &p.plan {
                Some(_) => whose(p),
                None => "repo knowledge".to_string(),
            };
            match left.iter_mut().find(|(n, _)| *n == name) {
                Some((_, c)) => *c += 1,
                None => left.push((name, 1)),
            }
        }
        let list: Vec<String> = left.iter().map(|(n, c)| format!("{n} {c}")).collect();
        out.push_str(&format!(
            "Not shown: {}. More words rank it better; --in, --kind, --repo, --since and --here narrow it; --limit shows more.\n",
            list.join(", ")
        ));
    }
    out.push_str(&format!(
        "Paths are in {}, unless they start with ~ or /.\n",
        data_dir.display()
    ));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static N: AtomicUsize = AtomicUsize::new(0);

    fn data() -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "koda-search-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn plan(data: &Path, title: &str) -> Plan {
        let mut story = serde_json::Map::new();
        story.insert("title".into(), title.into());
        Plans::at(data).create(story).unwrap()
    }

    fn query(text: &str) -> Query {
        Query {
            words: words(&[text.to_string()]),
            ..Query::default()
        }
    }

    /// The files of the results, in order.
    fn files(out: &str) -> Vec<String> {
        out.lines()
            .filter(|l| {
                l.split_once(". ")
                    .is_some_and(|(n, _)| n.parse::<usize>().is_ok())
            })
            .map(|l| l.split_whitespace().nth(1).unwrap().to_string())
            .collect()
    }

    #[test]
    fn stems_and_skips_common_words() {
        for w in ["update", "updates", "updated", "updating"] {
            assert_eq!(stem(w), "updat");
        }
        assert_eq!(stem("notes"), stem("note"));
        assert_eq!(
            words(&["How does the Webhook retry?".into()]),
            vec!["doe", "webhook", "retry"]
        );
        assert_eq!(words(&["the".into()]), vec!["the"]);
    }

    #[test]
    fn cuts_markdown_into_passages_under_their_headings() {
        let md = "# Memory\n\n## Gotchas\n- one\n  still one\n- two\n\npara\nmore\n\n```\ncode\n\nstill code\n```\nafter\n";
        let p = md_passages(md);
        let texts: Vec<&str> = p.iter().map(|(_, _, t)| t.as_str()).collect();
        assert_eq!(
            texts,
            vec![
                "- one\n  still one",
                "- two",
                "para\nmore",
                "```\ncode\n\nstill code\n```",
                "after"
            ]
        );
        assert_eq!(p[0].0, 4);
        assert_eq!(p[0].1, "Memory › Gotchas");
        assert_eq!(kind_of_heading(&p[0].1).as_deref(), Some("gotcha"));
    }

    #[test]
    fn a_word_thats_everywhere_doesnt_flood_it() {
        let data = data();
        let exports = plan(&data, "Exports");
        let mut mem = String::from("# Memory\n\n## Where we are\n");
        for i in 0..40 {
            mem.push_str(&format!(
                "- Export step {i}: the export drawer and export list.\n"
            ));
        }
        mem.push_str("\n## Gotchas\n- The export webhook retries three times, then gives up.\n");
        exports.write("memory.md", &mem).unwrap();
        let other = plan(&data, "Other");
        other
            .write(
                "memory.md",
                "# Memory\n\nWebhook signatures are checked first.\n",
            )
            .unwrap();

        let out = run(&data, Some(&exports), &query("export webhook retries"));
        let first = out.lines().find(|l| l.starts_with("1. ")).unwrap();
        assert!(first.contains("memory.md:46"), "{out}");
        assert!(out.contains("Not shown: this plan"), "{out}");
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn searches_every_plan_and_repo_knowledge_with_filters() {
        let data = data();
        let here = plan(&data, "Here");
        let other = plan(&data, "Other");
        here.write(
            "memory.md",
            "# Memory\n\n## Decisions\n- The retry queue drops jobs.\n",
        )
        .unwrap();
        here.write(
            "log.jsonl",
            &format!(
                "{}\n",
                serde_json::json!({"at":"2026-12-10T01:02:03Z","by":{"who":"you"},"kind":"gotcha","subtask":"q","text":"Retry queue needs Redis"})
            ),
        )
        .unwrap();
        std::fs::create_dir_all(here.dir.join("auto-memory")).unwrap();
        here.write("auto-memory/pref.md", "Likes the retry queue small.\n")
            .unwrap();
        other
            .write("archive.md", "Old: the retry queue was SQS in acme/jobs.\n")
            .unwrap();
        let k = knowledge::ensure(&data, "acme/api").unwrap();
        std::fs::create_dir_all(k.join(".claude/rules")).unwrap();
        std::fs::write(
            k.join(".claude/rules/q.md"),
            "## Gotchas\n\nRetry queue: see docs.\n",
        )
        .unwrap();

        let id = |p: &Plan, f: &str| format!("stories/{}/{f}", p.id);
        let rule = "repos/acme/api/.claude/rules/q.md:3".to_string();
        let all = files(&run(&data, Some(&here), &query("retry queue")));
        for f in [
            id(&here, "memory.md:4"),
            id(&here, "log.jsonl:1"),
            id(&here, "auto-memory/pref.md:1"),
            id(&other, "archive.md:1"),
            rule.clone(),
        ] {
            assert!(all.contains(&f), "no {f} in {all:?}");
        }

        let with = |f: &dyn Fn(&mut Query)| {
            let mut q = query("retry queue");
            f(&mut q);
            let mut found = files(&run(&data, Some(&here), &q));
            found.sort();
            found
        };
        let mut gotchas = vec![id(&here, "log.jsonl:1"), rule.clone()];
        gotchas.sort();
        assert_eq!(with(&|q| q.kinds = vec!["gotcha".into()]), gotchas);
        assert_eq!(
            with(&|q| q.within = vec!["auto-memory".into()]),
            vec![id(&here, "auto-memory/pref.md:1")]
        );
        assert_eq!(with(&|q| q.repo = Some("acme/api".into())), vec![rule]);
        assert_eq!(
            with(&|q| q.repo = Some("acme/jobs".into())),
            vec![id(&other, "archive.md:1")]
        );
        assert!(
            with(&|q| q.here = true)
                .iter()
                .all(|f| f.contains(&here.id))
        );
        assert!(with(&|q| q.since = Some(today() + 1)).is_empty());
        assert!(run(&data, Some(&here), &query("nowhere")).starts_with("Nothing matched"));
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn reads_dates() {
        assert_eq!(day_of("1970-01-02T00:00:00Z"), Some(1));
        assert_eq!(day_of("2026-12-10"), Some(days_from_civil(2026, 12, 10)));
        assert_eq!(since("2026-12-01").unwrap(), days_from_civil(2026, 12, 1));
        assert_eq!(since("7d").unwrap(), today() - 7);
        assert!(since("soon").is_err());
    }
}
