//! What a planner looks up instead of reading whole files: the plan's
//! overview (`koda show`), a subtask's dossier (`koda show <subtask>`) and the
//! journal since a time (`koda changes`).
//!
//! The overview is the grand view, kept small: open subtasks one line each by
//! area, done ones as titles, and what's in motion. The dossier is one
//! subtask in layers: a top layer, then a list of what else there is and how
//! big, each part printed on request.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::graph::{Graph, Node, PlannedPr, Step};
use crate::journal::{self, Filter, first_line, ms_of};
use crate::messages::{self, Session};
use crate::plan::Plan;
use crate::prs;
use crate::subtasks;

// --- areas -----------------------------------------------------------------------------

/// What an area (or the plan outside any area) holds, in graph order.
enum Item<'a> {
    Node(&'a Node),
    Series(&'a crate::graph::Group),
}

/// The plan's subtasks by area: (the area's title, with the areas it's in,
/// and what it holds), areas in the order they're drawn, then what's in none.
fn by_area(g: &Graph) -> Vec<(String, Vec<Item<'_>>)> {
    let mut out: Vec<(String, Vec<Item>)> = Vec::new();
    let mut seen_nodes: HashSet<&str> = HashSet::new();
    let mut seen_series: HashSet<&str> = HashSet::new();
    let inside: HashSet<&str> = g
        .areas
        .iter()
        .flat_map(|a| a.areas.iter().map(String::as_str))
        .collect();
    fn walk<'a>(
        g: &'a Graph,
        a: &'a crate::graph::Area,
        path: &str,
        out: &mut Vec<(String, Vec<Item<'a>>)>,
        seen_nodes: &mut HashSet<&'a str>,
        seen_series: &mut HashSet<&'a str>,
        depth: usize,
    ) {
        if depth > 8 {
            return;
        }
        let title = if path.is_empty() {
            a.title.clone()
        } else {
            format!("{path} › {}", a.title)
        };
        let mut items = Vec::new();
        for id in &a.nodes {
            if let Some(n) = g.nodes.iter().find(|n| &n.id == id)
                && seen_nodes.insert(&n.id)
            {
                items.push(Item::Node(n));
            }
        }
        for id in &a.groups {
            if let Some(s) = g.groups.iter().find(|s| &s.id == id)
                && seen_series.insert(&s.id)
            {
                seen_nodes.extend(s.nodes.iter().map(String::as_str));
                items.push(Item::Series(s));
            }
        }
        if !items.is_empty() {
            out.push((title.clone(), items));
        }
        for inner in &a.areas {
            if let Some(x) = g.areas.iter().find(|x| &x.id == inner) {
                walk(g, x, &title, out, seen_nodes, seen_series, depth + 1);
            }
        }
    }
    for a in g.areas.iter().filter(|a| !inside.contains(a.id.as_str())) {
        walk(g, a, "", &mut out, &mut seen_nodes, &mut seen_series, 0);
    }
    let mut rest = Vec::new();
    for n in &g.nodes {
        if seen_nodes.contains(n.id.as_str()) {
            continue;
        }
        match g.groups.iter().find(|s| s.nodes.contains(&n.id)) {
            Some(s) => {
                if seen_series.insert(&s.id) {
                    seen_nodes.extend(s.nodes.iter().map(String::as_str));
                    rest.push(Item::Series(s));
                }
            }
            None => {
                seen_nodes.insert(&n.id);
                rest.push(Item::Node(n));
            }
        }
    }
    if !rest.is_empty() {
        out.push((
            if out.is_empty() {
                String::new()
            } else {
                "No area".into()
            },
            rest,
        ));
    }
    out
}

/// Where a subtask sits: its areas and its series, in words.
fn place(g: &Graph, id: &str) -> Option<String> {
    let series = g.groups.iter().find(|s| s.nodes.iter().any(|x| x == id));
    let area = by_area(g).into_iter().find_map(|(title, items)| {
        items
            .iter()
            .any(|i| match i {
                Item::Node(n) => n.id == id,
                Item::Series(s) => s.nodes.iter().any(|x| x == id),
            })
            .then_some(title)
    });
    let series = series.map(|s| {
        let at = s.nodes.iter().position(|x| x == id).unwrap_or(0) + 1;
        format!("series \"{}\", {at} of {}", s.title, s.nodes.len())
    });
    match (area.filter(|a| !a.is_empty() && a != "No area"), series) {
        (Some(a), Some(s)) => Some(format!("{a}; {s}")),
        (Some(a), None) => Some(a),
        (None, s) => s,
    }
}

// --- one subtask in a line ----------------------------------------------------------------

fn status_of<'a>(g: &'a Graph, id: &str) -> &'a str {
    g.nodes
        .iter()
        .find(|n| n.id == id)
        .map_or("?", |n| n.status.as_str())
}

fn needs(g: &Graph, id: &str) -> Vec<String> {
    g.edges
        .iter()
        .filter(|e| e.to == id)
        .map(|e| e.from.clone())
        .collect()
}

fn needed_by(g: &Graph, id: &str) -> Vec<String> {
    g.edges
        .iter()
        .filter(|e| e.from == id)
        .map(|e| e.to.clone())
        .collect()
}

/// The step being worked on: the first in progress, else blocked, else to do.
fn current_step(steps: &[Step]) -> Option<(usize, &Step)> {
    ["in_progress", "blocked", "todo"]
        .iter()
        .find_map(|want| steps.iter().enumerate().find(|(_, s)| s.status == *want))
}

fn short(text: &str, max: usize) -> String {
    first_line(text, max)
}

fn pr_done(pr: &PlannedPr, known: &Map<String, Value>) -> bool {
    let Some(n) = pr.number else { return false };
    let key = format!("{}#{n}", pr.repo);
    known
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(&key))
        .is_some_and(|(_, v)| matches!(v["state"].as_str(), Some("merged" | "closed")))
}

/// What the subtask is at: its current step, or its PR still open.
fn at(n: &Node, known: &Map<String, Value>, now: u128) -> Vec<String> {
    let mut out = Vec::new();
    if let Some((i, s)) = current_step(&n.steps) {
        let state = match s.status.as_str() {
            "in_progress" => "in progress",
            "blocked" => "blocked",
            _ => "next",
        };
        out.push(format!(
            "step {}/{} {state}: {}",
            i + 1,
            n.steps.len(),
            short(&s.title, 60)
        ));
    } else if !n.steps.is_empty() {
        out.push(format!("steps done ({})", n.steps.len()));
    }
    let open: Vec<(usize, &PlannedPr)> = n
        .prs
        .iter()
        .enumerate()
        .filter(|(_, pr)| !pr_done(pr, known))
        .collect();
    match open.first() {
        Some((i, pr)) => {
            let what = match pr.number {
                Some(num) => format!("PR {} #{num}: {}", i + 1, prs::live(pr, known, now)),
                None => format!("PR {} planned: {}", i + 1, short(&pr.title, 50)),
            };
            let more = open.len() - 1;
            out.push(if more > 0 {
                format!("{what} (+{more} more)")
            } else {
                what
            });
        }
        None if !n.prs.is_empty() => out.push(format!("PRs merged ({})", n.prs.len())),
        None => {}
    }
    out
}

fn open_line(g: &Graph, n: &Node, known: &Map<String, Value>, now: u128, indent: &str) -> String {
    let mut parts = vec![format!("{indent}{} [{}] {}", n.id, n.status, n.title)];
    let waiting: Vec<String> = needs(g, &n.id)
        .into_iter()
        .filter(|x| status_of(g, x) != "done")
        .collect();
    if !waiting.is_empty() {
        parts.push(format!("needs {}", waiting.join(", ")));
    }
    parts.extend(at(n, known, now));
    if let Some(now_line) = n.now.as_deref().filter(|s| !s.is_empty()) {
        parts.push(format!("now: {now_line}"));
    }
    parts.join(" · ") + "\n"
}

// --- who's running ------------------------------------------------------------------------

/// A conversation that's running, from its status file and inbox (kept while it runs).
pub struct Running {
    pub session: Session,
    /// working, waiting (for the user), stopped on an error, or idle.
    pub state: &'static str,
    pub since_ms: u128,
}

/// Idle Claudes the overview names; those idle longer are only counted.
const IDLE_SHOWN_MS: u128 = 3 * 3_600_000;

/// "working" or "waiting" that hasn't changed for this long died without saying so.
const STALE_MS: u128 = 6 * 3_600_000;

pub fn running(p: &Plan, now: u128) -> Vec<Running> {
    let status = p.dir.join("status");
    let mut out: Vec<Running> = messages::sessions(p)
        .into_iter()
        .filter_map(|s| {
            if !status.join(format!("{}.inbox", s.id)).exists() {
                return None;
            }
            let text = std::fs::read_to_string(status.join(&s.id)).ok()?;
            let mut words = text.split_whitespace();
            let st = words.next()?;
            let at = words.next()?.parse::<u128>().ok()? * 1000;
            let state = match st {
                "working" => "working",
                "waiting" => "waiting for the user",
                "error" => "stopped on an API error",
                "ready" | "done" => "idle",
                _ => return None,
            };
            if matches!(st, "working" | "waiting") && now.saturating_sub(at) > STALE_MS {
                return None;
            }
            Some(Running {
                session: s,
                state,
                since_ms: at,
            })
        })
        .collect();
    out.sort_by_key(|r| r.session.node.clone());
    out
}

fn whose(s: &Session) -> String {
    match (&s.node, s.kind.as_str()) {
        (Some(n), "task") => n.clone(),
        _ => "the plan's Claude".into(),
    }
}

// --- the overview -------------------------------------------------------------------------

/// `koda show`: the plan at a glance.
pub fn overview(p: &Plan, story: &Map<String, Value>, g: &Graph, now: u128) -> String {
    let s = |k: &str| story.get(k).and_then(Value::as_str);
    let mut head = vec![format!(
        "{}  (plan {})",
        s("title").unwrap_or("Untitled"),
        p.id
    )];
    if let Some(t) = s("ticket") {
        head.push(format!("ticket {t}"));
    }
    if let Some(repos) = story.get("repos").and_then(Value::as_array) {
        let repos: Vec<&str> = repos.iter().filter_map(Value::as_str).collect();
        if !repos.is_empty() {
            head.push(format!("repos {}", repos.join(", ")));
        }
    }
    let mut out = head.join(" · ") + "\n";
    out += &format!("Folder: {}\n", p.dir.display());
    if g.nodes.is_empty() {
        return out + "\nNo subtasks yet. Add them with `koda subtask add`.\n";
    }
    let known = prs::known(p);
    let areas = by_area(g);
    let is_open = |n: &Node| n.status != "done";
    let open_count = g.nodes.iter().filter(|n| is_open(n)).count();

    // Open subtasks, by area.
    out += &format!("\nOpen ({open_count}):\n");
    if open_count == 0 {
        out += "  none\n";
    }
    for (title, items) in &areas {
        let mut lines = String::new();
        for item in items {
            match item {
                Item::Node(n) if is_open(n) => lines += &open_line(g, n, &known, now, "  "),
                Item::Node(_) => {}
                Item::Series(sr) => {
                    let members: Vec<&Node> = sr
                        .nodes
                        .iter()
                        .filter_map(|id| g.nodes.iter().find(|n| &n.id == id))
                        .collect();
                    let open: Vec<&&Node> = members.iter().filter(|n| is_open(n)).collect();
                    if open.is_empty() {
                        continue;
                    }
                    lines += &format!(
                        "  series \"{}\" ({} of {} done):\n",
                        sr.title,
                        members.len() - open.len(),
                        members.len()
                    );
                    for n in open {
                        lines += &open_line(g, n, &known, now, "    ");
                    }
                }
            }
        }
        if !lines.is_empty() {
            if !title.is_empty() {
                out += &format!(" {title}\n");
            }
            out += &lines;
        }
    }

    // Done, titles only.
    let done_count = g.nodes.len() - open_count;
    if done_count > 0 {
        out += &format!("\nDone ({done_count}):\n");
        for (title, items) in &areas {
            let titles: Vec<&str> = items
                .iter()
                .flat_map(|i| match i {
                    Item::Node(n) => vec![*n],
                    Item::Series(sr) => sr
                        .nodes
                        .iter()
                        .filter_map(|id| g.nodes.iter().find(|n| &n.id == id))
                        .collect(),
                })
                .filter(|n| !is_open(n))
                .map(|n| n.title.as_str())
                .collect();
            if titles.is_empty() {
                continue;
            }
            let label = if title.is_empty() {
                String::new()
            } else {
                format!("{title}: ")
            };
            out += &format!("  {label}{}\n", titles.join("; "));
        }
    }

    // In motion.
    let mut motion = Vec::new();
    let claudes = running(p, now);
    // Idle ones are listed while recent; those idle for longer, only counted.
    let (shown, quiet): (Vec<&Running>, Vec<&Running>) = claudes
        .iter()
        .partition(|r| r.state != "idle" || now.saturating_sub(r.since_ms) < IDLE_SHOWN_MS);
    if !claudes.is_empty() {
        let mut list: Vec<String> = shown
            .iter()
            .map(|r| {
                format!(
                    "{} {} ({})",
                    whose(&r.session),
                    r.state,
                    prs::ago(r.since_ms, now)
                )
            })
            .collect();
        if !quiet.is_empty() {
            list.push(format!("{} more idle for longer", quiet.len()));
        }
        motion.push(format!("Claudes: {}", list.join(", ")));
    }
    for n in &g.nodes {
        if n.status == "blocked" {
            motion.push(format!("Blocked: {} (the subtask)", n.id));
        }
        for (i, st) in n.steps.iter().enumerate() {
            if st.status == "blocked" {
                let on = st
                    .blocked_on
                    .as_deref()
                    .filter(|b| !b.is_empty())
                    .map_or(String::new(), |b| format!(", waits on {b}"));
                motion.push(format!(
                    "Blocked: {} step {}: {}{on}",
                    n.id,
                    i + 1,
                    short(&st.title, 60)
                ));
            }
        }
    }
    let all = journal::entries(p).unwrap_or_default();
    let open = journal::unhandled(&all);
    if !open.is_empty() {
        motion.push(format!(
            "For the planner, not handled ({}; `koda log --unhandled`):",
            open.len()
        ));
        const SHOWN: usize = 5;
        for e in open.iter().rev().take(SHOWN).rev() {
            let about = e["subtask"]
                .as_str()
                .map_or(String::new(), |t| format!(" [{t}]"));
            motion.push(format!(
                "  {}{about}: {}",
                e["kind"].as_str().unwrap_or("note"),
                short(e["text"].as_str().unwrap_or_default(), 90)
            ));
        }
        if open.len() > SHOWN {
            motion.push(format!("  … and {} older", open.len() - SHOWN));
        }
    }
    if !motion.is_empty() {
        out += "\nIn motion:\n";
        for m in motion {
            out += &format!("  {m}\n");
        }
    }

    if out.contains(prs::NOT_FETCHED) {
        out += &format!("\n{}\n", prs::NOT_FETCHED_WHY);
    }
    let removed = subtasks::folders(p).iter().filter(|f| f.2).count();
    let removed = match removed {
        0 => String::new(),
        n => format!(", the {n} removed too"),
    };
    out += &format!(
        "\nMore: `koda show <subtask>` (one subtask in layers{removed}), `koda changes` (since you last looked), `koda show --full` (every subtask in full), `koda read memory.md`.\n"
    );
    out
}

// --- the dossier --------------------------------------------------------------------------

/// The parts of a dossier printed on request.
#[derive(Default, Clone)]
pub struct Parts {
    pub spec: bool,
    pub memory: bool,
    /// With `memory`: just this section (`--section`).
    pub section: Option<String>,
    pub outcome: bool,
    pub decisions: bool,
    pub gotchas: bool,
    pub log: bool,
    pub messages: bool,
}

impl Parts {
    pub fn any(&self) -> bool {
        self.spec
            || self.memory
            || self.outcome
            || self.decisions
            || self.gotchas
            || self.log
            || self.messages
    }
}

/// A subtask, live or removed, as the dossier finds it.
pub enum Found {
    Live(String),
    /// Its id and its folder under `_removed/`.
    Removed(String, PathBuf),
}

/// The subtask `name` names: a live one (id, title or a part only one has),
/// else a removed one, by id (the latest removal) or title.
pub fn find(p: &Plan, g: &Graph, name: &str) -> Result<Found, String> {
    let name = name.trim();
    if let Some(n) = g.nodes.iter().find(|n| n.id == name) {
        return Ok(Found::Live(n.id.clone()));
    }
    let lower = name.to_lowercase();
    let removed: Vec<(String, PathBuf, Value)> = subtasks::folders(p)
        .into_iter()
        .filter(|f| f.2)
        .map(|(folder, dir, _)| {
            let record = std::fs::read_to_string(dir.join("removed.json"))
                .ok()
                .and_then(|t| serde_json::from_str::<Value>(&t).ok())
                .unwrap_or(Value::Null);
            (folder, dir, record)
        })
        .collect();
    // The latest removal of the ones that match.
    let latest = |keep: &dyn Fn(&str, &Value) -> bool| {
        removed
            .iter()
            .filter(|(folder, _, r)| keep(folder, r))
            .max_by(|a, b| {
                a.2["at"]
                    .as_str()
                    .unwrap_or_default()
                    .cmp(b.2["at"].as_str().unwrap_or_default())
            })
            .map(|(folder, dir, _)| Found::Removed(removed_id(folder).to_string(), dir.clone()))
    };
    // A removed subtask's exact id beats a live one's title that only has it in part.
    if let Some(f) = latest(&|folder, _| removed_id(folder) == name || folder == name) {
        return Ok(f);
    }
    match messages::resolve(g, name) {
        Ok(messages::Target::Subtask(id)) => Ok(Found::Live(id)),
        Ok(messages::Target::Plan) => Err(format!(
            "\"{name}\" is the plan, not a subtask: `koda show` without a subtask shows the plan."
        )),
        Err(e) => latest(&|_, r| {
            r["title"]
                .as_str()
                .is_some_and(|t| t.to_lowercase() == lower)
        })
        .ok_or(e),
    }
}

/// A removed folder's subtask id: `fix` for `fix` and `fix-2` (removed twice).
fn removed_id(folder: &str) -> &str {
    match folder.rsplit_once('-') {
        Some((id, n)) if n.parse::<u32>().is_ok_and(|n| n >= 2) => id,
        _ => folder,
    }
}

fn size(bytes: usize) -> String {
    if bytes < 1000 {
        format!("{bytes} B")
    } else {
        format!("{:.1} KB", bytes as f64 / 1000.0)
    }
}

pub(crate) fn day_time(iso: &str) -> String {
    iso.get(..16).unwrap_or(iso).replace('T', " ")
}

/// Messages to or from a subtask's Claudes, oldest first.
fn messages_of(p: &Plan, id: &str) -> Vec<Value> {
    p.read("messages.jsonl")
        .ok()
        .flatten()
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|m| m["to"] == id || m["from"]["to"] == id)
        .collect()
}

/// What the subtask's folder and the plan's files hold for it, read once.
struct Files {
    spec: String,
    memory: String,
    log: Vec<Value>,
    messages: Vec<Value>,
}

fn files(p: &Plan, id: &str, folder: &Path) -> Files {
    let read = |f: &str| std::fs::read_to_string(folder.join(f)).unwrap_or_default();
    let log = journal::entries(p)
        .unwrap_or_default()
        .into_iter()
        .filter(|e| e["subtask"] == id && e["kind"] != journal::HANDLED)
        .collect();
    Files {
        spec: read("spec.md"),
        memory: read("memory.md"),
        log,
        messages: messages_of(p, id),
    }
}

/// The contents list: each part, how big, and the flag that prints it.
fn contents(f: &Files) -> String {
    let mut out = String::from("\nContents (print one with its flag):\n");
    let line = |flag: &str, what: String| format!("  {flag:<11} {what}\n");
    out += &line(
        "--spec",
        if f.spec.trim().is_empty() {
            "spec.md: none".into()
        } else {
            format!("spec.md, {}", size(f.spec.trim().len()))
        },
    );
    if subtasks::is_blank(&f.memory) {
        out += &line("--memory", "memory.md: nothing written yet".into());
    } else {
        let parts: Vec<String> = subtasks::sizes(&f.memory)
            .into_iter()
            .map(|(h, n)| {
                if n == 0 {
                    format!("{h} (empty)")
                } else {
                    format!("{h} {}", size(n))
                }
            })
            .collect();
        out += &line(
            "--memory",
            format!(
                "memory.md, {}: {}",
                size(f.memory.trim().len()),
                parts.join(", ")
            ),
        );
        out += &line(
            "",
            "--outcome, --decisions, --gotchas, or --memory --section <name>".into(),
        );
    }
    let last = |list: &[Value]| {
        list.last()
            .and_then(|e| e["at"].as_str())
            .map_or(String::new(), |at| format!(", the last {}", day_time(at)))
    };
    out += &line(
        "--log",
        format!("{} journal entries{}", f.log.len(), last(&f.log)),
    );
    out += &line(
        "--messages",
        format!("{} messages{}", f.messages.len(), last(&f.messages)),
    );
    out
}

/// How much of the Outcome the top layer shows; `--outcome` has the rest.
const OUTCOME_SHOWN: usize = 700;

fn outcome_layer(memory: &str) -> String {
    let outcome = subtasks::section(memory, "Outcome");
    if outcome.is_empty() {
        return String::new();
    }
    let shown = if outcome.len() > OUTCOME_SHOWN {
        let mut cut = OUTCOME_SHOWN;
        while !outcome.is_char_boundary(cut) {
            cut -= 1;
        }
        let cut = outcome[..cut]
            .rsplit_once(char::is_whitespace)
            .map_or(&outcome[..cut], |c| c.0);
        format!("{cut} … (`--outcome` for all of it)")
    } else {
        outcome
    };
    let indented: Vec<String> = shown
        .lines()
        .map(|l| {
            if l.trim().is_empty() {
                String::new()
            } else {
                format!("  {l}")
            }
        })
        .collect();
    format!("Outcome:\n{}\n", indented.join("\n"))
}

fn name_list(g: &Graph, ids: &[String]) -> String {
    ids.iter()
        .map(|id| format!("{id} [{}]", status_of(g, id)))
        .collect::<Vec<_>>()
        .join(", ")
}

/// `koda show <subtask>`: its top layer and contents, or the parts asked for.
pub fn dossier(
    p: &Plan,
    g: &Graph,
    found: &Found,
    parts: &Parts,
    now: u128,
) -> Result<String, String> {
    let (id, folder) = match found {
        Found::Live(id) => (id.clone(), p.dir.join(subtasks::dir(id))),
        Found::Removed(id, dir) => (id.clone(), dir.clone()),
    };
    let f = files(p, &id, &folder);
    if parts.any() {
        return Ok(print_parts(p, &id, &f, parts));
    }
    let mut out = match found {
        Found::Live(_) => {
            let n = g
                .nodes
                .iter()
                .find(|n| n.id == id)
                .ok_or_else(|| format!("No subtask \"{id}\"."))?;
            live_layer(p, g, n, now)
        }
        Found::Removed(_, dir) => removed_layer(dir, &id),
    };
    out += &outcome_layer(&f.memory);
    out += &contents(&f);
    Ok(out)
}

fn live_layer(p: &Plan, g: &Graph, n: &Node, now: u128) -> String {
    let mut out = format!("{}  ({})  [{}]", n.title, n.id, n.status);
    if let Some(t) = &n.ticket {
        out += &format!("  {t}");
    }
    out += "\n";
    if let Some(at) = place(g, &n.id) {
        out += &format!("Area: {at}\n");
    }
    if let Some(s) = n.summary.as_deref().filter(|s| !s.is_empty()) {
        out += &format!("Summary: {s}\n");
    }
    if let Some(s) = n.now.as_deref().filter(|s| !s.is_empty()) {
        out += &format!("Now: {s}\n");
    }
    let (needs, by) = (needs(g, &n.id), needed_by(g, &n.id));
    if !needs.is_empty() {
        out += &format!("Needs: {}\n", name_list(g, &needs));
    }
    if !by.is_empty() {
        out += &format!("Needed by: {}\n", name_list(g, &by));
    }
    if !n.steps.is_empty() {
        out += "Steps:\n";
        for (i, st) in n.steps.iter().enumerate() {
            let commits = if st.commits.is_empty() {
                String::new()
            } else {
                format!(" ({})", st.commits.join(", "))
            };
            out += &format!("  {}. [{}] {}{commits}\n", i + 1, st.status, st.title);
            if let Some(b) = st.blocked_on.as_deref().filter(|b| !b.is_empty()) {
                out += &format!("     waits on: {b}\n");
            }
        }
    }
    if !n.prs.is_empty() {
        let known = prs::known(p);
        out += "PRs:\n";
        for (i, pr) in n.prs.iter().enumerate() {
            let num = pr.number.map_or(String::new(), |x| format!(" #{x}"));
            out += &format!(
                "  {}. {}{num} \"{}\": {}\n",
                i + 1,
                pr.repo,
                pr.title,
                prs::live(pr, &known, now)
            );
            if let Some(w) = &pr.worktree {
                out += &format!("     worktree: {w}\n");
            }
        }
    }
    if out.contains(prs::NOT_FETCHED) {
        out += &format!("  ({})\n", prs::NOT_FETCHED_WHY);
    }
    let mine: Vec<Running> = running(p, now)
        .into_iter()
        .filter(|r| r.session.kind == "task" && r.session.node.as_deref() == Some(&n.id))
        .collect();
    match mine.first() {
        Some(r) => {
            out += &format!(
                "Claude: running, {} ({})\n",
                r.state,
                prs::ago(r.since_ms, now)
            )
        }
        None => {
            let all = messages::sessions(p);
            let last = messages::sessions_for(&all, &messages::Target::Subtask(n.id.clone()));
            if let Some(s) = last.first() {
                out += &format!(
                    "Claude: not running; last opened {}\n",
                    day_time(&s.last_opened_at)
                );
            }
        }
    }
    out
}

fn removed_layer(dir: &Path, id: &str) -> String {
    let r: Value = std::fs::read_to_string(dir.join("removed.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(Value::Null);
    let s = |k: &str| r[k].as_str().unwrap_or_default();
    let title = if s("title").is_empty() {
        id
    } else {
        s("title")
    };
    let when = s("at").get(..10).unwrap_or("at a time not recorded");
    let mut out = format!("{title}  ({id})  removed {when}");
    match s("why") {
        "" => out += "\n",
        why => out += &format!(": {why}\n"),
    }
    let mut was = Vec::new();
    if !s("status").is_empty() {
        was.push(format!("[{}]", s("status")));
    }
    if let Some(a) = r["area"]["title"].as_str() {
        was.push(format!("in area {a}"));
    }
    if let Some(sr) = r["series"]["title"].as_str() {
        was.push(format!("in series \"{sr}\""));
    }
    if !was.is_empty() {
        out += &format!("It was: {}\n", was.join(", "));
    }
    let ids = |k: &str| -> Vec<String> {
        r[k].as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|x| x["id"].as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default()
    };
    if !ids("needs").is_empty() {
        out += &format!("It needed: {}\n", ids("needs").join(", "));
    }
    if !ids("neededBy").is_empty() {
        out += &format!("Needed by: {}\n", ids("neededBy").join(", "));
    }
    if !s("summary").is_empty() {
        out += &format!("Summary: {}\n", s("summary"));
    }
    out
}

fn print_parts(p: &Plan, id: &str, f: &Files, parts: &Parts) -> String {
    let mut out: Vec<(String, String)> = Vec::new();
    let none = |what: &str| format!("({what}: nothing yet)\n");
    let body = |t: &str| format!("{}\n", t.trim_end());
    if parts.spec {
        let t = if f.spec.trim().is_empty() {
            none("spec.md")
        } else {
            body(&f.spec)
        };
        out.push(("Spec".into(), t));
    }
    if parts.memory {
        match &parts.section {
            Some(s) => {
                let h = subtasks::heading(s).unwrap_or(s.as_str());
                let t = subtasks::section(&f.memory, h);
                out.push((h.into(), if t.is_empty() { none(h) } else { body(&t) }));
            }
            None => out.push((
                "Memory".into(),
                if f.memory.trim().is_empty() {
                    none("memory.md")
                } else {
                    body(&f.memory)
                },
            )),
        }
    }
    for (on, h) in [
        (parts.outcome, "Outcome"),
        (parts.decisions, "Decisions"),
        (parts.gotchas, "Gotchas"),
    ] {
        if on {
            let t = subtasks::section(&f.memory, h);
            out.push((h.into(), if t.is_empty() { none(h) } else { body(&t) }));
        }
    }
    if parts.log {
        let all = journal::entries(p).unwrap_or_default();
        let t = if f.log.is_empty() {
            none("journal")
        } else {
            journal::describe(&f.log, &journal::open_ids(&all))
        };
        out.push(("Journal".into(), t));
    }
    if parts.messages {
        let t = if f.messages.is_empty() {
            none("messages")
        } else {
            f.messages
                .iter()
                .map(|m| {
                    let from = m["from"]["who"].as_str().unwrap_or("someone");
                    let to = match m["to"].as_str() {
                        Some("plan") => "the plan's Claude".to_string(),
                        Some(t) if t == id => "this subtask's Claude".to_string(),
                        Some(t) => format!("{t}'s Claude"),
                        None => "?".into(),
                    };
                    format!(
                        "{}  {from} → {to}:\n    {}\n",
                        day_time(m["at"].as_str().unwrap_or_default()),
                        m["body"]
                            .as_str()
                            .unwrap_or_default()
                            .trim()
                            .replace('\n', "\n    ")
                    )
                })
                .collect()
        };
        out.push(("Messages".into(), t));
    }
    if out.len() == 1 {
        return out.remove(0).1;
    }
    out.into_iter()
        .map(|(h, t)| format!("## {h}\n\n{t}"))
        .collect::<Vec<_>>()
        .join("\n")
}

// --- changes ------------------------------------------------------------------------------

/// Where a session's last look at the changes is kept.
fn look_file(p: &Plan, session: &str) -> PathBuf {
    p.dir.join("status").join(format!("{session}.looked"))
}

/// When a session last looked at the plan's changes (a briefing, a turn,
/// `koda changes`), or was last briefed, whichever is later (ms).
pub fn last_look(p: &Plan, session: &str) -> Option<u128> {
    let read = |f: PathBuf| {
        std::fs::read_to_string(f)
            .ok()
            .and_then(|t| ms_of(t.trim()))
    };
    let looked = read(look_file(p, session));
    let primed = read(p.dir.join("status").join(format!("{session}.primed")));
    looked.max(primed)
}

/// Record that a session has seen the changes up to `at` (ms).
pub fn mark_look(p: &Plan, session: &str, at: u128) {
    let _ = std::fs::create_dir_all(p.dir.join("status"));
    let _ = std::fs::write(look_file(p, session), crate::plan::iso(at));
}

/// Who did it, shortly: user, planner, a subtask's Claude, GitHub, Koda.
pub(crate) fn who(e: &Value) -> String {
    match journal::role_of(e).as_str() {
        "user" => "user".into(),
        "plan" => "planner".into(),
        "task" => match e["by"]["subtask"].as_str() {
            Some(s) if Some(s) != e["subtask"].as_str() => format!("{s}'s Claude"),
            _ => "its Claude".into(),
        },
        "github" => "GitHub".into(),
        "koda" => "Koda".into(),
        "outside" => "a Claude outside".into(),
        "assistant" => "the assistant".into(),
        r => r.to_string(),
    }
}

/// Journal entries one line each, oldest first: `12-13 18:02 step.commit [id] who: text`.
/// Entries for the planner still open (`open`) carry their id, to mark them handled.
pub fn compact(entries: &[Value], open: &HashSet<String>) -> String {
    entries
        .iter()
        .map(|e| {
            let at = e["at"].as_str().unwrap_or_default();
            let at = at.get(5..16).unwrap_or(at).replace('T', " ");
            let about = e["subtask"]
                .as_str()
                .map_or(String::new(), |t| format!(" [{t}]"));
            let id = e["id"].as_str().unwrap_or_default();
            let open = if open.contains(id) {
                format!(" (open: {id})")
            } else {
                String::new()
            };
            format!(
                "{at} {}{about}{open} {}: {}\n",
                e["kind"].as_str().unwrap_or("?"),
                who(e),
                short(e["text"].as_str().unwrap_or_default(), 140)
            )
        })
        .collect()
}

/// How many `koda changes` shows without `--all`: the newest.
pub const CHANGES_SHOWN: usize = 60;

/// `koda changes`: what the journal has since `since` (ms), narrowed by `filter`.
pub fn changes(all: &[Value], filter: &Filter, show_all: bool) -> String {
    let found: Vec<Value> = all.iter().filter(|e| filter.keeps(e)).cloned().collect();
    if found.is_empty() {
        return match filter.since {
            Some(t) => format!("Nothing since {}.\n", day_time(&crate::plan::iso(t))),
            None => "Nothing found.\n".into(),
        };
    }
    let skip = if show_all {
        0
    } else {
        found.len().saturating_sub(CHANGES_SHOWN)
    };
    let mut out = String::new();
    if skip > 0 {
        out += &format!("({skip} earlier not shown: `--all` for them)\n");
    }
    out += &compact(&found[skip..], &journal::open_ids(all));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graph::parse_graph;
    use serde_json::json;

    fn plan() -> Plan {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("koda-lookups-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Plan {
            id: "t".into(),
            dir,
        }
    }

    const NOW: &str = "2026-12-13T12:00:00Z";

    fn graph() -> Graph {
        parse_graph(
            &json!({
                "version": 1,
                "nodes": [
                    { "id": "a", "title": "Folders", "status": "done" },
                    { "id": "b", "title": "Journal", "status": "in_progress", "now": "writing tests",
                      "steps": [
                        { "title": "Rust", "status": "done", "commits": ["abc1234"] },
                        { "title": "App", "status": "blocked", "blockedOn": "the user's answer" },
                      ] },
                    { "id": "c", "title": "Lookups", "status": "todo",
                      "prs": [{ "repo": "o/fe", "title": "Overview", "number": 7 }] },
                    { "id": "d", "title": "Icons", "status": "done" },
                    { "id": "e", "title": "Loose end", "status": "todo" },
                ],
                "edges": [{ "from": "a", "to": "b" }, { "from": "b", "to": "c" }],
                "groups": [{ "id": "s", "title": "Planner context", "nodes": ["a", "b", "c"] }],
                "areas": [
                    { "id": "ctx", "title": "Context", "groups": ["s"], "areas": ["ui"] },
                    { "id": "ui", "title": "Looks", "nodes": ["d"] },
                ],
            })
            .to_string(),
        )
        .unwrap()
    }

    #[test]
    fn overview_lists_open_by_area_and_done_as_titles() {
        let p = plan();
        let g = graph();
        std::fs::create_dir_all(p.dir.join(".claude")).unwrap();
        p.write(
            prs::FILE,
            &json!({ "o/fe#7": { "state": "open", "ci": "SUCCESS", "fetchedAt": "2026-12-13T11:50:00Z" } })
                .to_string(),
        )
        .unwrap();
        let story = json!({ "title": "Koda", "repos": ["o/fe"] });
        let out = overview(&p, story.as_object().unwrap(), &g, ms_of(NOW).unwrap());
        assert!(out.starts_with("Koda  (plan t) · repos o/fe\n"), "{out}");
        assert!(out.contains(
            " Context\n  series \"Planner context\" (1 of 3 done):\n    b [in_progress] Journal · step 2/2 blocked: App · now: writing tests\n    c [todo] Lookups · needs b · PR 1 #7: open, CI passing (10m ago)\n"
        ), "{out}");
        assert!(out.contains(" No area\n  e [todo] Loose end\n"), "{out}");
        assert!(
            out.contains("Done (2):\n  Context: Folders\n  Context › Looks: Icons\n"),
            "{out}"
        );
        assert!(
            out.contains("Blocked: b step 2: App, waits on the user's answer"),
            "{out}"
        );
    }

    #[test]
    fn dossier_has_a_top_layer_and_contents() {
        let p = plan();
        let g = graph();
        subtasks::write_spec(&p, "b", "# Journal\n\nThe spec.\n").unwrap();
        subtasks::write_memory(
            &p,
            "b",
            "## Outcome\n\nBuilt it.\n\n## Decisions\n\n- kept it\n\n## Gotchas\n\n## Next\n\n",
        )
        .unwrap();
        let found = find(&p, &g, "journal").unwrap();
        let out = dossier(&p, &g, &found, &Parts::default(), ms_of(NOW).unwrap()).unwrap();
        assert!(
            out.starts_with(
                "Journal  (b)  [in_progress]\nArea: Context; series \"Planner context\", 2 of 3\n"
            ),
            "{out}"
        );
        assert!(
            out.contains("Now: writing tests\nNeeds: a [done]\nNeeded by: c [todo]\n"),
            "{out}"
        );
        assert!(
            out.contains(
                "  1. [done] Rust (abc1234)\n  2. [blocked] App\n     waits on: the user's answer\n"
            ),
            "{out}"
        );
        assert!(out.contains("Outcome:\n  Built it.\n"), "{out}");
        assert!(out.contains("--spec      spec.md, 20 B"), "{out}");
        assert!(
            out.contains(
                "memory.md, 67 B: Outcome 9 B, Decisions 9 B, Gotchas (empty), Next (empty)"
            ),
            "{out}"
        );

        let parts = Parts {
            decisions: true,
            ..Default::default()
        };
        assert_eq!(dossier(&p, &g, &found, &parts, 0).unwrap(), "- kept it\n");
        let parts = Parts {
            spec: true,
            outcome: true,
            ..Default::default()
        };
        assert_eq!(
            dossier(&p, &g, &found, &parts, 0).unwrap(),
            "## Spec\n\n# Journal\n\nThe spec.\n\n## Outcome\n\nBuilt it.\n"
        );
    }

    #[test]
    fn dossier_finds_removed_subtasks() {
        let p = plan();
        let mut g = graph();
        let record = subtasks::removal_record(&g, "e", Some("folded into c"));
        subtasks::keep_removed(&p, "e", &record).unwrap();
        g.nodes.retain(|n| n.id != "e");
        let found = find(&p, &g, "e").unwrap();
        assert!(matches!(found, Found::Removed(ref id, _) if id == "e"));
        let out = dossier(&p, &g, &found, &Parts::default(), 0).unwrap();
        let today = crate::plan::iso_now();
        assert!(
            out.starts_with(&format!(
                "Loose end  (e)  removed {}: folded into c\nIt was: [todo]\n",
                &today[..10]
            )),
            "{out}"
        );
        assert!(out.contains("--spec      spec.md: none"), "{out}");
        assert!(find(&p, &g, "nothing like it").is_err());
        assert_eq!(removed_id("fix-2"), "fix");
        assert_eq!(removed_id("dark-mode"), "dark-mode");
    }

    #[test]
    fn changes_are_compact_and_last_looks_are_kept() {
        let p = plan();
        let e = |at: &str, kind: &str, role: &str, text: &str| {
            json!({ "id": at, "at": at, "kind": kind, "subtask": "b",
                    "by": { "who": "x", "role": role, "subtask": "b" }, "text": text })
        };
        let all = vec![
            e(
                "2026-12-13T10:00:00Z",
                "step.commit",
                "task",
                "Step 1 \"Rust\" done (abc1234)",
            ),
            e(
                "2026-12-13T11:00:00Z",
                "subtask.status",
                "user",
                "\"Journal\" in_progress → done\nmore",
            ),
        ];
        let f = Filter {
            since: ms_of("2026-12-13T10:30:00Z"),
            ..Default::default()
        };
        assert_eq!(
            changes(&all, &f, false),
            "12-13 11:00 subtask.status [b] user: \"Journal\" in_progress → done …\n"
        );
        assert_eq!(
            compact(&all[..1], &HashSet::new()),
            "12-13 10:00 step.commit [b] its Claude: Step 1 \"Rust\" done (abc1234)\n"
        );
        assert_eq!(last_look(&p, "s1"), None);
        std::fs::create_dir_all(p.dir.join("status")).unwrap();
        std::fs::write(p.dir.join("status/s1.primed"), "2026-12-13T09:00:00.000Z").unwrap();
        assert_eq!(last_look(&p, "s1"), ms_of("2026-12-13T09:00:00Z"));
        mark_look(&p, "s1", ms_of(NOW).unwrap());
        assert_eq!(last_look(&p, "s1"), ms_of(NOW));
    }
}
