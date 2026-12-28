//! The plan's PRs as the app last fetched them from GitHub, for the CLI.
//!
//! The app polls GitHub; the `koda` CLI doesn't. After each poll the app gives
//! a plan its PRs' states (`journal::record_github`), and they're kept in
//! `.claude/pr-state.json` by `owner/repo#n`: state, draft, review decision,
//! CI, unresolved threads, mergeable, last commit and when they were fetched. `koda show`
//! reads them with their age, so a Claude knows how fresh they are, and says
//! so when there's nothing.

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use crate::graph::PlannedPr;
use crate::journal::{PrSeen, ms_of};
use crate::plan::Plan;

pub const FILE: &str = ".claude/pr-state.json";

/// A numbered PR the app hasn't fetched (since this version, or at all).
pub const NOT_FETCHED: &str = "state not fetched yet";

/// What to say once when some PR's state is missing.
pub const NOT_FETCHED_WHY: &str = "PR states come from the Koda app's GitHub checks: yours and those on your board at every check, others while the plan is open in Koda.";

/// Keep what the app fetched. PRs it didn't send this time keep what they had
/// (a PR the app no longer follows stays as it was last seen, with its age).
/// Only PRs with a fetch time are kept: without one, the age would be a guess.
/// The caller holds the plan's lock.
pub fn remember(p: &Plan, prs: &[PrSeen]) -> Result<(), String> {
    let old = known(p);
    let mut all = old.clone();
    for pr in prs {
        let Some(at) = &pr.fetched_at else { continue };
        let mut v = json!({ "title": pr.title, "state": pr.state, "fetchedAt": at });
        if let Some(s) = &pr.subtask {
            v["subtask"] = json!(s);
        }
        if let Some(d) = pr.draft {
            v["draft"] = json!(d);
        }
        if let Some(r) = &pr.review_decision {
            v["reviewDecision"] = json!(r);
        }
        if let Some(c) = &pr.ci {
            v["ci"] = json!(c);
        }
        if let Some(u) = pr.unresolved {
            v["unresolved"] = json!(u);
        }
        if let Some(m) = &pr.mergeable {
            v["mergeable"] = json!(m);
        }
        if let Some(h) = &pr.head {
            v["head"] = json!(h);
        }
        all.insert(format!("{}#{}", pr.repo, pr.number), v);
    }
    if all == old {
        return Ok(());
    }
    let _ = std::fs::create_dir_all(p.dir.join(".claude"));
    let text = serde_json::to_string_pretty(&Value::Object(all)).unwrap_or_default();
    p.write(FILE, &format!("{text}\n"))
}

/// What the app last fetched, by `owner/repo#n`.
pub fn known(p: &Plan) -> Map<String, Value> {
    p.read(FILE)
        .ok()
        .flatten()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

/// The merged PRs' numbers, by their last commit as GitHub has it.
pub fn merged_heads(p: &Plan) -> HashMap<String, u64> {
    known(p)
        .iter()
        .filter(|(_, v)| v["state"] == "merged")
        .filter_map(|(key, v)| {
            let number = key.rsplit_once('#')?.1.parse().ok()?;
            Some((v["head"].as_str()?.to_string(), number))
        })
        .collect()
}

/// How long ago, shortly: just now, 5m, 3h, 2d.
pub fn ago(then_ms: u128, now_ms: u128) -> String {
    let mins = now_ms.saturating_sub(then_ms) / 60_000;
    match mins {
        0 => "just now".into(),
        m if m < 60 => format!("{m}m ago"),
        m if m < 48 * 60 => format!("{}h ago", m / 60),
        m => format!("{}d ago", m / (24 * 60)),
    }
}

/// A PR's live state in a few words, with its age: `open, approved, CI
/// passing, 2 unresolved threads (3m ago)`. A planned PR is `planned`; one
/// the app hasn't fetched says so.
pub fn live(pr: &PlannedPr, known: &Map<String, Value>, now_ms: u128) -> String {
    let Some(n) = pr.number else {
        return "planned".into();
    };
    let key = format!("{}#{n}", pr.repo);
    let found = known.get(&key).or_else(|| {
        // The plan may spell the repo differently from GitHub.
        known
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(&key))
            .map(|(_, v)| v)
    });
    let Some(v) = found else {
        return NOT_FETCHED.into();
    };
    let mut words = describe(v);
    if let Some(at) = v["fetchedAt"].as_str().and_then(ms_of) {
        words += &format!(" ({})", ago(at, now_ms));
    }
    words
}

/// The state in words, without its age.
pub fn describe(v: &Value) -> String {
    let s = |k: &str| v[k].as_str().unwrap_or_default();
    match s("state") {
        "merged" => return "merged".into(),
        "closed" => return "closed without merging".into(),
        _ => {}
    }
    let mut words = vec![if v["draft"] == true { "draft" } else { "open" }.to_string()];
    let review = match (s("reviewDecision"), s("state")) {
        ("APPROVED", _) | (_, "approved") => Some("approved"),
        ("CHANGES_REQUESTED", _) | (_, "changes_requested") => Some("changes requested"),
        ("REVIEW_REQUIRED", _) => Some("awaiting review"),
        _ => None,
    };
    words.extend(review.map(String::from));
    let ci = match s("ci") {
        "SUCCESS" => Some("CI passing"),
        "FAILURE" | "ERROR" => Some("CI failing"),
        "PENDING" | "EXPECTED" => Some("CI running"),
        _ => None,
    };
    words.extend(ci.map(String::from));
    match v["unresolved"].as_u64() {
        Some(1) => words.push("1 unresolved thread".into()),
        Some(n) if n > 1 => words.push(format!("{n} unresolved threads")),
        _ => {}
    }
    if s("mergeable") == "CONFLICTING" {
        words.push("conflicts with its base".into());
    }
    words.join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan() -> Plan {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("koda-prs-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Plan {
            id: "t".into(),
            dir,
        }
    }

    fn seen(number: u64, state: &str, at: Option<&str>) -> PrSeen {
        serde_json::from_value(json!({
            "repo": "o/fe", "number": number, "title": "T", "state": state,
            "subtask": "s", "reviewDecision": "APPROVED", "ci": "FAILURE",
            "unresolved": 2, "mergeable": "CONFLICTING", "fetchedAt": at,
            "head": format!("sha{number}"),
        }))
        .unwrap()
    }

    fn pr(number: Option<u64>) -> PlannedPr {
        PlannedPr {
            repo: "o/fe".into(),
            title: "T".into(),
            number,
            worktree: None,
        }
    }

    const NOW: &str = "2026-12-13T12:00:00Z";

    #[test]
    fn keeps_what_the_app_fetched_with_its_age() {
        let p = plan();
        remember(&p, &[seen(7, "approved", Some("2026-12-13T11:57:00.000Z"))]).unwrap();
        // A later poll that doesn't send #7 keeps it; one without a time isn't kept.
        remember(&p, &[seen(8, "merged", None)]).unwrap();
        let k = known(&p);
        assert_eq!(k.len(), 1);
        let now = ms_of(NOW).unwrap();
        assert_eq!(
            live(&pr(Some(7)), &k, now),
            "open, approved, CI failing, 2 unresolved threads, conflicts with its base (3m ago)"
        );
        assert_eq!(live(&pr(None), &k, now), "planned");
        assert!(live(&pr(Some(8)), &k, now).starts_with("state not fetched yet"));
    }

    #[test]
    fn knows_merged_prs_by_their_last_commit() {
        let p = plan();
        let at = Some("2026-12-13T11:57:00.000Z");
        let mut old = seen(6, "merged", at);
        old.head = None;
        let prs = [
            old,
            seen(7, "merged", at),
            seen(8, "closed", at),
            seen(9, "open", at),
        ];
        remember(&p, &prs).unwrap();
        assert_eq!(merged_heads(&p), HashMap::from([("sha7".to_string(), 7)]));
    }

    #[test]
    fn says_merged_and_closed_plainly() {
        assert_eq!(
            describe(&json!({ "state": "merged", "ci": "FAILURE" })),
            "merged"
        );
        assert_eq!(
            describe(&json!({ "state": "closed" })),
            "closed without merging"
        );
        assert_eq!(
            describe(
                &json!({ "state": "open", "draft": true, "reviewDecision": "REVIEW_REQUIRED", "ci": "PENDING" })
            ),
            "draft, awaiting review, CI running"
        );
    }

    #[test]
    fn ages_read_shortly() {
        let now = ms_of(NOW).unwrap();
        let back = |mins: u128| now - mins * 60_000;
        assert_eq!(ago(back(0), now), "just now");
        assert_eq!(ago(back(5), now), "5m ago");
        assert_eq!(ago(back(180), now), "3h ago");
        assert_eq!(ago(back(3 * 24 * 60), now), "3d ago");
    }
}
