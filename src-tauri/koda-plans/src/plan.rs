//! A plan's folder, and the changes the `koda` CLI makes to it.
//!
//! The app and any number of `koda` processes write the same files, at once.
//! So a change holds the plan's lock from reading the file to writing it
//! ([`Plan::lock`]; the app, which changes them in its web view, swaps
//! instead: [`Plan::swap`]), and replaces the file in one step (a temp file,
//! then a rename), so a reader never sees half of it. A graph change is refused while graph.json doesn't read, so a
//! broken file is fixed rather than overwritten.

use std::fs::TryLockError;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

use crate::files;
use crate::graph::{self, Area, Edge, Graph, Node, PlannedPr, Step};
use crate::journal::{self, By};

/// Plans under a data folder.
pub struct Plans {
    pub root: PathBuf,
}

impl Plans {
    pub fn at(data_dir: impl Into<PathBuf>) -> Plans {
        Plans {
            root: data_dir.into().join("stories"),
        }
    }

    /// A plan that exists.
    pub fn open(&self, id: &str) -> Result<Plan, String> {
        if !valid_id(id) {
            return Err(format!("\"{id}\" isn't a plan id"));
        }
        let dir = self.root.join(id);
        if !dir.join("story.json").is_file() && !dir.join("graph.json").is_file() {
            return Err(format!(
                "There's no plan \"{id}\" in {}",
                self.root.display()
            ));
        }
        let plan = Plan { id: id.into(), dir };
        // An older plan moves to subtask folders the first time anything opens it.
        if let Err(e) = crate::subtasks::migrate(&plan) {
            eprintln!("Plan {id}: {e}");
        }
        Ok(plan)
    }

    /// Make a new plan with the app's files and empty templates.
    pub fn create(&self, story: Map<String, Value>) -> Result<Plan, String> {
        let id = loop {
            let id = random_id()?;
            if !self.root.join(&id).exists() {
                break id;
            }
        };
        let dir = self.root.join(&id);
        std::fs::create_dir_all(dir.join(".claude")).map_err(|e| e.to_string())?;
        let plan = Plan { id, dir };
        plan.write("CLAUDE.md", files::CLAUDE_MD)?;
        plan.write("graph.schema.json", files::GRAPH_SCHEMA)?;
        plan.write(".claude/app-files-version", files::version())?;
        plan.write(crate::subtasks::LAYOUT_FILE, crate::subtasks::LAYOUT)?;
        plan.write("story.json", &json_text(&Value::Object(story)))?;
        plan.write("graph.json", &graph::to_text(&Graph::default()))?;
        plan.write("plan.md", "# Plan\n")?;
        plan.write("memory.md", files::MEMORY_TEMPLATE)?;
        plan.write("layout.json", &json_text(&json!({ "positions": {} })))?;
        plan.write("sessions.json", "[]\n")?;
        Ok(plan)
    }

    /// Every plan, as (id, story.json).
    pub fn list(&self) -> Vec<(String, Map<String, Value>)> {
        let mut out: Vec<(String, Map<String, Value>, SystemTime)> = std::fs::read_dir(&self.root)
            .map(|d| {
                d.flatten()
                    .filter_map(|e| {
                        let id = e.file_name().to_string_lossy().into_owned();
                        let plan = self.open(&id).ok()?;
                        let changed = std::fs::metadata(plan.dir.join("graph.json"))
                            .and_then(|m| m.modified())
                            .unwrap_or(UNIX_EPOCH);
                        Some((id, plan.story().unwrap_or_default(), changed))
                    })
                    .collect()
            })
            .unwrap_or_default();
        out.sort_by_key(|p| std::cmp::Reverse(p.2));
        out.into_iter().map(|(id, s, _)| (id, s)).collect()
    }

    /// The plan a path is in, if it's inside one (a plan's Claude runs in its folder).
    pub fn containing(&self, path: &Path) -> Option<Plan> {
        let rest = path.strip_prefix(&self.root).ok()?;
        let id = rest.components().next()?.as_os_str().to_str()?;
        self.open(id).ok()
    }
}

/// A plan's folder name: lowercase letters and digits.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 32
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

fn random_id() -> Result<String, String> {
    let mut bytes = [0u8; 8];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut bytes))
        .map_err(|e| format!("couldn't make an id: {e}"))?;
    const ABC: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    Ok(bytes
        .iter()
        .map(|b| ABC[*b as usize % ABC.len()] as char)
        .collect())
}

fn json_text(v: &Value) -> String {
    let mut s = serde_json::to_string_pretty(v).expect("JSON serializes");
    s.push('\n');
    s
}

pub struct Plan {
    pub id: String,
    pub dir: PathBuf,
}

/// Locked while a plan's files are changed. It stays, empty: removing it would
/// let two holders lock two different files.
const LOCK_FILE: &str = ".koda-lock";

/// How long to wait for others' changes, which take milliseconds each.
const LOCK_WAIT: Duration = Duration::from_secs(5);

/// The plan is this process's to change until this is dropped ([`Plan::lock`]).
pub struct PlanLock {
    _file: std::fs::File,
}

impl Plan {
    pub fn read(&self, file: &str) -> Result<Option<String>, String> {
        match std::fs::read_to_string(self.dir.join(file)) {
            Ok(s) => Ok(Some(s)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("couldn't read {file}: {e}")),
        }
    }

    /// Replace a file in one step. To change what a file says, hold
    /// [`Plan::lock`] from reading it to writing it.
    pub fn write(&self, file: &str, text: &str) -> Result<(), String> {
        // A temp file of its own, so two writers never rename each other's.
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let path = self.dir.join(file);
        let tmp = path.with_file_name(format!(
            ".{}.koda-tmp-{}-{}",
            path.file_name().unwrap().to_string_lossy(),
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::write(&tmp, text)
            .and_then(|_| std::fs::rename(&tmp, &path))
            .map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                format!("couldn't write {file}: {e}")
            })
    }

    /// Hold the plan while a file is read, changed and written, so changes
    /// made at once (by the app and any number of `koda` processes) all land.
    /// Released when dropped, or by the system when the process dies. Not for
    /// taking twice: a holder that calls something that locks waits for itself.
    pub fn lock(&self) -> Result<PlanLock, String> {
        self.lock_within(LOCK_WAIT)
    }

    fn lock_within(&self, wait: Duration) -> Result<PlanLock, String> {
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(self.dir.join(LOCK_FILE))
            .map_err(|e| format!("couldn't lock the plan: {e}"))?;
        let since = Instant::now();
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(PlanLock { _file: file }),
                Err(TryLockError::WouldBlock) if since.elapsed() < wait => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(TryLockError::WouldBlock) => {
                    return Err(
                        "something else has been changing the plan for a while; nothing was changed. Try again."
                            .into(),
                    );
                }
                Err(TryLockError::Error(e)) => return Err(format!("couldn't lock the plan: {e}")),
            }
        }
    }

    /// Replace a file only if it still says `was` (None: it isn't there), for
    /// the app, which reads and changes it outside the lock. False when
    /// someone else changed it meanwhile: read it again, and change that.
    pub fn swap(&self, file: &str, was: Option<&str>, text: &str) -> Result<bool, String> {
        let _lock = self.lock()?;
        if self.read(file)?.as_deref() != was {
            return Ok(false);
        }
        self.write(file, text)?;
        Ok(true)
    }

    /// A JSON object file, to change and write back. One that doesn't read is
    /// an error, not an empty object that would replace it.
    fn object_to_change(&self, file: &str) -> Result<Map<String, Value>, String> {
        let text = self.read(file)?.unwrap_or_default();
        if text.trim().is_empty() {
            return Ok(Map::new());
        }
        serde_json::from_str(&text)
            .map_err(|e| format!("{file} doesn't read ({e}); nothing was changed."))
    }

    pub fn story(&self) -> Result<Map<String, Value>, String> {
        Ok(self
            .read("story.json")?
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default())
    }

    /// Change story.json, keeping fields it doesn't touch.
    pub fn change_story(&self, f: impl FnOnce(&mut Map<String, Value>)) -> Result<(), String> {
        let _lock = self.lock()?;
        let mut story = self.object_to_change("story.json")?;
        f(&mut story);
        self.write("story.json", &json_text(&Value::Object(story)))
    }

    pub fn graph(&self) -> Result<Graph, String> {
        match self.read("graph.json")? {
            None => Ok(Graph::default()),
            Some(text) => graph::parse_graph(&text),
        }
    }

    /// Change graph.json, checking the result reads like any graph.json.
    /// Nothing goes in the journal: a change someone makes goes through
    /// `change_graph_as`.
    pub fn change_graph<T>(
        &self,
        f: impl FnOnce(&mut Graph) -> Result<T, String>,
    ) -> Result<T, String> {
        self.change_graph_quietly(f).map(|(out, _, _)| out)
    }

    /// Change graph.json as `by`, and record in the journal what changed.
    pub fn change_graph_as<T>(
        &self,
        by: &By,
        f: impl FnOnce(&mut Graph) -> Result<T, String>,
    ) -> Result<T, String> {
        let (out, before, after) = self.change_graph_quietly(f)?;
        journal::record(self, by, journal::graph_events(&before, &after));
        Ok(out)
    }

    /// [`Plan::swap`] for graph.json, checked and recorded as `by`'s change.
    pub fn swap_graph_as(&self, by: &By, was: Option<&str>, text: &str) -> Result<bool, String> {
        let next = graph::parse_graph(text)?;
        let (_, before, after) = {
            let lock = self.lock()?;
            if self.read("graph.json")?.as_deref() != was {
                return Ok(false);
            }
            self.change_graph_holding(&lock, |g| {
                *g = next;
                Ok(())
            })?
        };
        journal::record(self, by, journal::graph_events(&before, &after));
        Ok(true)
    }

    /// Change graph.json; the graph before and after.
    pub fn change_graph_quietly<T>(
        &self,
        f: impl FnOnce(&mut Graph) -> Result<T, String>,
    ) -> Result<(T, Graph, Graph), String> {
        self.change_graph_holding(&self.lock()?, f)
    }

    fn change_graph_holding<T>(
        &self,
        _lock: &PlanLock,
        f: impl FnOnce(&mut Graph) -> Result<T, String>,
    ) -> Result<(T, Graph, Graph), String> {
        let mut g = self
            .graph()
            .map_err(|e| format!("{e}\nFix graph.json first; nothing was changed."))?;
        // Specs from before subtask folders move to spec.md before graph.json is written without them.
        crate::subtasks::move_specs(self, &g)?;
        let before = g.clone();
        let out = f(&mut g)?;
        let text = graph::to_text(&g);
        let after = graph::parse_graph(&text)?;
        self.write("graph.json", &text)?;
        Ok((out, before, after))
    }
}

// --- graph changes ---------------------------------------------------------------

fn find<'a>(g: &'a mut Graph, id: &str) -> Result<&'a mut Node, String> {
    g.nodes
        .iter_mut()
        .find(|n| n.id == id)
        .ok_or_else(|| format!("There's no subtask \"{id}\""))
}

/// A subtask id from a title: lowercase words joined by dashes.
pub fn slug(title: &str) -> String {
    let s: String = title
        .to_lowercase()
        .chars()
        .filter(|c| !matches!(c, '\'' | '’'))
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    // Whole words, up to about 32 characters.
    let mut out = String::new();
    for word in s.split('-').filter(|p| !p.is_empty()) {
        if !out.is_empty() && out.len() + 1 + word.len() > 32 {
            break;
        }
        if !out.is_empty() {
            out.push('-');
        }
        out.push_str(word);
    }
    out.chars().take(40).collect()
}
/// What a new subtask or an update sets. `None` leaves a field as it is.
#[derive(Default)]
pub struct NodeFields {
    pub title: Option<String>,
    pub status: Option<String>,
    pub summary: Option<String>,
    pub ticket: Option<String>,
    /// Its now line; empty clears it.
    pub now: Option<String>,
}

/// How long a now line may be: one short line, read on the card.
pub const NOW_MAX: usize = 140;

/// A now line as kept: one line, trimmed; None when it's empty.
pub fn now_line(text: &str) -> Result<Option<String>, String> {
    let t = text.trim();
    if t.contains('\n') {
        return Err("A now line is one line: where the work is right now.".into());
    }
    let n = t.chars().count();
    if n > NOW_MAX {
        return Err(format!(
            "A now line is short ({n} characters; at most {NOW_MAX}): where the work is right now, read on the card. \
             The detail goes in the subtask's memory."
        ));
    }
    Ok((!t.is_empty()).then(|| t.to_string()))
}

fn check_status(status: &str, known: &[&str]) -> Result<(), String> {
    if known.contains(&status) {
        Ok(())
    } else {
        Err(format!(
            "\"{status}\" isn't a status; use one of {}",
            known.join(", ")
        ))
    }
}

fn apply(node: &mut Node, f: NodeFields) -> Result<(), String> {
    if let Some(t) = f.title {
        if t.trim().is_empty() {
            return Err("A subtask needs a title".into());
        }
        node.title = t;
    }
    if let Some(s) = f.status {
        check_status(&s, &graph::NODE_STATUSES)?;
        node.status = s;
    }
    let text = |v: String| (!v.is_empty()).then_some(v);
    if let Some(s) = f.summary {
        node.summary = text(s);
    }
    if let Some(t) = f.ticket {
        node.ticket = text(t);
    }
    if let Some(t) = f.now {
        node.now = now_line(&t)?;
    } else if node.status == "done" {
        // Done work isn't moving: its now line goes, unless one was just given.
        node.now = None;
    }
    Ok(())
}

/// Add a subtask; its id is given or made from its title. Returns the id.
pub fn add_subtask(
    g: &mut Graph,
    id: Option<&str>,
    f: NodeFields,
    after: &[String],
) -> Result<String, String> {
    let title = f
        .title
        .clone()
        .filter(|t| !t.trim().is_empty())
        .ok_or("A subtask needs a title")?;
    let id = match id {
        Some(id) => id.to_string(),
        None => {
            let base = slug(&title);
            let base = if base.is_empty() {
                "subtask".to_string()
            } else {
                base
            };
            let mut id = base.clone();
            let mut n = 2;
            while g.nodes.iter().any(|x| x.id == id) {
                id = format!("{base}-{n}");
                n += 1;
            }
            id
        }
    };
    if g.nodes.iter().any(|n| n.id == id) {
        return Err(format!("There's already a subtask \"{id}\""));
    }
    let mut node = Node {
        id: id.clone(),
        title,
        ticket: None,
        status: "todo".into(),
        summary: None,
        now: None,
        legacy_plan: None,
        prs: vec![],
        steps: vec![],
    };
    apply(&mut node, f)?;
    g.nodes.push(node);
    for a in after {
        link(g, a, &id)?;
    }
    Ok(id)
}

pub fn update_subtask(g: &mut Graph, id: &str, f: NodeFields) -> Result<(), String> {
    apply(find(g, id)?, f)
}

/// Remove a subtask, its arrows, and its place in a group or area.
pub fn remove_subtask(g: &mut Graph, id: &str) -> Result<(), String> {
    find(g, id)?;
    g.nodes.retain(|n| n.id != id);
    g.edges.retain(|e| e.from != id && e.to != id);
    for group in &mut g.groups {
        group.nodes.retain(|n| n != id);
    }
    // Reading it back drops a group or area left empty, and an area that held only that.
    *g = crate::graph::parse_graph(&crate::graph::to_text(g))?;
    Ok(())
}

// --- areas ----------------------------------------------------------------------

/// What an area can hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Node,
    Group,
    Area,
}

impl Kind {
    fn word(self) -> &'static str {
        match self {
            Kind::Node => "subtask",
            Kind::Group => "series",
            Kind::Area => "area",
        }
    }
    fn list(self, a: &mut Area) -> &mut Vec<String> {
        match self {
            Kind::Node => &mut a.nodes,
            Kind::Group => &mut a.groups,
            Kind::Area => &mut a.areas,
        }
    }
    fn has(self, a: &Area, id: &str) -> bool {
        match self {
            Kind::Node => &a.nodes,
            Kind::Group => &a.groups,
            Kind::Area => &a.areas,
        }
        .iter()
        .any(|x| x == id)
    }
}

pub type Member = (Kind, String);

/// A member by id: a subtask, else a series, else an area; `group:<id>` and
/// `area:<id>` say which when ids clash. A subtask in a series is in an area
/// through its series.
pub fn member(g: &Graph, name: &str) -> Result<Member, String> {
    if let Some(id) = name.strip_prefix("group:") {
        return g
            .groups
            .iter()
            .any(|x| x.id == id)
            .then(|| (Kind::Group, id.to_string()))
            .ok_or_else(|| format!("There's no series \"{id}\""));
    }
    if let Some(id) = name.strip_prefix("area:") {
        return g
            .areas
            .iter()
            .any(|x| x.id == id)
            .then(|| (Kind::Area, id.to_string()))
            .ok_or_else(|| format!("There's no area \"{id}\""));
    }
    if g.nodes.iter().any(|n| n.id == name) {
        if let Some(series) = g.groups.iter().find(|x| x.nodes.iter().any(|n| n == name)) {
            return Err(format!(
                "\"{name}\" is in the series \"{}\": name the series (group:{}) instead",
                series.id, series.id
            ));
        }
        return Ok((Kind::Node, name.to_string()));
    }
    if g.groups.iter().any(|x| x.id == name) {
        return Ok((Kind::Group, name.to_string()));
    }
    if g.areas.iter().any(|x| x.id == name) {
        return Ok((Kind::Area, name.to_string()));
    }
    Err(format!("There's no subtask, series or area \"{name}\""))
}

/// The area a member is directly in.
fn area_of(g: &Graph, m: &Member) -> Option<String> {
    g.areas
        .iter()
        .find(|a| m.0.has(a, &m.1))
        .map(|a| a.id.clone())
}

/// The areas a member is inside, innermost first.
fn ancestors(g: &Graph, m: &Member) -> Vec<String> {
    let mut out = Vec::new();
    let mut at = area_of(g, m);
    while let Some(a) = at {
        if out.contains(&a) {
            break;
        }
        at = area_of(g, &(Kind::Area, a.clone()));
        out.push(a);
    }
    out
}

fn area_mut<'a>(g: &'a mut Graph, id: &str) -> Result<&'a mut Area, String> {
    g.areas
        .iter_mut()
        .find(|a| a.id == id)
        .ok_or_else(|| format!("There's no area \"{id}\""))
}

/// Take a member out of whatever area it's directly in.
fn leave(g: &mut Graph, m: &Member) {
    for a in &mut g.areas {
        m.0.list(a).retain(|x| *x != m.1);
    }
}

/// Put a member into an area, out of the one it was in.
fn join(g: &mut Graph, m: &Member, area: &str) -> Result<(), String> {
    if m.0 == Kind::Area {
        if m.1 == area {
            return Err(format!("The area \"{area}\" can't go inside itself"));
        }
        if ancestors(g, &(Kind::Area, area.to_string())).contains(&m.1) {
            return Err(format!(
                "\"{area}\" is inside \"{}\", so \"{}\" can't go in it",
                m.1, m.1
            ));
        }
    }
    area_mut(g, area)?;
    leave(g, m);
    let list = m.0.list(area_mut(g, area)?);
    list.push(m.1.clone());
    Ok(())
}

/// Add an area around these members. It goes inside `inside`, or else the
/// deepest area that already holds all of them. Returns its id.
pub fn add_area(
    g: &mut Graph,
    title: &str,
    id: Option<&str>,
    members: &[Member],
    inside: Option<&str>,
) -> Result<String, String> {
    if title.trim().is_empty() {
        return Err("An area needs a title".into());
    }
    if members.is_empty() {
        return Err("Name what goes in the area: subtasks, series or areas".into());
    }
    let id = match id {
        Some(id) => id.to_string(),
        None => {
            let base = match slug(title) {
                s if s.is_empty() => "area".to_string(),
                s => s,
            };
            let mut id = base.clone();
            let mut n = 2;
            while g.areas.iter().any(|a| a.id == id) {
                id = format!("{base}-{n}");
                n += 1;
            }
            id
        }
    };
    if g.areas.iter().any(|a| a.id == id) {
        return Err(format!("There's already an area \"{id}\""));
    }
    let home = match inside {
        Some(a) => {
            area_mut(g, a)?;
            Some(a.to_string())
        }
        None => {
            let chains: Vec<Vec<String>> = members.iter().map(|m| ancestors(g, m)).collect();
            chains[0]
                .iter()
                .find(|a| chains.iter().all(|c| c.contains(a)))
                .cloned()
        }
    };
    g.areas.push(Area {
        id: id.clone(),
        title: title.trim().to_string(),
        ..Default::default()
    });
    for m in members {
        join(g, m, &id)?;
    }
    if let Some(home) = home {
        join(g, &(Kind::Area, id.clone()), &home)?;
    }
    Ok(id)
}

/// Change an area: its title, what's in it, and where it sits.
pub struct AreaChange {
    pub title: Option<String>,
    pub add: Vec<Member>,
    /// These move up to the area this one is in, if any.
    pub remove: Vec<Member>,
    pub inside: Option<String>,
    /// Out of the area it's in, to the top.
    pub out: bool,
}

pub fn update_area(g: &mut Graph, id: &str, c: AreaChange) -> Result<(), String> {
    area_mut(g, id)?;
    let me: Member = (Kind::Area, id.to_string());
    if let Some(t) = c.title {
        if t.trim().is_empty() {
            return Err("An area needs a title".into());
        }
        area_mut(g, id)?.title = t.trim().to_string();
    }
    for m in &c.add {
        join(g, m, id)?;
    }
    let parent = area_of(g, &me);
    for m in &c.remove {
        if !m.0.has(area_mut(g, id)?, &m.1) {
            return Err(format!(
                "The {} \"{}\" isn't directly in \"{id}\"",
                m.0.word(),
                m.1
            ));
        }
        match &parent {
            Some(p) => join(g, m, p)?,
            None => leave(g, m),
        }
    }
    if c.out {
        leave(g, &me);
    } else if let Some(a) = &c.inside {
        join(g, &me, a)?;
    }
    Ok(())
}

/// Remove an area; what it held goes to the area it was in, if any.
pub fn remove_area(g: &mut Graph, id: &str) -> Result<(), String> {
    let gone = area_mut(g, id)?.clone();
    let me: Member = (Kind::Area, id.to_string());
    let parent = area_of(g, &me);
    leave(g, &me);
    g.areas.retain(|a| a.id != id);
    if let Some(p) = parent {
        let held = gone
            .nodes
            .iter()
            .map(|x| (Kind::Node, x.clone()))
            .chain(gone.groups.iter().map(|x| (Kind::Group, x.clone())))
            .chain(gone.areas.iter().map(|x| (Kind::Area, x.clone())));
        for m in held.collect::<Vec<_>>() {
            join(g, &m, &p)?;
        }
    }
    Ok(())
}

/// `to` needs `from` first.
pub fn link(g: &mut Graph, from: &str, to: &str) -> Result<(), String> {
    find(g, from)?;
    find(g, to)?;
    if from == to {
        return Err("A subtask can't need itself".into());
    }
    if !g.edges.iter().any(|e| e.from == from && e.to == to) {
        g.edges.push(Edge {
            from: from.into(),
            to: to.into(),
        });
    }
    Ok(())
}

/// The subtasks between `from` and `to` on another path of arrows, when the
/// arrow from one to the other is implied by it (A → C when A → B → C). The
/// app doesn't draw such an arrow.
pub fn implied_through(g: &Graph, from: &str, to: &str) -> Option<Vec<String>> {
    let mut parent: std::collections::HashMap<&str, &str> = std::collections::HashMap::new();
    let mut todo = vec![from];
    while let Some(at) = todo.pop() {
        for e in &g.edges {
            if e.from != at || (e.from == from && e.to == to) {
                continue;
            }
            if e.to == to {
                let mut path = vec![at.to_string()];
                let mut back = at;
                while let Some(p) = parent.get(back) {
                    path.push(p.to_string());
                    back = p;
                }
                path.pop(); // `from` itself
                path.reverse();
                return Some(path);
            }
            if e.to != from && !parent.contains_key(e.to.as_str()) {
                parent.insert(&e.to, at);
                todo.push(&e.to);
            }
        }
    }
    None
}

/// Arrows that the arrow from `from` to `to` makes implied: from `from` (or
/// what leads to it) to `to` (or what it leads to).
pub fn made_implied(g: &Graph, from: &str, to: &str) -> Vec<(String, String)> {
    g.edges
        .iter()
        .filter(|e| !(e.from == from && e.to == to))
        .filter(|e| implied_through(g, &e.from, &e.to).is_some())
        .filter(|e| {
            let without = Graph {
                edges: g
                    .edges
                    .iter()
                    .filter(|x| !(x.from == from && x.to == to))
                    .cloned()
                    .collect(),
                ..g.clone()
            };
            implied_through(&without, &e.from, &e.to).is_none()
        })
        .map(|e| (e.from.clone(), e.to.clone()))
        .collect()
}

pub fn unlink(g: &mut Graph, from: &str, to: &str) -> Result<(), String> {
    let before = g.edges.len();
    g.edges.retain(|e| !(e.from == from && e.to == to));
    if g.edges.len() == before {
        return Err(format!("There's no arrow from \"{from}\" to \"{to}\""));
    }
    Ok(())
}

fn check_repo(repo: &str) -> Result<(), String> {
    if graph::is_repo(repo) {
        Ok(())
    } else {
        Err(format!("\"{repo}\" should be \"owner/repo\""))
    }
}

/// Add a PR to a subtask, on top of its repo's stack.
pub fn add_pr(
    g: &mut Graph,
    node: &str,
    repo: &str,
    title: &str,
    number: Option<u64>,
    worktree: Option<String>,
) -> Result<(), String> {
    check_repo(repo)?;
    if let Some(w) = &worktree {
        check_worktree(w)?;
    }
    let node = find(g, node)?;
    if let Some(n) = number
        && node
            .prs
            .iter()
            .any(|p| p.repo == repo && p.number == Some(n))
    {
        return Err(format!("{repo}#{n} is already on \"{}\"", node.id));
    }
    node.prs.push(PlannedPr {
        repo: repo.into(),
        title: title.into(),
        number,
        worktree,
    });
    Ok(())
}

fn check_worktree(path: &str) -> Result<(), String> {
    if graph::is_worktree_path(path) {
        Ok(())
    } else {
        Err(format!("\"{path}\" should be the worktree's absolute path"))
    }
}

/// A subtask's PR by its position as `koda show <subtask>` lists them (from 1).
fn pr_at(node: &mut Node, index: usize) -> Result<&mut PlannedPr, String> {
    let id = node.id.clone();
    index
        .checked_sub(1)
        .and_then(|i| node.prs.get_mut(i))
        .ok_or_else(|| format!("\"{id}\" has no PR {index}; `koda show {id}` numbers them"))
}

pub fn update_pr(
    g: &mut Graph,
    node: &str,
    index: usize,
    title: Option<String>,
    number: Option<u64>,
    worktree: Option<String>,
) -> Result<(), String> {
    let pr = pr_at(find(g, node)?, index)?;
    if let Some(t) = title {
        pr.title = t;
    }
    if number.is_some() {
        pr.number = number;
    }
    // Empty clears it.
    match worktree.as_deref() {
        None => {}
        Some("") => pr.worktree = None,
        Some(w) => {
            check_worktree(w)?;
            pr.worktree = Some(w.into());
        }
    }
    Ok(())
}

pub fn remove_pr(g: &mut Graph, node: &str, index: usize) -> Result<(), String> {
    let node = find(g, node)?;
    pr_at(node, index)?;
    node.prs.remove(index - 1);
    Ok(())
}

/// What a step's status and waiting-on text become. Text to wait on makes a
/// step blocked; another status clears it. Empty text clears it and keeps the status.
fn step_status(
    status: Option<String>,
    blocked_on: Option<String>,
) -> Result<(Option<String>, Option<Option<String>>), String> {
    if let Some(s) = &status {
        check_status(s, &graph::STEP_STATUSES)?;
    }
    let blocked_on = blocked_on.map(|b| Some(b.trim().to_string()).filter(|b| !b.is_empty()));
    match (status, blocked_on) {
        (Some(s), Some(Some(_))) if s != "blocked" => Err(format!(
            "A step that's {s} isn't waiting on anything; use --status blocked"
        )),
        (None, Some(Some(b))) => Ok((Some("blocked".into()), Some(Some(b)))),
        (Some(s), None) if s != "blocked" => Ok((Some(s), Some(None))),
        (s, b) => Ok((s, b)),
    }
}

pub fn add_step(
    g: &mut Graph,
    node: &str,
    title: &str,
    repo: Option<String>,
    status: Option<String>,
    blocked_on: Option<String>,
) -> Result<(), String> {
    if title.trim().is_empty() {
        return Err("A step needs a title".into());
    }
    if let Some(r) = &repo {
        check_repo(r)?;
    }
    let (status, blocked_on) = step_status(status, blocked_on)?;
    find(g, node)?.steps.push(Step {
        title: title.into(),
        status: status.unwrap_or_else(|| "todo".into()),
        blocked_on: blocked_on.flatten(),
        repo,
        commits: vec![],
    });
    Ok(())
}

/// Change a step (from 1, as `koda show <subtask>` lists them): its status, what it's
/// blocked on, its title, and commits to add.
pub fn update_step(
    g: &mut Graph,
    node: &str,
    index: usize,
    status: Option<String>,
    blocked_on: Option<String>,
    title: Option<String>,
    commits: &[String],
) -> Result<(), String> {
    let node = find(g, node)?;
    let id = node.id.clone();
    let step = index
        .checked_sub(1)
        .and_then(|i| node.steps.get_mut(i))
        .ok_or_else(|| format!("\"{id}\" has no step {index}; `koda show {id}` numbers them"))?;
    let (status, blocked_on) = step_status(status, blocked_on)?;
    if let Some(s) = status {
        step.status = s;
    }
    if let Some(b) = blocked_on {
        step.blocked_on = b;
    }
    if let Some(t) = title {
        step.title = t;
    }
    for c in commits {
        if !step.commits.contains(c) {
            step.commits.push(c.clone());
        }
    }
    Ok(())
}

pub fn remove_step(g: &mut Graph, node: &str, index: usize) -> Result<(), String> {
    let node = find(g, node)?;
    if index == 0 || index > node.steps.len() {
        return Err(format!("\"{}\" has no step {index}", node.id));
    }
    node.steps.remove(index - 1);
    Ok(())
}

// --- time ---------------------------------------------------------------------------

pub fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

pub(crate) fn now_ms_base36() -> String {
    let mut n = now_ms();
    let mut s = Vec::new();
    while n > 0 {
        s.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(n % 36) as usize]);
        n /= 36;
    }
    s.reverse();
    String::from_utf8(s).unwrap()
}

/// Now as an ISO time, like JavaScript's `toISOString`.
pub fn iso_now() -> String {
    iso(now_ms())
}

/// A time as an ISO time, like JavaScript's `toISOString`.
pub fn iso_at(t: SystemTime) -> String {
    iso(t
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0))
}

pub fn iso(ms: u128) -> String {
    let secs = (ms / 1000) as i64;
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    // Days since 1970-01-01 to a civil date (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        ms % 1000
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_plans(name: &str) -> Plans {
        let dir =
            std::env::temp_dir().join(format!("koda-plans-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        Plans::at(dir)
    }

    #[test]
    fn knows_when_an_arrow_is_implied() {
        let e = |from: &str, to: &str| Edge {
            from: from.into(),
            to: to.into(),
        };
        let mut g = Graph {
            edges: vec![e("a", "b"), e("b", "c"), e("c", "d")],
            ..Graph::default()
        };
        assert_eq!(
            implied_through(&g, "a", "d"),
            Some(vec!["b".into(), "c".into()])
        );
        assert_eq!(implied_through(&g, "a", "b"), None);
        g.edges.push(e("a", "d"));
        assert_eq!(
            implied_through(&g, "a", "d"),
            Some(vec!["b".into(), "c".into()])
        );
        // An arrow into the middle of a chain makes nothing else implied.
        g.edges.push(e("x", "c"));
        assert!(made_implied(&g, "x", "c").is_empty());
        // With a → c and b → c, adding a → b makes a → c implied.
        let mut h = Graph {
            edges: vec![e("a", "c"), e("b", "c")],
            ..Graph::default()
        };
        h.edges.push(e("a", "b"));
        assert_eq!(
            made_implied(&h, "a", "b"),
            vec![("a".to_string(), "c".to_string())]
        );
    }

    #[test]
    fn creates_a_plan_the_app_can_read() {
        let plans = temp_plans("create");
        let mut story = Map::new();
        story.insert("title".into(), json!("Invoice drawer"));
        let plan = plans.create(story).unwrap();
        assert!(valid_id(&plan.id) && plan.id.len() == 8);
        assert_eq!(plan.graph().unwrap(), Graph::default());
        assert_eq!(plan.story().unwrap()["title"], "Invoice drawer");
        assert_eq!(
            plan.read(".claude/app-files-version").unwrap().unwrap(),
            files::version()
        );
        assert!(
            plan.read("CLAUDE.md")
                .unwrap()
                .unwrap()
                .starts_with("# This is a Koda plan")
        );
        assert_eq!(plans.list().len(), 1);
        let inside = plan.dir.join("status");
        assert_eq!(plans.containing(&inside).unwrap().id, plan.id);
        assert!(plans.open("nope").is_err());
        let _ = std::fs::remove_dir_all(plans.root.parent().unwrap());
    }

    #[test]
    fn changes_the_graph() {
        let mut g = Graph::default();
        let a = add_subtask(
            &mut g,
            None,
            NodeFields {
                title: Some("Invoice drawer".into()),
                summary: Some("Lines and payments".into()),
                ..Default::default()
            },
            &[],
        )
        .unwrap();
        assert_eq!(a, "invoice-drawer");
        let b = add_subtask(
            &mut g,
            None,
            NodeFields {
                title: Some("Invoice drawer".into()),
                status: Some("in_progress".into()),
                ..Default::default()
            },
            std::slice::from_ref(&a),
        )
        .unwrap();
        assert_eq!(b, "invoice-drawer-2");
        assert_eq!(
            g.edges,
            vec![Edge {
                from: a.clone(),
                to: b.clone()
            }]
        );
        assert!(
            update_subtask(
                &mut g,
                &a,
                NodeFields {
                    status: Some("wip".into()),
                    ..Default::default()
                }
            )
            .is_err()
        );

        add_pr(&mut g, &a, "o/be", "Endpoint", None, None).unwrap();
        add_pr(&mut g, &a, "o/fe", "Shell", Some(12), Some("/w/fe".into())).unwrap();
        assert!(add_pr(&mut g, &a, "be", "x", None, None).is_err());
        assert!(add_pr(&mut g, &a, "o/be", "x", None, Some("rel/path".into())).is_err());
        update_pr(&mut g, &a, 1, None, Some(11), Some("~/w/be".into())).unwrap();
        assert_eq!(g.nodes[0].prs[0].number, Some(11));
        assert_eq!(g.nodes[0].prs[0].worktree.as_deref(), Some("~/w/be"));
        assert_eq!(g.nodes[0].prs[1].worktree.as_deref(), Some("/w/fe"));
        update_pr(&mut g, &a, 1, None, None, Some(String::new())).unwrap();
        assert_eq!(g.nodes[0].prs[0].worktree, None);
        remove_pr(&mut g, &a, 2).unwrap();
        assert!(remove_pr(&mut g, &a, 2).is_err());

        add_step(&mut g, &b, "Hooks", Some("o/app".into()), None, None).unwrap();
        update_step(
            &mut g,
            &b,
            1,
            Some("done".into()),
            None,
            None,
            &["abc1234".into(), "abc1234".into()],
        )
        .unwrap();
        assert_eq!(g.nodes[1].steps[0].commits, vec!["abc1234"]);

        g.groups.push(crate::graph::Group {
            id: "g".into(),
            title: "".into(),
            nodes: vec![a.clone(), b.clone()],
        });
        g.areas.push(crate::graph::Area {
            id: "outer".into(),
            groups: vec!["g".into()],
            ..Default::default()
        });
        remove_subtask(&mut g, &a).unwrap();
        assert!(g.edges.is_empty());
        assert_eq!(g.groups[0].nodes, vec![b.clone()]);
        assert_eq!(g.areas[0].groups, vec!["g"]);
        // The group's last subtask: the group goes, and the area that held only it.
        remove_subtask(&mut g, &b).unwrap();
        assert!(g.groups.is_empty() && g.areas.is_empty());
    }

    #[test]
    fn steps_can_be_blocked() {
        let mut g = Graph::default();
        let a = add_subtask(
            &mut g,
            None,
            NodeFields {
                title: Some("Invoices".into()),
                ..Default::default()
            },
            &[],
        )
        .unwrap();
        let step = |g: &Graph, i: usize| g.nodes[0].steps[i].clone();
        let update = |g: &mut Graph, status: Option<&str>, on: Option<&str>| {
            update_step(
                g,
                &a,
                1,
                status.map(Into::into),
                on.map(Into::into),
                None,
                &[],
            )
        };

        add_step(
            &mut g,
            &a,
            "Ask the design team",
            None,
            Some("blocked".into()),
            Some(" design team's answer ".into()),
        )
        .unwrap();
        assert_eq!(step(&g, 0).status, "blocked");
        assert_eq!(
            step(&g, 0).blocked_on.as_deref(),
            Some("design team's answer")
        );
        // Text to wait on alone makes a step blocked.
        add_step(
            &mut g,
            &a,
            "Ask design",
            None,
            None,
            Some("Their mockups".into()),
        )
        .unwrap();
        assert_eq!(step(&g, 1).status, "blocked");
        add_step(
            &mut g,
            &a,
            "Wait",
            None,
            Some("blocked".into()),
            Some(String::new()),
        )
        .unwrap();
        assert_eq!(step(&g, 2).blocked_on, None);
        assert!(add_step(&mut g, &a, "x", None, Some("done".into()), Some("y".into())).is_err());
        assert!(add_step(&mut g, &a, "x", None, Some("waiting".into()), None).is_err());

        // Empty clears the text and keeps the status; new text replaces it.
        update(&mut g, None, Some("")).unwrap();
        assert_eq!(
            (step(&g, 0).status.as_str(), step(&g, 0).blocked_on),
            ("blocked", None)
        );
        update(&mut g, None, Some("design team's sign-off")).unwrap();
        assert_eq!(
            step(&g, 0).blocked_on.as_deref(),
            Some("design team's sign-off")
        );
        update(&mut g, Some("blocked"), None).unwrap();
        assert_eq!(
            step(&g, 0).blocked_on.as_deref(),
            Some("design team's sign-off")
        );
        assert!(update(&mut g, Some("in_progress"), Some("z")).is_err());
        // Another status: it isn't waiting anymore.
        update(&mut g, Some("in_progress"), None).unwrap();
        assert_eq!(
            (step(&g, 0).status.as_str(), step(&g, 0).blocked_on),
            ("in_progress", None)
        );
        update(&mut g, None, Some("design again")).unwrap();
        assert_eq!(step(&g, 0).status, "blocked");
    }

    #[test]
    fn areas_nest_and_hand_over() {
        let mut g = Graph::default();
        for t in ["Endpoint", "Filters", "Results", "Docs"] {
            add_subtask(
                &mut g,
                None,
                NodeFields {
                    title: Some(t.into()),
                    ..Default::default()
                },
                &[],
            )
            .unwrap();
        }
        let n = |id: &str| (Kind::Node, id.to_string());
        let a = |id: &str| (Kind::Area, id.to_string());
        let search = add_area(&mut g, "Search", None, &[n("filters"), n("results")], None).unwrap();
        // Around an area and a subtask: Search goes inside it.
        let backend =
            add_area(&mut g, "Backend", None, &[n("endpoint"), a("search")], None).unwrap();
        assert_eq!((search.as_str(), backend.as_str()), ("search", "backend"));
        let b = g.areas.iter().find(|a| a.id == "backend").unwrap();
        assert_eq!(
            (b.nodes.clone(), b.areas.clone()),
            (vec!["endpoint".to_string()], vec!["search".to_string()])
        );
        // A new area around part of Search nests inside it.
        add_area(&mut g, "Filters only", None, &[n("filters")], None).unwrap();
        assert!(
            g.areas
                .iter()
                .find(|a| a.id == "search")
                .unwrap()
                .areas
                .contains(&"filters-only".to_string())
        );
        assert!(graph::parse_graph(&graph::to_text(&g)).is_ok());

        // No cycles.
        let err = update_area(
            &mut g,
            "search",
            AreaChange {
                title: None,
                add: vec![a("backend")],
                remove: vec![],
                inside: None,
                out: false,
            },
        );
        assert!(err.unwrap_err().contains("can't go in it"));

        // Removing a member moves it up; removing an area hands its contents up.
        update_area(
            &mut g,
            "search",
            AreaChange {
                title: Some("Finding".into()),
                add: vec![],
                remove: vec![n("results")],
                inside: None,
                out: false,
            },
        )
        .unwrap();
        assert!(
            g.areas
                .iter()
                .find(|a| a.id == "backend")
                .unwrap()
                .nodes
                .contains(&"results".to_string())
        );
        remove_area(&mut g, "search").unwrap();
        let b = g.areas.iter().find(|a| a.id == "backend").unwrap();
        assert!(
            b.areas.contains(&"filters-only".to_string())
                && !b.areas.contains(&"search".to_string())
        );
        assert!(graph::parse_graph(&graph::to_text(&g)).is_ok());

        // A subtask in a series is named by its series.
        g.groups.push(crate::graph::Group {
            id: "s".into(),
            title: "S".into(),
            nodes: vec!["docs".into()],
        });
        assert!(member(&g, "docs").unwrap_err().contains("group:s"));
        assert_eq!(
            member(&g, "group:s").unwrap(),
            (Kind::Group, "s".to_string())
        );
    }

    /// Many writers at once, each opening the plan for itself as a `koda` process does.
    fn at_once(plan: &Plan, n: usize, f: impl Fn(&Plan, usize) + Sync) {
        let start = std::sync::Barrier::new(n);
        std::thread::scope(|s| {
            for i in 0..n {
                let (f, start) = (&f, &start);
                let mine = Plan {
                    id: plan.id.clone(),
                    dir: plan.dir.clone(),
                };
                s.spawn(move || {
                    start.wait();
                    f(&mine, i);
                });
            }
        });
    }

    #[test]
    fn writers_at_once_lose_nothing() {
        let plans = temp_plans("at-once");
        let plan = plans.create(Map::new()).unwrap();
        at_once(&plan, 24, |p, i| {
            let fields = NodeFields {
                title: Some(format!("Subtask {i}")),
                ..Default::default()
            };
            p.change_graph(|g| add_subtask(g, None, fields, &[]))
                .unwrap();
            p.change_story(|s| {
                s.insert(format!("k{i}"), json!(i));
            })
            .unwrap();
        });
        assert_eq!(plan.graph().unwrap().nodes.len(), 24);
        assert_eq!(plan.story().unwrap().len(), 24);
        let left = std::fs::read_dir(&plan.dir).unwrap().flatten();
        assert!(
            !left
                .into_iter()
                .any(|e| e.file_name().to_string_lossy().contains("koda-tmp"))
        );
        let _ = std::fs::remove_dir_all(plans.root.parent().unwrap());
    }

    #[test]
    fn the_apps_swaps_and_the_clis_changes_lose_nothing() {
        let plans = temp_plans("swaps");
        let plan = plans.create(Map::new()).unwrap();
        at_once(&plan, 16, |p, i| {
            // The app: read, change, and swap; again when someone was first.
            loop {
                let was = p.read("story.json").unwrap();
                let mut story: Value = serde_json::from_str(was.as_deref().unwrap()).unwrap();
                story[format!("app{i}")] = json!(i);
                if p.swap("story.json", was.as_deref(), &json_text(&story))
                    .unwrap()
                {
                    break;
                }
            }
            // The CLI.
            p.change_story(|s| {
                s.insert(format!("cli{i}"), json!(i));
            })
            .unwrap();
        });
        assert_eq!(plan.story().unwrap().len(), 32);
        let _ = std::fs::remove_dir_all(plans.root.parent().unwrap());
    }

    #[test]
    fn swaps_only_what_was_read() {
        let plans = temp_plans("swap");
        let plan = plans.create(Map::new()).unwrap();
        assert!(!plan.swap("sessions.json", None, "x").unwrap());
        assert!(!plan.swap("sessions.json", Some("old"), "x").unwrap());
        assert!(plan.swap("sessions.json", Some("[]\n"), "[1]\n").unwrap());
        assert!(plan.swap("new.json", None, "{}\n").unwrap());
        assert_eq!(plan.read("sessions.json").unwrap().unwrap(), "[1]\n");

        let by = By::user_in_app();
        let was = plan.read("graph.json").unwrap();
        let mut g = plan.graph().unwrap();
        let fields = NodeFields {
            title: Some("A".into()),
            ..Default::default()
        };
        add_subtask(&mut g, None, fields, &[]).unwrap();
        let text = graph::to_text(&g);
        assert!(plan.swap_graph_as(&by, was.as_deref(), &text).unwrap());
        assert!(!plan.swap_graph_as(&by, was.as_deref(), &text).unwrap());
        // Recorded once, for the swap that landed.
        assert_eq!(journal::entries(&plan).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(plans.root.parent().unwrap());
    }

    #[test]
    fn waits_for_the_lock_only_so_long() {
        let plans = temp_plans("lock");
        let plan = plans.create(Map::new()).unwrap();
        let held = plan.lock().unwrap();
        assert!(plan.lock_within(Duration::from_millis(20)).is_err());
        drop(held);
        assert!(plan.lock_within(Duration::from_millis(20)).is_ok());
        let _ = std::fs::remove_dir_all(plans.root.parent().unwrap());
    }

    #[test]
    fn a_file_that_doesnt_read_isnt_replaced() {
        let plans = temp_plans("unreadable");
        let plan = plans.create(Map::new()).unwrap();
        for text in ["{ nope", "[]"] {
            plan.write("story.json", text).unwrap();
            assert!(plan.change_story(|_| ()).is_err());
            assert_eq!(plan.read("story.json").unwrap().unwrap(), text);
        }
        let _ = std::fs::remove_dir_all(plans.root.parent().unwrap());
    }

    #[test]
    fn refuses_to_change_a_broken_graph() {
        let plans = temp_plans("broken");
        let plan = plans.create(Map::new()).unwrap();
        plan.write("graph.json", "{ nope").unwrap();
        let err = plan.change_graph(|_| Ok(())).unwrap_err();
        assert!(err.contains("isn't valid JSON") && err.contains("nothing was changed"));
        assert_eq!(plan.read("graph.json").unwrap().unwrap(), "{ nope");
        let _ = std::fs::remove_dir_all(plans.root.parent().unwrap());
    }

    #[test]
    fn times_and_slugs() {
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_796_000_000_123), "2026-11-30T00:53:20.123Z");
        assert_eq!(
            slug("Invoice drawer: lines & payments!"),
            "invoice-drawer-lines-payments"
        );
    }
}
