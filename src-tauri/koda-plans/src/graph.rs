//! `graph.json`: a plan's subtasks, their PRs and steps, dependencies,
//! groups and areas. Reading it mirrors `parseGraph` in `src/lib/stories.ts` rule for
//! rule, with the same messages; `plan-files/graph-cases.json` holds the cases
//! both are tested against.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const NODE_STATUSES: [&str; 5] = ["todo", "in_progress", "in_review", "done", "blocked"];
/// blocked: done on our side and waiting on someone else, such as another team's answer.
pub const STEP_STATUSES: [&str; 4] = ["todo", "in_progress", "done", "blocked"];

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct Graph {
    pub version: u32,
    pub nodes: Vec<Node>,
    /// `to` needs `from` first.
    pub edges: Vec<Edge>,
    /// Series of subtasks shown as one card: each needs the one before it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub groups: Vec<Group>,
    /// Frames around what belongs together: subtasks, series and other areas.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub areas: Vec<Area>,
}

impl Default for Graph {
    fn default() -> Self {
        Graph {
            version: 1,
            nodes: vec![],
            edges: vec![],
            groups: vec![],
            areas: vec![],
        }
    }
}

/// A subtask.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct Node {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ticket: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    /// One line on where the work is right now, kept by whoever works on it
    /// while it moves. Shown on the card.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub now: Option<String>,
    /// A spec still in graph.json from before subtask folders (its `plan`
    /// field). Read, never written: the next graph change moves it into
    /// `subtasks/<id>/spec.md` (crate::subtasks).
    #[serde(skip)]
    pub legacy_plan: Option<String>,
    /// Per repo, in stack order from the bottom.
    pub prs: Vec<PlannedPr>,
    /// Units of work that aren't PRs. Claude keeps their status.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub steps: Vec<Step>,
}

/// A PR a subtask needs: planned, or opened once it has a number.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct PlannedPr {
    pub repo: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<u64>,
    /// The worktree its branch is checked out in, as an absolute path (or ~/…). Claude records it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
}

/// A unit of work whose status Claude keeps, with the commits that did it.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct Step {
    pub title: String,
    pub status: String,
    /// What a blocked step waits on, like "design team's answer".
    #[serde(rename = "blockedOn", default, skip_serializing_if = "Option::is_none")]
    pub blocked_on: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commits: Vec<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct Edge {
    pub from: String,
    pub to: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct Group {
    pub id: String,
    pub title: String,
    /// Subtask ids, in the order they're done.
    pub nodes: Vec<String>,
}

/// A frame around cards that belong together. Everything is directly
/// in at most one area, so areas nest as a tree.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Default)]
pub struct Area {
    pub id: String,
    pub title: String,
    /// Subtasks on their own (not in a series).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub nodes: Vec<String>,
    /// Series groups, by id.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub groups: Vec<String>,
    /// Areas inside this one, by id.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub areas: Vec<String>,
}

/// "owner/repo", as GitHub spells it.
pub fn is_repo(s: &str) -> bool {
    // Never "." or "..": it names a folder too (koda_plans::knowledge).
    let ok = |part: &str| {
        part.chars().any(|c| c != '.')
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
    };
    matches!(s.split_once('/'), Some((owner, repo)) if ok(owner) && ok(repo))
}

/// A field that's absent or null.
fn missing(v: Option<&Value>) -> bool {
    matches!(v, None | Some(Value::Null))
}

/// A list field, where absent or null means empty.
fn list(v: Option<&Value>) -> Option<&[Value]> {
    match v {
        None | Some(Value::Null) => Some(&[]),
        Some(Value::Array(a)) => Some(a),
        _ => None,
    }
}

/// How JavaScript's `String(v)` shows a status, for messages.
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(_) | Value::Object(_) => "[object Object]".into(),
        other => other.to_string(),
    }
}

/// A status, defaulting to todo, or what's wrong with it.
fn parse_status(v: Option<&Value>, known: &[&str]) -> Result<String, String> {
    if missing(v) {
        return Ok("todo".into());
    }
    let v = v.unwrap();
    match v.as_str() {
        Some(s) if known.contains(&s) => Ok(s.into()),
        _ => Err(format!(
            "has status \"{}\"; use one of {}",
            js_string(v),
            known.join(", ")
        )),
    }
}

/// An absolute path, or one from the home folder (`~/…`).
pub fn is_worktree_path(p: &str) -> bool {
    (p.starts_with('/') && p.len() > 1) || (p.starts_with("~/") && p.len() > 2)
}

/// A PR number: a whole number above zero.
fn pr_number(v: &Value) -> Option<u64> {
    if let Some(n) = v.as_u64() {
        return (n > 0).then_some(n);
    }
    let f = v.as_f64()?;
    (f > 0.0 && f.fract() == 0.0 && f <= u64::MAX as f64).then_some(f as u64)
}

/// Read graph.json, saying what's wrong in words Claude can act on.
pub fn parse_graph(text: &str) -> Result<Graph, String> {
    let raw: Value =
        serde_json::from_str(text).map_err(|e| format!("graph.json isn't valid JSON: {e}"))?;
    parse_value(&raw).map_err(|e| format!("graph.json: {e}"))
}

fn parse_value(raw: &Value) -> Result<Graph, String> {
    let raw = raw
        .as_object()
        .ok_or("expected an object with nodes and edges")?;
    let nodes_raw = match raw.get("nodes") {
        Some(Value::Array(a)) => a,
        _ => return Err("`nodes` should be a list".into()),
    };
    let mut nodes = Vec::new();
    let mut ids = HashSet::new();
    for (i, n) in nodes_raw.iter().enumerate() {
        let n = n
            .as_object()
            .ok_or_else(|| format!("nodes[{i}] should be an object"))?;
        let node = parse_node(i, n, &mut ids)?;
        nodes.push(node);
    }

    let edges_raw = list(raw.get("edges")).ok_or("`edges` should be a list")?;
    let mut edges = Vec::new();
    for (i, e) in edges_raw.iter().enumerate() {
        let (from, to) = match (e.get("from"), e.get("to")) {
            (Some(Value::String(f)), Some(Value::String(t))) if e.is_object() => (f, t),
            _ => {
                return Err(format!(
                    "edges[{i}] should be {{ \"from\": id, \"to\": id }}"
                ));
            }
        };
        for end in [from, to] {
            if !ids.contains(end.as_str()) {
                return Err(format!("edges[{i}] names \"{end}\", which isn't a node"));
            }
        }
        if from == to {
            return Err(format!("edges[{i}] goes from \"{from}\" to itself"));
        }
        edges.push(Edge {
            from: from.clone(),
            to: to.clone(),
        });
    }

    let groups_raw = list(raw.get("groups")).ok_or("`groups` should be a list")?;
    let mut groups: Vec<Group> = Vec::new();
    let mut grouped: HashMap<String, String> = HashMap::new();
    for (i, g) in groups_raw.iter().enumerate() {
        let id = match g.get("id") {
            Some(Value::String(id)) if g.is_object() && !id.is_empty() => id,
            _ => return Err(format!("groups[{i}] needs an `id`")),
        };
        if groups.iter().any(|x| &x.id == id) {
            return Err(format!("two groups have the id \"{id}\""));
        }
        let listed: Vec<&str> = match g.get("nodes") {
            Some(Value::Array(a)) if a.iter().all(Value::is_string) => {
                a.iter().filter_map(Value::as_str).collect()
            }
            _ => {
                return Err(format!(
                    "group \"{id}\": `nodes` should be a list of node ids"
                ));
            }
        };
        // A node that's gone just leaves the group; a group with none left goes too.
        let mut members: Vec<String> = Vec::new();
        for n in listed {
            if ids.contains(n) && !members.iter().any(|m| m == n) {
                members.push(n.to_string());
            }
        }
        for n in &members {
            if let Some(other) = grouped.get(n) {
                return Err(format!(
                    "node \"{n}\" is in two groups, \"{other}\" and \"{id}\""
                ));
            }
            grouped.insert(n.clone(), id.clone());
        }
        if !members.is_empty() {
            groups.push(Group {
                id: id.clone(),
                title: g
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                nodes: members,
            });
        }
    }
    let group_ids: HashSet<String> = groups.iter().map(|g| g.id.clone()).collect();
    let areas = parse_areas(raw.get("areas"), &ids, &grouped, &group_ids)?;
    Ok(Graph {
        version: 1,
        nodes,
        edges,
        groups,
        areas,
    })
}

/// `areas`, or what's wrong with them. Like groups, what's gone just leaves
/// (and an area left empty goes too); what's ambiguous is an error.
fn parse_areas(
    value: Option<&Value>,
    node_ids: &HashSet<String>,
    grouped: &HashMap<String, String>,
    group_ids: &HashSet<String>,
) -> Result<Vec<Area>, String> {
    const LISTS: [(&str, &str, &str); 3] = [
        ("nodes", "node", "node ids"),
        ("groups", "group", "group ids"),
        ("areas", "area", "area ids"),
    ];
    let raw = list(value).ok_or("`areas` should be a list")?;
    // id, title, and the three lists in LISTS' order.
    let mut listed: Vec<(String, String, [Vec<String>; 3])> = Vec::new();
    for (i, a) in raw.iter().enumerate() {
        let id = match a.get("id") {
            Some(Value::String(id)) if a.is_object() && !id.is_empty() => id.clone(),
            _ => return Err(format!("areas[{i}] needs an `id`")),
        };
        if listed.iter().any(|x| x.0 == id) {
            return Err(format!("two areas have the id \"{id}\""));
        }
        let mut lists: [Vec<String>; 3] = Default::default();
        for (k, (key, _, what)) in LISTS.iter().enumerate() {
            let items = match list(a.get(*key)) {
                Some(items) if items.iter().all(Value::is_string) => items,
                _ => return Err(format!("area \"{id}\": `{key}` should be a list of {what}")),
            };
            for item in items.iter().filter_map(Value::as_str) {
                if !lists[k].iter().any(|x| x == item) {
                    lists[k].push(item.to_string());
                }
            }
        }
        let title = a.get("title").and_then(Value::as_str).unwrap_or_default();
        listed.push((id, title.to_string(), lists));
    }
    let area_ids: HashSet<String> = listed.iter().map(|a| a.0.clone()).collect();
    let exists = [node_ids, group_ids, &area_ids];
    let mut parent: [HashMap<String, String>; 3] = Default::default();
    for (id, _, lists) in &mut listed {
        for (k, (_, kind, _)) in LISTS.iter().enumerate() {
            lists[k].retain(|m| exists[k].contains(m));
            for m in &lists[k] {
                if k == 0
                    && let Some(g) = grouped.get(m)
                {
                    return Err(format!(
                        "node \"{m}\" is in group \"{g}\": put the group in area \"{id}\" instead"
                    ));
                }
                if let Some(other) = parent[k].get(m) {
                    return Err(format!(
                        "{kind} \"{m}\" is in two areas, \"{other}\" and \"{id}\""
                    ));
                }
                parent[k].insert(m.clone(), id.clone());
            }
        }
    }
    for (id, _, _) in &listed {
        let mut seen = HashSet::new();
        let mut at = Some(id);
        while let Some(a) = at {
            if !seen.insert(a) {
                return Err(format!("area \"{id}\" is inside itself"));
            }
            at = parent[2].get(a);
        }
    }
    // An area with nothing left goes, and then so may the one it was in.
    let mut kept = area_ids.clone();
    let mut changed = true;
    while changed {
        changed = false;
        for (id, _, lists) in &listed {
            let empty = lists[0].is_empty()
                && lists[1].is_empty()
                && !lists[2].iter().any(|x| kept.contains(x));
            if empty && kept.remove(id) {
                changed = true;
            }
        }
    }
    Ok(listed
        .into_iter()
        .filter(|a| kept.contains(&a.0))
        .map(|(id, title, [nodes, groups, areas])| Area {
            id,
            title,
            nodes,
            groups,
            areas: areas.into_iter().filter(|x| kept.contains(x)).collect(),
        })
        .collect())
}

fn parse_node(i: usize, n: &Map<String, Value>, ids: &mut HashSet<String>) -> Result<Node, String> {
    let id = match n.get("id") {
        Some(Value::String(id)) if !id.is_empty() => id.clone(),
        _ => return Err(format!("nodes[{i}] needs an `id`")),
    };
    if id.starts_with('_') {
        return Err(format!("node \"{id}\": ids starting with _ are reserved"));
    }
    if !ids.insert(id.clone()) {
        return Err(format!("two nodes have the id \"{id}\""));
    }
    let title = match n.get("title") {
        Some(Value::String(t)) if !t.is_empty() => t.clone(),
        _ => return Err(format!("node \"{id}\" needs a `title`")),
    };
    let status =
        parse_status(n.get("status"), &NODE_STATUSES).map_err(|e| format!("node \"{id}\" {e}"))?;
    let text = |field: &str| -> Result<Option<String>, String> {
        match n.get(field) {
            None => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.clone())),
            Some(_) => Err(format!("node \"{id}\": `{field}` should be text")),
        }
    };
    let ticket = text("ticket")?.filter(|t| !t.is_empty());
    let summary = text("summary")?;
    let now = text("now")?.filter(|t| !t.trim().is_empty());
    let legacy_plan = text("plan")?.filter(|p| !p.trim().is_empty());

    let prs_raw =
        list(n.get("prs")).ok_or_else(|| format!("node \"{id}\": `prs` should be a list"))?;
    let mut prs = Vec::new();
    for (j, pr) in prs_raw.iter().enumerate() {
        let at = format!("node \"{id}\" prs[{j}]");
        let pr = pr
            .as_object()
            .ok_or_else(|| format!("{at} should be an object"))?;
        let repo = match pr.get("repo") {
            Some(Value::String(r)) if is_repo(r) => r.clone(),
            _ => return Err(format!("{at} needs `repo` as \"owner/repo\"")),
        };
        let title = match pr.get("title") {
            Some(Value::String(t)) => t.clone(),
            _ => return Err(format!("{at} needs a `title`")),
        };
        let number = match pr.get("number") {
            None | Some(Value::Null) => None,
            Some(v) => Some(
                pr_number(v).ok_or_else(|| format!("{at}: `number` should be the PR's number"))?,
            ),
        };
        let worktree = match pr.get("worktree") {
            None | Some(Value::Null) => None,
            Some(Value::String(w)) if is_worktree_path(w) => Some(w.clone()),
            _ => {
                return Err(format!(
                    "{at}: `worktree` should be the folder's absolute path"
                ));
            }
        };
        prs.push(PlannedPr {
            repo,
            title,
            number,
            worktree,
        });
    }

    let steps_raw =
        list(n.get("steps")).ok_or_else(|| format!("node \"{id}\": `steps` should be a list"))?;
    let mut steps = Vec::new();
    for (j, st) in steps_raw.iter().enumerate() {
        let at = format!("node \"{id}\" steps[{j}]");
        let title = match st.get("title") {
            Some(Value::String(t)) if st.is_object() => t.clone(),
            _ => return Err(format!("{at} needs a `title`")),
        };
        let status =
            parse_status(st.get("status"), &STEP_STATUSES).map_err(|e| format!("{at} {e}"))?;
        let blocked_on = match st.get("blockedOn") {
            None | Some(Value::Null) => None,
            Some(Value::String(b)) => Some(b.clone()).filter(|b| !b.is_empty()),
            Some(_) => return Err(format!("{at}: `blockedOn` should be text")),
        };
        let repo = match st.get("repo") {
            None => None,
            Some(Value::String(r)) if is_repo(r) => Some(r.clone()),
            Some(_) => return Err(format!("{at}: `repo` should be \"owner/repo\"")),
        };
        let commits = match st.get("commits") {
            Some(Value::Array(a)) => a
                .iter()
                .filter_map(|c| c.as_str().map(String::from))
                .collect(),
            _ => vec![],
        };
        steps.push(Step {
            title,
            status,
            blocked_on,
            repo,
            commits,
        });
    }

    Ok(Node {
        id,
        title,
        ticket,
        status,
        summary,
        now,
        legacy_plan,
        prs,
        steps,
    })
}

/// graph.json as the app writes it: two-space JSON and a final newline.
pub fn to_text(graph: &Graph) -> String {
    let mut s = serde_json::to_string_pretty(graph).expect("a graph serializes");
    s.push('\n');
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    const CASES: &str = include_str!("../../../plan-files/graph-cases.json");

    #[test]
    fn reads_graphs_like_the_app() {
        let cases: Vec<Value> = serde_json::from_str(CASES).unwrap();
        assert!(cases.len() > 30);
        for c in cases {
            let name = c["name"].as_str().unwrap();
            let text = match &c["input"] {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            let got = parse_graph(&text);
            match (&c.get("graph"), &c.get("error"), got) {
                (Some(want), _, Ok(g)) => {
                    assert_eq!(&serde_json::to_value(&g).unwrap(), *want, "{name}")
                }
                (_, Some(Value::String(want)), Err(e)) => {
                    assert!(e.starts_with(want.as_str()), "{name}: {e}")
                }
                (_, _, got) => panic!("{name}: got {got:?}"),
            }
        }
    }

    #[test]
    fn round_trips() {
        let g = parse_graph(r#"{"version":1,"nodes":[{"id":"a","title":"A","prs":[{"repo":"o/r","title":"x","number":3}],"steps":[{"title":"s","status":"done","commits":["abc"]},{"title":"t","status":"blocked","blockedOn":"design team"}]}],"edges":[]}"#).unwrap();
        assert_eq!(
            g.nodes[0].steps[1].blocked_on.as_deref(),
            Some("design team")
        );
        assert_eq!(parse_graph(&to_text(&g)).unwrap(), g);
        assert!(to_text(&g).ends_with("}\n"));
    }

    #[test]
    fn repos() {
        assert!(is_repo("acmeCo/web-app"));
        assert!(is_repo("o/r.js"));
        assert!(!is_repo("web-app"));
        assert!(!is_repo("o/"));
        assert!(!is_repo("o/r/x"));
        assert!(!is_repo("../x"));
        assert!(!is_repo("o/.."));
        assert!(!is_repo("o/."));
        assert!(is_repo("o/.github"));
    }
}
