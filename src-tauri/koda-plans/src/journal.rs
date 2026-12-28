//! The plan's journal: `log.jsonl`, one JSON per line, appended.
//!
//! Koda records what happens in the plan itself: subtasks added, removed,
//! renamed or moved on; steps and commits; PRs and their numbers; specs and
//! memories written; now lines; areas and series; messages; and, from
//! the app's GitHub polling, PRs opened, approved, sent back, merged or closed.
//! Each event says who did it (`by`): the user, the plan's Claude, a subtask's
//! task Claude (with its session), GitHub or Koda.
//!
//! Claudes write only what the planner must act on (`koda log`: a decision,
//! gotcha, question or note). Those entries stay unhandled until the plan's
//! Claude marks them (`koda log --handled <id>…`), which appends a `handled`
//! entry: the file is only ever appended to, so no writer loses another's line.
//!
//! Entries from before the journal (the old log) read as they are. Their
//! decisions, gotchas, questions, notes and progress count as for the planner,
//! handled once a tidy came after them or they're marked handled.

use std::collections::HashSet;
use std::io::Write;

use serde_json::{Value, json};

use crate::graph::{Graph, Node};
use crate::messages::{Sender, Target};
use crate::plan::Plan;

pub const FILE: &str = "log.jsonl";

/// What a Claude may write for the planner with `koda log`.
pub const FOR_PLANNER: [&str; 4] = ["decision", "gotcha", "question", "note"];

/// What the old log took, `progress` included: entries of these kinds that
/// carry no `for` are from before the journal.
const OLD_KINDS: [&str; 5] = ["decision", "gotcha", "progress", "question", "note"];

/// The entry that marks others handled.
pub const HANDLED: &str = "handled";

/// Who did something.
#[derive(Debug, Clone, PartialEq)]
pub enum Role {
    User,
    Plan,
    Task(String),
    /// A Claude that isn't one of this plan's conversations.
    Outside,
    /// Koda's assistant: the user's Claude outside every plan.
    Assistant,
    GitHub,
    Koda,
}

#[derive(Debug, Clone, PartialEq)]
pub struct By {
    pub who: String,
    pub role: Role,
    /// The Claude Code session, when it's a Claude.
    pub session: Option<String>,
}

impl By {
    pub fn user_in_app() -> By {
        By {
            who: "the user, in Koda".into(),
            role: Role::User,
            session: None,
        }
    }
    pub fn github() -> By {
        By {
            who: "GitHub".into(),
            role: Role::GitHub,
            session: None,
        }
    }
    pub fn koda() -> By {
        By {
            who: "Koda".into(),
            role: Role::Koda,
            session: None,
        }
    }

    fn to_json(&self) -> Value {
        let (role, subtask) = match &self.role {
            Role::User => ("user", None),
            Role::Plan => ("plan", None),
            Role::Task(s) => ("task", Some(s.as_str())),
            Role::Outside => ("outside", None),
            Role::Assistant => ("assistant", None),
            Role::GitHub => ("github", None),
            Role::Koda => ("koda", None),
        };
        let mut v = json!({ "who": self.who, "role": role });
        if let Some(s) = &self.session {
            v["session"] = json!(s);
        }
        if let Some(s) = subtask {
            v["subtask"] = json!(s);
        }
        v
    }
}

impl From<&Sender> for By {
    fn from(s: &Sender) -> By {
        let role = match (&s.target, &s.session) {
            _ if s.assistant => Role::Assistant,
            (Some(Target::Plan), _) => Role::Plan,
            (Some(Target::Subtask(id)), _) => Role::Task(id.clone()),
            (None, Some(_)) => Role::Outside,
            (None, None) => Role::User,
        };
        By {
            who: s.who.clone(),
            role,
            session: s.session.clone(),
        }
    }
}

/// An event to record.
#[derive(Debug, Clone, PartialEq)]
pub struct Event {
    pub kind: String,
    pub subtask: Option<String>,
    pub text: String,
    pub data: Option<Value>,
}

impl Event {
    pub fn new(kind: &str, subtask: Option<&str>, text: impl Into<String>) -> Event {
        Event {
            kind: kind.into(),
            subtask: subtask.map(String::from),
            text: text.into(),
            data: None,
        }
    }
    pub fn with(mut self, data: Value) -> Event {
        self.data = Some(data);
        self
    }
}

fn new_id() -> String {
    // Two entries in one millisecond, from one process, still differ.
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!(
        "l{}{:x}{}",
        crate::plan::now_ms_base36(),
        std::process::id() % 256,
        if n == 0 {
            String::new()
        } else {
            format!("-{n}")
        }
    )
}

/// Append lines to the journal in one write, so two writers' lines don't interleave.
fn append(p: &Plan, lines: &[Value]) -> Result<(), String> {
    if lines.is_empty() {
        return Ok(());
    }
    let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(p.dir.join(FILE))
        .map_err(|e| format!("couldn't write {FILE}: {e}"))?;
    f.write_all(text.as_bytes())
        .map_err(|e| format!("couldn't write {FILE}: {e}"))
}

fn entry(by: &By, kind: &str, subtask: Option<&str>, text: &str) -> Value {
    json!({
        "id": new_id(),
        "at": crate::plan::iso_now(),
        "by": by.to_json(),
        "kind": kind,
        "subtask": subtask,
        "text": text.trim(),
    })
}

/// Record events. Recording never stops the change it records: a failure is
/// reported on stderr and the change stands.
pub fn record(p: &Plan, by: &By, events: Vec<Event>) {
    let lines: Vec<Value> = events
        .into_iter()
        .map(|e| {
            let mut v = entry(by, &e.kind, e.subtask.as_deref(), &e.text);
            if let Some(d) = e.data {
                v["data"] = d;
            }
            v
        })
        .collect();
    if let Err(e) = append(p, &lines) {
        eprintln!("The journal didn't record it: {e}");
    }
}

pub fn record_one(p: &Plan, by: &By, e: Event) {
    record(p, by, vec![e]);
}

/// `koda log "…"`: an entry for the planner, unhandled until it's marked.
/// Returns its id.
pub fn for_planner(
    p: &Plan,
    by: &By,
    kind: &str,
    subtask: Option<&str>,
    text: &str,
) -> Result<String, String> {
    if kind == "progress" {
        return Err(
            "Progress isn't logged any more: Koda records statuses, steps, commits and PRs itself. \
             Say where the work is with the subtask's now line (`koda subtask update <id> --now \"…\"`) \
             and keep its steps current; log only what the plan's Claude must act on \
             (--kind decision, gotcha, question or note)."
                .into(),
        );
    }
    if !FOR_PLANNER.contains(&kind) {
        return Err(format!("--kind is one of {}", FOR_PLANNER.join(", ")));
    }
    if text.trim().is_empty() {
        return Err("Nothing to log.".into());
    }
    let mut e = entry(by, kind, subtask, text);
    e["for"] = json!("planner");
    let id = e["id"].as_str().unwrap_or_default().to_string();
    append(p, &[e])?;
    Ok(id)
}

/// Mark entries for the planner handled. Each argument may hold several ids,
/// apart by spaces or commas (`--handled "id1 id2"`). Unknown ids are refused,
/// before anything is written.
pub fn mark_handled(p: &Plan, by: &By, ids: &[String]) -> Result<usize, String> {
    let ids: Vec<String> = ids
        .iter()
        .flat_map(|a| a.split(|c: char| c == ',' || c.is_whitespace()))
        .filter(|id| !id.is_empty())
        .map(String::from)
        .collect();
    if ids.is_empty() {
        return Err("Which entries? Give their ids (`koda log --unhandled` lists them).".into());
    }
    let all = entries(p)?;
    let open = open_ids(&all);
    let known: HashSet<&str> = all.iter().filter_map(|e| e["id"].as_str()).collect();
    let mut todo = Vec::new();
    for id in &ids {
        if !known.contains(id.as_str()) {
            return Err(format!(
                "There's no entry \"{id}\"; `koda log --unhandled` lists the open ones."
            ));
        }
        if open.contains(id) && !todo.contains(id) {
            todo.push(id.clone());
        }
    }
    if todo.is_empty() {
        return Ok(0);
    }
    let mut e = entry(
        by,
        HANDLED,
        None,
        &format!(
            "Handled {}.",
            match todo.len() {
                1 => "1 entry".to_string(),
                n => format!("{n} entries"),
            }
        ),
    );
    e["ids"] = json!(todo);
    append(p, &[e])?;
    Ok(todo.len())
}

/// The journal's entries, oldest first. Lines that don't read are skipped.
pub fn entries(p: &Plan) -> Result<Vec<Value>, String> {
    Ok(p.read(FILE)?
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .collect())
}

/// Whether an entry is for the planner: written with `koda log` now, or an
/// old log entry of a kind the planner folded in.
pub fn is_for_planner(e: &Value) -> bool {
    e["for"] == "planner"
        || (e.get("for").is_none() && OLD_KINDS.contains(&e["kind"].as_str().unwrap_or_default()))
}

/// Whether an entry is one Koda recorded (an event), rather than one written for the planner.
pub fn is_event(e: &Value) -> bool {
    !is_for_planner(e) && !is_tidy(e) && e["kind"] != HANDLED
}

/// Whether an entry marks a finished tidy (`review` is what tidies were once called).
pub fn is_tidy(e: &Value) -> bool {
    e["kind"] == "tidy" || e["kind"] == "review"
}

/// Entries for the planner not handled yet, oldest first: not marked handled,
/// and, for an old entry (one without `for`, which an older koda still
/// writes), no tidy after it either.
pub fn unhandled(all: &[Value]) -> Vec<Value> {
    let handled: HashSet<&str> = all
        .iter()
        .filter(|e| e["kind"] == HANDLED)
        .flat_map(|e| e["ids"].as_array().into_iter().flatten())
        .filter_map(Value::as_str)
        .collect();
    let last_tidy = all.iter().rposition(is_tidy);
    all.iter()
        .enumerate()
        .filter(|(_, e)| is_for_planner(e))
        .filter(|(i, e)| {
            !handled.contains(e["id"].as_str().unwrap_or_default())
                && (e["for"] == "planner" || last_tidy.is_none_or(|t| *i > t))
        })
        .map(|(_, e)| e.clone())
        .collect()
}

/// Who an entry is by, as `--by` names it: user, plan, task, github, koda,
/// assistant or outside. Old entries carry only words; they're read from them.
pub fn role_of(e: &Value) -> String {
    if let Some(r) = e["by"]["role"].as_str() {
        return r.to_string();
    }
    let who = e["by"]["who"].as_str().unwrap_or_default();
    if who.starts_with("the plan's Claude") {
        "plan"
    } else if who.starts_with("the Claude working on") {
        "task"
    } else if who.starts_with("the user") {
        "user"
    } else {
        "outside"
    }
    .to_string()
}

/// What `koda log` shows.
#[derive(Default)]
pub struct Filter {
    /// Entries at or after this time (ms since 1970).
    pub since: Option<u128>,
    pub subtask: Option<String>,
    /// A kind, or a family of them (`step` for step.added, step.status…).
    pub kinds: Vec<String>,
    /// user, plan, task, github, koda, outside, or a subtask (its task Claude).
    pub by: Option<String>,
    pub unhandled: bool,
}

impl Filter {
    pub fn keeps(&self, e: &Value) -> bool {
        if let Some(t) = self.since
            && e["at"].as_str().and_then(ms_of).is_none_or(|at| at < t)
        {
            return false;
        }
        if let Some(s) = &self.subtask
            && e["subtask"] != s.as_str()
        {
            return false;
        }
        let kind = e["kind"].as_str().unwrap_or_default();
        if !self.kinds.is_empty()
            && !self
                .kinds
                .iter()
                .any(|k| kind == k || kind.split('.').next() == Some(k.as_str()))
        {
            return false;
        }
        // `handled` entries are bookkeeping: shown only when asked for.
        if self.kinds.is_empty() && kind == HANDLED {
            return false;
        }
        if let Some(b) = &self.by {
            let role = role_of(e);
            if role != *b && !(role == "task" && e["by"]["subtask"] == b.as_str()) {
                return false;
            }
        }
        true
    }
}

/// `--since`: a date (2026-12-01), a time (2026-12-01T10:00), or how far
/// back (7d, 12h, 30m).
pub fn since(text: &str, now_ms: u128) -> Result<u128, String> {
    let back = |n: &str, unit: u128| {
        n.parse::<u128>()
            .ok()
            .map(|n| now_ms.saturating_sub(n * unit))
    };
    let t = text.trim();
    let found = if let Some(n) = t.strip_suffix('d') {
        back(n, 86_400_000)
    } else if let Some(n) = t.strip_suffix('h') {
        back(n, 3_600_000)
    } else if let Some(n) = t.strip_suffix('m') {
        back(n, 60_000)
    } else {
        ms_of(t)
    };
    found.ok_or_else(|| {
        format!(
            "--since takes a date (2026-12-01), a time (2026-12-01T10:00) or how far back (7d, 12h, 30m), not \"{text}\""
        )
    })
}

/// An ISO time (or date) as ms since 1970, UTC. GitHub's `…00Z` and
/// JavaScript's `…00.123Z` both read.
pub fn ms_of(t: &str) -> Option<u128> {
    let num = |s: &str| s.parse::<i64>().ok();
    let (date, time) = t.split_once('T').unwrap_or((t, ""));
    let mut d = date.split('-');
    let (y, m, day) = (num(d.next()?)?, num(d.next()?)?, num(d.next()?)?);
    if d.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&day) {
        return None;
    }
    let time = time.trim_end_matches('Z');
    let mut parts = time.split(':');
    let h = parts
        .next()
        .filter(|s| !s.is_empty())
        .map_or(Some(0), num)?;
    let min = parts.next().map_or(Some(0), num)?;
    let (s, ms) = match parts.next() {
        None => (0, 0),
        Some(sec) => {
            let (s, frac) = sec.split_once('.').unwrap_or((sec, "0"));
            let frac = format!("{frac:0<3}");
            (num(s)?, num(&frac[..3])?)
        }
    };
    // Days since 1970-01-01 (Howard Hinnant's days_from_civil).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let total = ((days * 86_400 + h * 3_600 + min * 60 + s) * 1000) + ms;
    u128::try_from(total).ok()
}

/// Entries for reading: `2026-12-10 02:10  decision  [subtask]  who:  text`,
/// with an id to mark it handled when it's for the planner and still open.
pub fn describe(entries: &[Value], open: &HashSet<String>) -> String {
    let mut out = String::new();
    for e in entries {
        let s = |k: &str| e[k].as_str().unwrap_or_default();
        let at = s("at").get(..16).unwrap_or(s("at")).replace('T', " ");
        let subtask = e["subtask"]
            .as_str()
            .map_or(String::new(), |t| format!("  [{t}]"));
        let who = e["by"]["who"].as_str().unwrap_or("someone");
        let id = s("id");
        let mark = if open.contains(id) {
            format!(" (open: {id})")
        } else {
            String::new()
        };
        let text = s("text").replace('\n', "\n    ");
        if is_event(e) {
            out.push_str(&format!("{at}  {}{subtask}  {who}: {text}\n", s("kind")));
        } else {
            out.push_str(&format!(
                "{at}  {}{subtask}  {who}{mark}:\n    {text}\n",
                s("kind")
            ));
        }
    }
    out
}

/// Ids of the open entries, for `describe`.
pub fn open_ids(all: &[Value]) -> HashSet<String> {
    unhandled(all)
        .iter()
        .filter_map(|e| e["id"].as_str().map(String::from))
        .collect()
}

// --- events from a graph change --------------------------------------------------

fn quoted(s: &str) -> String {
    format!("\"{s}\"")
}

/// A short form of a commit.
fn short_sha(c: &str) -> &str {
    if c.len() > 12 && c.chars().all(|x| x.is_ascii_hexdigit()) {
        &c[..7]
    } else {
        c
    }
}

/// The events a change of graph.json makes: one per subtask that changed
/// (its status, title, now line, steps and PRs together), one for arrows, one
/// for areas and one for series. Positions and layout aren't in graph.json.
pub fn graph_events(before: &Graph, after: &Graph) -> Vec<Event> {
    let mut out = Vec::new();
    let old = |id: &str| before.nodes.iter().find(|n| n.id == id);
    let title = |id: &str| {
        after
            .nodes
            .iter()
            .chain(&before.nodes)
            .find(|n| n.id == id)
            .map_or(id.to_string(), |n| n.title.clone())
    };
    let added: Vec<&str> = after
        .nodes
        .iter()
        .filter(|n| old(&n.id).is_none())
        .map(|n| n.id.as_str())
        .collect();
    let removed: Vec<&str> = before
        .nodes
        .iter()
        .filter(|n| !after.nodes.iter().any(|x| x.id == n.id))
        .map(|n| n.id.as_str())
        .collect();

    for n in &after.nodes {
        match old(&n.id) {
            None => {
                let mut text = format!("Added {}", quoted(&n.title));
                if n.status != "todo" {
                    text += &format!(" ({})", n.status);
                }
                let needs: Vec<String> = after
                    .edges
                    .iter()
                    .filter(|e| e.to == n.id)
                    .map(|e| quoted(&title(&e.from)))
                    .collect();
                if !needs.is_empty() {
                    text += &format!(", after {}", needs.join(", "));
                }
                if let Some(a) = after.areas.iter().find(|a| a.nodes.contains(&n.id)) {
                    text += &format!(", in the area {}", quoted(&a.title));
                }
                out.push(Event::new("subtask.added", Some(&n.id), text));
            }
            Some(was) => {
                if let Some(e) = node_event(was, n) {
                    out.push(e);
                }
            }
        }
    }
    for id in &removed {
        out.push(Event::new(
            "subtask.removed",
            Some(id),
            format!("Removed {}", quoted(&title(id))),
        ));
    }

    // Arrows touching a subtask just added or removed came with it.
    let came_with = |from: &str, to: &str| {
        [from, to]
            .iter()
            .any(|x| added.contains(x) || removed.contains(x))
    };
    let mut arrows = Vec::new();
    for e in &after.edges {
        if !before.edges.contains(e) && !came_with(&e.from, &e.to) {
            arrows.push(format!(
                "{} now needs {}",
                quoted(&title(&e.to)),
                quoted(&title(&e.from))
            ));
        }
    }
    let mut unlinked = Vec::new();
    for e in &before.edges {
        if !after.edges.contains(e) && !came_with(&e.from, &e.to) {
            unlinked.push(format!(
                "{} no longer needs {}",
                quoted(&title(&e.to)),
                quoted(&title(&e.from))
            ));
        }
    }
    if !arrows.is_empty() || !unlinked.is_empty() {
        let kind = if arrows.is_empty() {
            "needs.removed"
        } else {
            "needs.added"
        };
        arrows.extend(unlinked);
        out.push(Event::new(kind, None, arrows.join("; ")));
    }

    let moved = |id: &str| added.contains(&id) || removed.contains(&id);
    if let Some(e) = frames_event(
        "series",
        &before
            .groups
            .iter()
            .map(|g| (g.id.as_str(), g.title.as_str(), g.nodes.clone()))
            .collect::<Vec<_>>(),
        &after
            .groups
            .iter()
            .map(|g| (g.id.as_str(), g.title.as_str(), g.nodes.clone()))
            .collect::<Vec<_>>(),
        &|m: &str| !moved(m),
        &|m: &str| title(m),
    ) {
        out.push(e);
    }
    let members = |a: &crate::graph::Area| {
        a.nodes
            .iter()
            .cloned()
            .chain(a.groups.iter().map(|g| format!("group:{g}")))
            .chain(a.areas.iter().map(|x| format!("area:{x}")))
            .collect::<Vec<_>>()
    };
    let name = |m: &str| {
        if let Some(g) = m.strip_prefix("group:") {
            let t = after
                .groups
                .iter()
                .chain(&before.groups)
                .find(|x| x.id == g)
                .map_or(g, |x| x.title.as_str());
            format!("the series {}", quoted(t))
        } else if let Some(a) = m.strip_prefix("area:") {
            let t = after
                .areas
                .iter()
                .chain(&before.areas)
                .find(|x| x.id == a)
                .map_or(a, |x| x.title.as_str());
            format!("the area {}", quoted(t))
        } else {
            quoted(&title(m))
        }
    };
    if let Some(e) = frames_event(
        "area",
        &before
            .areas
            .iter()
            .map(|a| (a.id.as_str(), a.title.as_str(), members(a)))
            .collect::<Vec<_>>(),
        &after
            .areas
            .iter()
            .map(|a| (a.id.as_str(), a.title.as_str(), members(a)))
            .collect::<Vec<_>>(),
        &|m: &str| !moved(m),
        &name,
    ) {
        out.push(e);
    }
    out
}

type Frame<'a> = (&'a str, &'a str, Vec<String>);

/// How a frame is named as a member of another: areas hold `area:<id>`.
fn frame_key(word: &str, id: &str) -> String {
    if word == "area" {
        format!("area:{id}")
    } else {
        format!("group:{id}")
    }
}

/// One event for every change to areas (or series): added, removed, renamed,
/// what's in them. A member just added or removed as a subtask isn't news here.
fn frames_event(
    word: &str,
    before: &[Frame],
    after: &[Frame],
    news: &dyn Fn(&str) -> bool,
    name: &dyn Fn(&str) -> String,
) -> Option<Event> {
    let mut parts: Vec<(u8, String)> = Vec::new();
    // A frame added or removed takes its members with it, and its own place
    // in another frame isn't news either.
    let born: Vec<&Frame> = after
        .iter()
        .filter(|a| !before.iter().any(|b| b.0 == a.0))
        .collect();
    let gone: Vec<&Frame> = before
        .iter()
        .filter(|b| !after.iter().any(|a| a.0 == b.0))
        .collect();
    let came_or_went = |m: &str| {
        born.iter()
            .chain(&gone)
            .any(|f| f.2.iter().any(|x| x == m) || frame_key(word, f.0) == m)
    };
    let list = |ms: &[String]| {
        ms.iter()
            .filter(|m| news(m) && !came_or_went(m))
            .map(|m| name(m))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let held = |ms: &[String]| {
        ms.iter()
            .filter(|m| news(m))
            .map(|m| name(m))
            .collect::<Vec<_>>()
            .join(", ")
    };
    for (id, title, ms) in after {
        match before.iter().find(|b| b.0 == *id) {
            None => {
                let held = held(ms);
                parts.push((
                    0,
                    if held.is_empty() {
                        format!("{word} {} added", quoted(title))
                    } else {
                        format!("{word} {} added: {held}", quoted(title))
                    },
                ));
            }
            Some((_, was, old)) => {
                if was != title {
                    parts.push((
                        2,
                        format!("{word} {} renamed {}", quoted(was), quoted(title)),
                    ));
                }
                let inn: Vec<String> = ms.iter().filter(|m| !old.contains(m)).cloned().collect();
                let out: Vec<String> = old.iter().filter(|m| !ms.contains(m)).cloned().collect();
                if !list(&inn).is_empty() {
                    parts.push((3, format!("{} into {word} {}", list(&inn), quoted(title))));
                }
                if !list(&out).is_empty() {
                    parts.push((3, format!("{} out of {word} {}", list(&out), quoted(title))));
                }
                if inn.is_empty() && out.is_empty() && *old != *ms && ms.iter().all(|m| news(m)) {
                    parts.push((3, format!("{word} {} reordered", quoted(title))));
                }
            }
        }
    }
    for (_, title, _) in &gone {
        parts.push((1, format!("{word} {} removed", quoted(title))));
    }
    parts.sort_by_key(|p| p.0);
    let first = parts.iter().map(|p| p.0).min()?;
    let kind = match first {
        0 => "added",
        1 => "removed",
        2 => "renamed",
        _ => "changed",
    };
    let mut text = parts
        .into_iter()
        .map(|p| p.1)
        .collect::<Vec<_>>()
        .join("; ");
    if let Some(c) = text.get(..1) {
        text = c.to_uppercase() + &text[1..];
    }
    Some(Event::new(&format!("{word}.{kind}"), None, text))
}

/// One event for what changed on a subtask, its kind from the change that matters most.
fn node_event(was: &Node, n: &Node) -> Option<Event> {
    // (kind, text), most important first.
    let mut parts: Vec<(&str, String)> = Vec::new();
    if was.status != n.status {
        parts.push(("subtask.status", format!("{} → {}", was.status, n.status)));
    }
    if was.title != n.title {
        parts.push((
            "subtask.renamed",
            format!("renamed from {}", quoted(&was.title)),
        ));
    }
    // Steps, by position: added at the end, removed by title.
    for (i, st) in n.steps.iter().enumerate() {
        let at = i + 1;
        match was
            .steps
            .get(i)
            .filter(|_| was.steps.len() <= n.steps.len())
        {
            None => {
                let mut t = format!("step {at} added: {}", quoted(&st.title));
                if st.status != "todo" {
                    t += &format!(" ({})", st.status);
                }
                parts.push(("step.added", t));
            }
            Some(old) => {
                let new_commits: Vec<&str> = st
                    .commits
                    .iter()
                    .filter(|c| !old.commits.contains(c))
                    .map(|c| short_sha(c))
                    .collect();
                if old.status != st.status || old.blocked_on != st.blocked_on {
                    let mut t = format!("step {at} {} {}", quoted(&st.title), st.status);
                    if let Some(b) = &st.blocked_on {
                        t += &format!(" (waiting on {b})");
                    }
                    if !new_commits.is_empty() {
                        t += &format!(", {}", new_commits.join(", "));
                    }
                    parts.push(("step.status", t));
                } else if !new_commits.is_empty() {
                    parts.push((
                        "step.commit",
                        format!(
                            "step {at} {}: {}",
                            quoted(&st.title),
                            new_commits.join(", ")
                        ),
                    ));
                }
                if old.title != st.title {
                    parts.push((
                        "step.renamed",
                        format!("step {at} renamed {}", quoted(&st.title)),
                    ));
                }
            }
        }
    }
    if was.steps.len() > n.steps.len() {
        for st in &was.steps {
            if !n.steps.iter().any(|x| x.title == st.title) {
                parts.push((
                    "step.removed",
                    format!("step {} removed", quoted(&st.title)),
                ));
            }
        }
    }
    // PRs likewise.
    let name = |pr: &crate::graph::PlannedPr| match pr.number {
        Some(x) => format!("{}#{x}", pr.repo),
        None => format!("{} {}", pr.repo, quoted(&pr.title)),
    };
    for (i, pr) in n.prs.iter().enumerate() {
        let at = i + 1;
        match was.prs.get(i).filter(|_| was.prs.len() <= n.prs.len()) {
            None => parts.push((
                "pr.added",
                format!(
                    "PR {at} added: {}{} {}",
                    pr.repo,
                    pr.number.map_or(String::new(), |x| format!("#{x}")),
                    quoted(&pr.title)
                ),
            )),
            Some(old) => {
                if old.number != pr.number {
                    parts.push((
                        "pr.number",
                        match pr.number {
                            Some(_) => format!("PR {at} is {} ({})", name(pr), quoted(&pr.title)),
                            None => format!("PR {at} has no number now"),
                        },
                    ));
                }
                if old.worktree != pr.worktree {
                    parts.push((
                        "pr.worktree",
                        match &pr.worktree {
                            Some(w) => format!("PR {at}'s worktree: {w}"),
                            None => format!("PR {at}'s worktree cleared"),
                        },
                    ));
                }
                if old.title != pr.title {
                    parts.push((
                        "pr.renamed",
                        format!("PR {at} renamed {}", quoted(&pr.title)),
                    ));
                }
            }
        }
    }
    if was.prs.len() > n.prs.len() {
        for pr in &was.prs {
            if !n.prs.contains(pr) {
                parts.push(("pr.removed", format!("PR {} removed", name(pr))));
            }
        }
    }
    if was.now != n.now {
        parts.push((
            "now",
            match &n.now {
                Some(t) => format!("now: {t}"),
                None => "now line cleared".to_string(),
            },
        ));
    }
    let kind = parts.first()?.0;
    let text = parts
        .into_iter()
        .map(|p| p.1)
        .collect::<Vec<_>>()
        .join("; ");
    Some(Event::new(
        kind,
        Some(&n.id),
        format!("{}: {text}", quoted(&n.title)),
    ))
}

/// The first line of a text, cut to about `max` characters.
pub fn first_line(text: &str, max: usize) -> String {
    let line = text.trim().lines().next().unwrap_or_default().trim();
    if line.chars().count() <= max {
        let more = text.trim().lines().count() > 1;
        return format!("{line}{}", if more { " …" } else { "" });
    }
    let cut: String = line.chars().take(max).collect();
    let cut = cut.rsplit_once(' ').map_or(cut.as_str(), |c| c.0);
    format!("{cut} …")
}

// --- GitHub ------------------------------------------------------------------------

/// Where the PR states the journal last recorded are kept, so a poll that
/// finds nothing new records nothing.
pub const GITHUB_SEEN: &str = ".claude/github-seen.json";

/// What the app's GitHub polling found for one of the plan's PRs.
#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct PrSeen {
    pub repo: String,
    pub number: u64,
    pub title: String,
    /// open, approved, changes_requested, merged or closed.
    pub state: String,
    pub subtask: Option<String>,
    // What the CLI shows besides (crate::prs), when the app knows it.
    #[serde(default)]
    pub draft: Option<bool>,
    /// GitHub's: APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED.
    #[serde(default, rename = "reviewDecision")]
    pub review_decision: Option<String>,
    /// The head commit's combined CI state: SUCCESS, FAILURE, PENDING…
    #[serde(default)]
    pub ci: Option<String>,
    /// Review threads not resolved, when the app fetched them.
    #[serde(default)]
    pub unresolved: Option<u32>,
    /// MERGEABLE, CONFLICTING or UNKNOWN.
    #[serde(default)]
    pub mergeable: Option<String>,
    /// Its last commit, in full.
    #[serde(default)]
    pub head: Option<String>,
    /// When the app fetched it (ISO).
    #[serde(default, rename = "fetchedAt")]
    pub fetched_at: Option<String>,
}

pub const PR_STATES: [&str; 5] = ["open", "approved", "changes_requested", "merged", "closed"];

/// The events for PR states that changed since `seen`, which is brought up to
/// date. Without `seen` (the first look), it's only filled in: what PRs were
/// like before isn't news. Nor is a PR seen for the first time already merged
/// or closed: the app looks up a plan's PRs it doesn't follow only once the
/// plan is opened, so they often come after the first look.
pub fn github_events(
    seen: &mut Option<serde_json::Map<String, Value>>,
    prs: &[PrSeen],
) -> Vec<Event> {
    let first = seen.is_none();
    let map = seen.get_or_insert_with(Default::default);
    let mut out = Vec::new();
    for pr in prs.iter().filter(|p| PR_STATES.contains(&p.state.as_str())) {
        let key = format!("{}#{}", pr.repo, pr.number);
        let was = map.get(&key).and_then(Value::as_str).map(String::from);
        if was.as_deref() == Some(pr.state.as_str()) {
            continue;
        }
        map.insert(key.clone(), json!(pr.state));
        if first {
            continue;
        }
        let open = |s: &str| matches!(s, "open" | "approved" | "changes_requested");
        let what = match (was.as_deref(), pr.state.as_str()) {
            (None, s) if open(s) => Some(("opened", "opened")),
            (None, _) => None,
            (Some("merged" | "closed"), s) if open(s) => Some(("reopened", "reopened")),
            // A review dismissed or a new push: back to open isn't news.
            (_, "open") => None,
            (_, "approved") => Some(("approved", "approved")),
            (_, "changes_requested") => Some(("changes_requested", "changes requested")),
            (_, "merged") => Some(("merged", "merged")),
            (_, "closed") => Some(("closed", "closed without merging")),
            _ => None,
        };
        if let Some((kind, words)) = what {
            out.push(
                Event::new(
                    &format!("github.{kind}"),
                    pr.subtask.as_deref(),
                    format!("{key} {words}: {}", quoted(&pr.title)),
                )
                .with(json!({ "pr": key, "state": pr.state })),
            );
        }
    }
    out
}

/// Record what the app's GitHub polling found: only what changed since it last looked.
/// Their whole state is kept too, for the CLI (crate::prs).
pub fn record_github(p: &Plan, prs: &[PrSeen]) -> Result<usize, String> {
    let lock = p.lock()?;
    crate::prs::remember(p, prs)?;
    let mut seen = p
        .read(GITHUB_SEEN)?
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.as_object().cloned());
    let before = seen.clone();
    let events = github_events(&mut seen, prs);
    if seen != before {
        let _ = std::fs::create_dir_all(p.dir.join(".claude"));
        let text = serde_json::to_string_pretty(&Value::Object(seen.unwrap_or_default()))
            .unwrap_or_default();
        p.write(GITHUB_SEEN, &format!("{text}\n"))?;
    }
    drop(lock);
    let n = events.len();
    record(p, &By::github(), events);
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graph::parse_graph;

    fn plan() -> Plan {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("koda-journal-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Plan {
            id: "t".into(),
            dir,
        }
    }

    fn task(id: &str) -> By {
        By::from(&Sender {
            who: format!("the Claude working on \"{id}\""),
            reply_to: Some(id.into()),
            session: Some("s1".into()),
            target: Some(Target::Subtask(id.into())),
            assistant: false,
        })
    }

    fn planner() -> By {
        By::from(&Sender {
            who: "the plan's Claude".into(),
            reply_to: Some("plan".into()),
            session: Some("p1".into()),
            target: Some(Target::Plan),
            assistant: false,
        })
    }

    #[test]
    fn writes_for_the_planner_until_handled() {
        let p = plan();
        let me = task("search");
        let a = for_planner(
            &p,
            &me,
            "decision",
            Some("search"),
            "  Use FTS5.\nNot embeddings. ",
        )
        .unwrap();
        let b = for_planner(&p, &me, "question", None, "Which index?").unwrap();
        assert!(
            for_planner(&p, &me, "progress", None, "x")
                .unwrap_err()
                .contains("--now")
        );
        assert!(for_planner(&p, &me, "shout", None, "x").is_err());
        assert!(for_planner(&p, &me, "note", None, " ").is_err());
        let all = entries(&p).unwrap();
        assert_eq!(all[0]["text"], "Use FTS5.\nNot embeddings.");
        assert_eq!(all[0]["by"]["role"], "task");
        assert_eq!(all[0]["by"]["subtask"], "search");
        assert_eq!(all[0]["by"]["session"], "s1");
        assert_eq!(unhandled(&all).len(), 2);
        let text = describe(&all, &open_ids(&all));
        assert!(
            text.contains(&format!("decision  [search]  the Claude working on \"search\" (open: {a}):\n    Use FTS5.\n    Not embeddings.\n")),
            "{text}"
        );

        assert!(mark_handled(&p, &planner(), &["nope".into()]).is_err());
        assert_eq!(
            mark_handled(&p, &planner(), &[a.clone(), a.clone()]).unwrap(),
            1
        );
        assert_eq!(
            mark_handled(&p, &planner(), std::slice::from_ref(&a)).unwrap(),
            0
        );
        let all = entries(&p).unwrap();
        assert_eq!(unhandled(&all).len(), 1);
        assert_eq!(unhandled(&all)[0]["id"], b.as_str());
        // The handled entry is bookkeeping: not shown unless asked for.
        assert!(!Filter::default().keeps(all.last().unwrap()));
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn takes_ids_in_one_argument() {
        let p = plan();
        let me = task("search");
        let ids: Vec<String> = (0..3)
            .map(|i| for_planner(&p, &me, "note", None, &format!("n{i}")).unwrap())
            .collect();
        assert!(mark_handled(&p, &planner(), &[" , ".into()]).is_err());
        // One unknown among them refuses them all.
        assert!(
            mark_handled(&p, &planner(), &[format!("{} nope", ids[0])])
                .unwrap_err()
                .contains("\"nope\"")
        );
        assert_eq!(
            mark_handled(&p, &planner(), &[format!(" {}  {},", ids[0], ids[1])]).unwrap(),
            2
        );
        assert_eq!(
            mark_handled(&p, &planner(), &[format!("{},{}", ids[1], ids[2])]).unwrap(),
            1
        );
        assert!(unhandled(&entries(&p).unwrap()).is_empty());
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn old_entries_can_be_marked_handled() {
        // An older koda writes entries without `for`: they're listed as open
        // until a tidy, and marking one handled closes it right away.
        let p = plan();
        let old = json!({ "id": "o1", "at": "2026-12-13T18:45:03.008Z", "by": { "who": "the Claude working on \"x\"" }, "kind": "decision", "subtask": "x", "text": "Old shape." });
        append(&p, &[old]).unwrap();
        let b = for_planner(&p, &task("x"), "note", None, "New shape.").unwrap();
        assert_eq!(unhandled(&entries(&p).unwrap()).len(), 2);
        assert_eq!(mark_handled(&p, &planner(), &["o1".into()]).unwrap(), 1);
        let left = unhandled(&entries(&p).unwrap());
        assert_eq!(left.len(), 1);
        assert_eq!(left[0]["id"], b.as_str());
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn old_entries_are_handled_by_a_later_tidy() {
        let old = |kind: &str, text: &str| json!({ "id": text, "at": "2026-12-01T00:00:00.000Z", "by": { "who": "the plan's Claude" }, "kind": kind, "text": text });
        let all = vec![
            old("progress", "before"),
            old("tidy", "tidied"),
            old("decision", "after"),
            old("progress", "also after"),
        ];
        let ids: Vec<String> = unhandled(&all)
            .iter()
            .map(|e| e["id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(ids, ["after", "also after"]);
        assert_eq!(role_of(&all[0]), "plan");
        assert!(!is_event(&all[0]) && !is_event(&all[1]));
    }

    fn graph(text: &str) -> Graph {
        parse_graph(text).unwrap()
    }

    const BASE: &str = r#"{"version":1,"nodes":[
        {"id":"a","title":"Alpha","status":"in_progress","prs":[],"steps":[{"title":"Build","status":"in_progress"}]},
        {"id":"b","title":"Beta","status":"todo","prs":[{"repo":"o/r","title":"API"}]}
      ],"edges":[{"from":"a","to":"b"}],
      "areas":[{"id":"core","title":"Core","nodes":["a","b"]}]}"#;

    fn change(f: impl FnOnce(&mut Graph)) -> Vec<Event> {
        let before = graph(BASE);
        let mut after = before.clone();
        f(&mut after);
        let after = parse_graph(&crate::graph::to_text(&after)).unwrap();
        graph_events(&before, &after)
    }

    #[test]
    fn one_event_per_change() {
        let none = change(|_| {});
        assert!(none.is_empty());

        let e = change(|g| {
            crate::plan::update_subtask(
                g,
                "a",
                crate::plan::NodeFields {
                    status: Some("in_review".into()),
                    now: Some("Waiting on review".into()),
                    ..Default::default()
                },
            )
            .unwrap()
        });
        assert_eq!(e.len(), 1, "{e:?}");
        assert_eq!(e[0].kind, "subtask.status");
        assert_eq!(e[0].subtask.as_deref(), Some("a"));
        assert_eq!(
            e[0].text,
            "\"Alpha\": in_progress → in_review; now: Waiting on review"
        );

        let e = change(|g| {
            crate::plan::update_step(
                g,
                "a",
                1,
                Some("done".into()),
                None,
                None,
                &["0123456789abcdef0123".into()],
            )
            .unwrap()
        });
        assert_eq!(e.len(), 1);
        assert_eq!(e[0].kind, "step.status");
        assert_eq!(e[0].text, "\"Alpha\": step 1 \"Build\" done, 0123456");

        let e = change(|g| {
            crate::plan::update_step(g, "a", 1, None, None, None, &["abc1234".into()]).unwrap()
        });
        assert_eq!(
            (e[0].kind.as_str(), e[0].text.as_str()),
            ("step.commit", "\"Alpha\": step 1 \"Build\": abc1234")
        );

        let e = change(|g| crate::plan::update_pr(g, "b", 1, None, Some(42), None).unwrap());
        assert_eq!(
            (e[0].kind.as_str(), e[0].text.as_str()),
            ("pr.number", "\"Beta\": PR 1 is o/r#42 (\"API\")")
        );

        let e = change(|g| {
            crate::plan::update_subtask(
                g,
                "b",
                crate::plan::NodeFields {
                    title: Some("Bee".into()),
                    ..Default::default()
                },
            )
            .unwrap()
        });
        assert_eq!(
            (e[0].kind.as_str(), e[0].text.as_str()),
            ("subtask.renamed", "\"Bee\": renamed from \"Beta\"")
        );

        let e = change(|g| {
            crate::plan::update_subtask(
                g,
                "a",
                crate::plan::NodeFields {
                    now: Some(String::new()),
                    ..Default::default()
                },
            )
            .unwrap()
        });
        assert_eq!(e.len(), 0, "no now line to clear");
    }

    #[test]
    fn adding_and_removing_bring_their_arrows_and_areas() {
        let e = change(|g| {
            let id = crate::plan::add_subtask(
                g,
                None,
                crate::plan::NodeFields {
                    title: Some("Gamma".into()),
                    ..Default::default()
                },
                &["a".into()],
            )
            .unwrap();
            g.areas[0].nodes.push(id);
        });
        assert_eq!(e.len(), 1, "{e:?}");
        assert_eq!(e[0].kind, "subtask.added");
        assert_eq!(
            e[0].text,
            "Added \"Gamma\", after \"Alpha\", in the area \"Core\""
        );

        let e = change(|g| crate::plan::remove_subtask(g, "b").unwrap());
        assert_eq!(e.len(), 1, "{e:?}");
        assert_eq!(
            (e[0].kind.as_str(), e[0].text.as_str()),
            ("subtask.removed", "Removed \"Beta\"")
        );

        let e = change(|g| crate::plan::unlink(g, "a", "b").unwrap());
        assert_eq!(
            (e[0].kind.as_str(), e[0].text.as_str()),
            ("needs.removed", "\"Beta\" no longer needs \"Alpha\"")
        );
    }

    #[test]
    fn areas_and_series_changes() {
        let e = change(|g| {
            crate::plan::add_area(
                g,
                "Inner",
                None,
                &[(crate::plan::Kind::Node, "b".into())],
                None,
            )
            .unwrap();
        });
        assert_eq!(e.len(), 1, "{e:?}");
        assert_eq!(e[0].kind, "area.added");
        assert_eq!(e[0].text, "Area \"Inner\" added: \"Beta\"");
        let e = change(|g| crate::plan::remove_area(g, "core").unwrap());
        assert_eq!(
            (e[0].kind.as_str(), e[0].text.as_str()),
            ("area.removed", "Area \"Core\" removed")
        );

        let e = change(|g| g.areas[0].title = "Centre".into());
        assert_eq!(
            (e[0].kind.as_str(), e[0].text.as_str()),
            ("area.renamed", "Area \"Core\" renamed \"Centre\"")
        );

        let e = change(|g| {
            g.groups.push(crate::graph::Group {
                id: "s".into(),
                title: "Series".into(),
                nodes: vec!["a".into(), "b".into()],
            });
            g.areas[0].nodes.clear();
            g.areas[0].groups.push("s".into());
        });
        let kinds: Vec<&str> = e.iter().map(|e| e.kind.as_str()).collect();
        assert_eq!(kinds, ["series.added", "area.changed"], "{e:?}");
    }

    #[test]
    fn records_a_graph_change_as_who_made_it() {
        let p = plan();
        p.write("graph.json", &crate::graph::to_text(&graph(BASE)))
            .unwrap();
        p.change_graph_as(&task("a"), |g| {
            crate::plan::update_subtask(
                g,
                "a",
                crate::plan::NodeFields {
                    now: Some("Tests".into()),
                    ..Default::default()
                },
            )
        })
        .unwrap();
        let all = entries(&p).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0]["kind"], "now");
        assert_eq!(all[0]["by"]["role"], "task");
        assert_eq!(all[0]["text"], "\"Alpha\": now: Tests");
        assert!(is_event(&all[0]));
        assert_eq!(p.graph().unwrap().nodes[0].now.as_deref(), Some("Tests"));
        // Done clears it.
        p.change_graph_as(&planner(), |g| {
            crate::plan::update_subtask(
                g,
                "a",
                crate::plan::NodeFields {
                    status: Some("done".into()),
                    ..Default::default()
                },
            )
        })
        .unwrap();
        assert_eq!(p.graph().unwrap().nodes[0].now, None);
        assert_eq!(
            entries(&p).unwrap()[1]["text"],
            "\"Alpha\": in_progress → done; now line cleared"
        );
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn now_lines_are_one_short_line() {
        assert_eq!(
            crate::plan::now_line("  Writing tests "),
            Ok(Some("Writing tests".into()))
        );
        assert_eq!(crate::plan::now_line(" "), Ok(None));
        assert!(crate::plan::now_line("a\nb").is_err());
        assert!(crate::plan::now_line(&"x".repeat(141)).is_err());
    }

    fn pr(n: u64, state: &str) -> PrSeen {
        PrSeen {
            repo: "o/r".into(),
            number: n,
            title: "API".into(),
            state: state.into(),
            subtask: Some("b".into()),
            ..Default::default()
        }
    }

    #[test]
    fn github_changes_are_recorded_once() {
        let mut seen = None;
        // The first look only fills in what's there.
        assert!(github_events(&mut seen, &[pr(1, "open"), pr(2, "merged")]).is_empty());
        assert!(github_events(&mut seen, &[pr(1, "open"), pr(2, "merged")]).is_empty());
        let e = github_events(
            &mut seen,
            &[pr(1, "approved"), pr(2, "merged"), pr(3, "open")],
        );
        let got: Vec<(&str, &str)> = e
            .iter()
            .map(|e| (e.kind.as_str(), e.text.as_str()))
            .collect();
        assert_eq!(
            got,
            [
                ("github.approved", "o/r#1 approved: \"API\""),
                ("github.opened", "o/r#3 opened: \"API\"")
            ]
        );
        assert_eq!(e[0].subtask.as_deref(), Some("b"));
        assert!(github_events(&mut seen, &[pr(1, "approved")]).is_empty());
        // Back to open (a review dismissed) isn't news; approved again is.
        assert!(github_events(&mut seen, &[pr(1, "open")]).is_empty());
        assert_eq!(
            github_events(&mut seen, &[pr(1, "approved")])[0].kind,
            "github.approved"
        );
        assert_eq!(
            github_events(&mut seen, &[pr(1, "changes_requested")])[0].kind,
            "github.changes_requested"
        );
        assert_eq!(
            github_events(&mut seen, &[pr(1, "merged")])[0].kind,
            "github.merged"
        );
        assert!(github_events(&mut seen, &[pr(1, "unknown")]).is_empty());
        // PRs seen for the first time already merged or closed (looked up once
        // their plan is opened, or added later) are only filled in.
        assert!(github_events(&mut seen, &[pr(4, "merged"), pr(5, "closed")]).is_empty());
        let s = seen.as_ref().unwrap();
        assert_eq!(s["o/r#4"], "merged");
        assert_eq!(s["o/r#5"], "closed");
        assert_eq!(
            github_events(&mut seen, &[pr(5, "open")])[0].kind,
            "github.reopened"
        );

        let p = plan();
        assert_eq!(record_github(&p, &[pr(1, "open")]).unwrap(), 0);
        assert_eq!(record_github(&p, &[pr(1, "closed")]).unwrap(), 1);
        assert_eq!(record_github(&p, &[pr(1, "closed")]).unwrap(), 0);
        let all = entries(&p).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0]["by"]["role"], "github");
        assert_eq!(all[0]["kind"], "github.closed");
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn filters_what_it_reads() {
        let e = |kind: &str, subtask: Option<&str>, role: &str, at: &str| json!({ "kind": kind, "subtask": subtask, "at": at, "by": { "role": role, "subtask": subtask } });
        let step = e("step.status", Some("a"), "task", "2026-12-10T10:00:00.000Z");
        let gh = e("github.merged", Some("b"), "github", "2026-12-12T10:00:00Z");
        let kinds = |k: &[&str]| Filter {
            kinds: k.iter().map(|s| s.to_string()).collect(),
            ..Default::default()
        };
        assert!(kinds(&["step"]).keeps(&step) && !kinds(&["step"]).keeps(&gh));
        assert!(kinds(&["step.status"]).keeps(&step) && !kinds(&["st"]).keeps(&step));
        let by = |b: &str| Filter {
            by: Some(b.into()),
            ..Default::default()
        };
        assert!(by("task").keeps(&step) && by("a").keeps(&step) && !by("b").keeps(&step));
        assert!(by("github").keeps(&gh) && !by("user").keeps(&gh));
        let since = Filter {
            since: ms_of("2026-12-11"),
            ..Default::default()
        };
        assert!(!since.keeps(&step) && since.keeps(&gh));
        let sub = Filter {
            subtask: Some("b".into()),
            ..Default::default()
        };
        assert!(sub.keeps(&gh) && !sub.keeps(&step));
    }

    #[test]
    fn reads_times() {
        assert_eq!(ms_of("1970-01-01"), Some(0));
        assert_eq!(ms_of("1970-01-02T00:00:01Z"), Some(86_401_000));
        assert_eq!(
            ms_of("2026-12-13T10:00:00Z"),
            ms_of("2026-12-13T10:00:00.000Z")
        );
        assert_eq!(
            ms_of("2026-12-13T10:00:00.5Z").unwrap() - ms_of("2026-12-13T10:00").unwrap(),
            500
        );
        let now = ms_of(&crate::plan::iso_now()).unwrap();
        let t = ms_of(&crate::plan::iso_at(std::time::SystemTime::now())).unwrap();
        assert!(t >= now);
        assert_eq!(since("7d", now), Ok(now - 7 * 86_400_000));
        assert_eq!(since("12h", now), Ok(now - 12 * 3_600_000));
        assert_eq!(since("2026-12-01", now), Ok(ms_of("2026-12-01").unwrap()));
        assert!(since("soon", now).is_err());
        assert_eq!(ms_of("2026-13-01"), None);
    }

    #[test]
    fn first_lines() {
        assert_eq!(first_line("Hello\nmore", 100), "Hello …");
        assert_eq!(first_line("one two three", 8), "one two …");
        assert_eq!(first_line("short", 100), "short");
    }
}
