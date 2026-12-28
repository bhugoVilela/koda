//! Catching up on what changed, from the journal, without re-reading the
//! plan: the briefing's "Since you last looked", and the line Koda adds to a
//! Claude's turn (a UserPromptSubmit hook, `koda prime --turn`) when others
//! changed the plan since its last one.
//!
//! A Claude's last look is kept per conversation (`status/<session>.looked`,
//! lookups::last_look): a briefing, a turn and an unnarrowed `koda changes`
//! each move it on. A new conversation starts from the latest look of the
//! plan's other conversations in the same role, so a fresh planner hears what
//! happened since the last planner looked.

use serde_json::Value;

use crate::journal;
use crate::lookups;
use crate::messages::{Session, Target, sessions, sessions_for};
use crate::plan::Plan;

/// Events a briefing's "Since you last looked" shows at most: the newest.
pub const BRIEFING_EVENTS: usize = 12;

/// The turn's line, at most (characters).
pub const TURN_LIMIT: usize = 320;

/// When this conversation last looked at the changes: its own last look,
/// else (a new conversation) the latest one of the plan's conversations in
/// the same role (ms).
pub fn last_look(p: &Plan, all: &[Session], session: &str, target: &Target) -> Option<u128> {
    lookups::last_look(p, session).or_else(|| {
        sessions_for(all, target)
            .iter()
            .filter(|s| s.id != session)
            .filter_map(|s| lookups::last_look(p, &s.id))
            .max()
    })
}

/// Whether an entry is about what `target` follows: the planner the whole
/// plan; a task Claude its own subtask, and plan-wide entries when `plan_wide`.
pub fn follows(target: &Target, e: &Value, plan_wide: bool) -> bool {
    match target {
        Target::Plan => true,
        Target::Subtask(id) => e["subtask"] == id.as_str() || (plan_wide && e["subtask"].is_null()),
    }
}

/// Not done by this conversation itself: it knows its own changes.
pub fn by_other(e: &Value, session: &str) -> bool {
    e["by"]["session"].as_str() != Some(session)
}

/// Written after `t` (ms).
pub fn after(e: &Value, t: u128) -> bool {
    e["at"]
        .as_str()
        .and_then(journal::ms_of)
        .is_some_and(|at| at > t)
}

/// A message to this Claude: it arrives in its conversation by itself.
fn to_me(e: &Value, target: &Target) -> bool {
    e["kind"] == "message"
        && match target {
            Target::Plan => e["data"]["to"] == "plan",
            Target::Subtask(id) => e["data"]["to"] == id.as_str(),
        }
}

/// The briefing's journal part for a Claude whose last look was at `since`
/// (ms; None: it never looked, or its context is gone, so what happened
/// lately). Entries for the planner still open come first (a task Claude
/// sees what was logged about its subtask or the whole plan since it
/// looked), then others' changes, the newest BRIEFING_EVENTS, with how to see
/// the rest. Not cut: the briefing fits it.
pub fn briefing_part(
    all: &[Value],
    target: &Target,
    session: Option<&str>,
    since: Option<u128>,
) -> Option<String> {
    let open = journal::open_ids(all);
    let new = |e: &Value| since.is_none_or(|t| after(e, t));
    let first: Vec<Value> = match target {
        Target::Plan => journal::unhandled(all),
        Target::Subtask(_) => all
            .iter()
            .filter(|e| journal::is_for_planner(e) && follows(target, e, true) && new(e))
            .cloned()
            .collect(),
    };
    let first = &first[first.len().saturating_sub(10)..];
    let events: Vec<Value> = all
        .iter()
        .filter(|e| {
            journal::is_event(e)
                && follows(target, e, true)
                && new(e)
                // After a compaction its own changes are gone from its context too.
                && (since.is_none() || session.is_none_or(|s| by_other(e, s)))
        })
        .cloned()
        .collect();
    let skip = events.len().saturating_sub(BRIEFING_EVENTS);
    let shown = &events[skip..];

    let mut text = String::new();
    if !first.is_empty() {
        text.push_str(match target {
            Target::Plan => {
                "For you, not handled yet (`koda log --handled <id>` once it's in memory.md or acted on):\n"
            }
            Target::Subtask(_) => "Logged for the plan's Claude:\n",
        });
        text.push_str(&journal::describe(first, &open));
    }
    if !shown.is_empty() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(match (since, target) {
            (Some(_), Target::Plan) => "What others changed:\n",
            (Some(_), Target::Subtask(_)) => {
                "What others changed, on your subtask and plan-wide:\n"
            }
            (None, _) => "What happened:\n",
        });
        if skip > 0 {
            text.push_str(&format!(
                "({skip} earlier not shown: `koda changes --since {}`)\n",
                since.map_or_else(|| "7d".to_string(), crate::plan::iso)
            ));
        }
        text.push_str(&lookups::compact(shown, &open));
    }
    match since {
        Some(t) => {
            let when = lookups::day_time(&crate::plan::iso(t));
            if text.is_empty() {
                text = "Nothing changed.\n".into();
            }
            Some(format!("## Since you last looked ({when})\n{text}"))
        }
        None if text.is_empty() => None,
        None => Some(format!("## Lately in the journal\n{text}")),
    }
}

/// Whether the turn's line tells `target` about an entry: anything others
/// wrote that it follows (a task Claude: only its own subtask), but not
/// tidies, handled marks or messages to it.
fn for_turn_line(e: &Value, target: &Target, session: &str) -> bool {
    !journal::is_tidy(e)
        && e["kind"] != journal::HANDLED
        && by_other(e, session)
        && follows(target, e, false)
        && !to_me(e, target)
}

/// When the journal was last written (ms), to skip reading it on a quiet turn.
fn journal_written(p: &Plan) -> Option<u128> {
    let m = std::fs::metadata(p.dir.join(journal::FILE))
        .ok()?
        .modified()
        .ok()?;
    Some(m.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis())
}

/// For the UserPromptSubmit hook: one short line on what others changed
/// since this conversation's last look, or None (nothing added) when nothing
/// did or it isn't one of this plan's conversations. Moves its last look to
/// `now`. A quiet turn costs one stat of the journal.
pub fn for_turn(p: &Plan, input: &Value, now: u128) -> Option<String> {
    let session = input["session_id"].as_str()?;
    let last = lookups::last_look(p, session);
    if let Some(t) = last
        && journal_written(p).is_none_or(|w| w <= t)
    {
        return None;
    }
    let all_sessions = sessions(p);
    let target = crate::prime::whose(&all_sessions, session)?;
    lookups::mark_look(p, session, now);
    // Never looked (started before Koda kept looks): from now on.
    let t = last?;
    let all = journal::entries(p).ok()?;
    let found: Vec<&Value> = all
        .iter()
        .filter(|e| after(e, t) && for_turn_line(e, &target, session))
        .collect();
    turn_line(&found)
}

/// `Koda: since your last turn, user: "Search box" todo → in_progress · GitHub: … (`koda changes` for more)`,
/// within TURN_LIMIT, newest last; what doesn't fit is counted.
pub fn turn_line(found: &[&Value]) -> Option<String> {
    if found.is_empty() {
        return None;
    }
    let head = "Koda: since your last turn, ";
    let tail = " (`koda changes` for more)";
    let items: Vec<String> = found
        .iter()
        .map(|e| {
            format!(
                "{}: {}",
                lookups::who(e),
                journal::first_line(e["text"].as_str().unwrap_or_default(), 120)
            )
        })
        .collect();
    let room = TURN_LIMIT - head.chars().count() - tail.chars().count();
    let len = |t: &str| t.chars().count();
    let mut out = String::new();
    for (i, item) in items.iter().enumerate() {
        let sep = if i == 0 { "" } else { " · " };
        let left = items.len() - i - 1;
        let more = if left > 0 {
            format!(" · +{left} more")
        } else {
            String::new()
        };
        if len(&out) + len(sep) + len(item) + len(&more) > room {
            if i == 0 {
                // The first alone is too long: shorten it.
                let keep = room.saturating_sub(len(&more) + 1);
                out = format!("{}…{more}", item.chars().take(keep).collect::<String>());
            } else {
                // The last round made sure this fits.
                out += &format!(" · +{} more", items.len() - i);
            }
            break;
        }
        out += sep;
        out += item;
    }
    Some(format!("{head}{out}{tail}"))
}

/// The UserPromptSubmit hook's JSON answer carrying `text` as context.
pub fn turn_answer(text: &str) -> String {
    serde_json::json!({
        "hookSpecificOutput": { "hookEventName": "UserPromptSubmit", "additionalContext": text }
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::{By, Event, Role, record_one};
    use serde_json::json;

    fn plan() -> Plan {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("koda-catchup-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("status")).unwrap();
        let p = Plan {
            id: "t".into(),
            dir,
        };
        p.write(
            "sessions.json",
            r#"[{"id":"p1","kind":"first","lastOpenedAt":""},{"id":"p2","kind":"fresh","lastOpenedAt":""},
                {"id":"t1","kind":"task","node":"search","lastOpenedAt":""}]"#,
        )
        .unwrap();
        p
    }

    fn by(role: Role, session: Option<&str>) -> By {
        By {
            who: "someone".into(),
            role,
            session: session.map(String::from),
        }
    }

    fn tick() {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }

    fn turn(p: &Plan, session: &str) -> Option<String> {
        for_turn(p, &json!({ "session_id": session }), crate::plan::now_ms())
    }

    #[test]
    fn a_turn_tells_others_changes_once() {
        let p = plan();
        // No look yet: it starts looking now, and says nothing.
        assert_eq!(turn(&p, "p1"), None);
        assert_eq!(turn(&p, "t1"), None);
        assert!(lookups::last_look(&p, "p1").is_some());
        // A quiet turn: nothing.
        tick();
        assert_eq!(turn(&p, "p1"), None);
        tick();
        let user = By::user_in_app();
        record_one(
            &p,
            &user,
            Event::new(
                "subtask.status",
                Some("search"),
                "\"Search box\": todo → in_progress",
            ),
        );
        record_one(
            &p,
            &by(Role::Plan, Some("p1")),
            Event::new("spec", Some("search"), "\"Search box\": spec written by me"),
        );
        record_one(
            &p,
            &By::github(),
            Event::new(
                "github.approved",
                Some("tidy"),
                "acme/web#12 approved: \"Tidy\"",
            ),
        );
        let task = by(Role::Task("search".into()), Some("t1"));
        record_one(
            &p,
            &task,
            Event::new(
                "step.status",
                Some("search"),
                "\"Search box\": step 1 \"Input\" done, abc1234",
            ),
        );
        record_one(
            &p,
            &task,
            Event::new("message", Some("search"), "→ the plan's Claude: done")
                .with(json!({"to": "plan"})),
        );
        record_one(&p, &user, Event::new("tidy", None, "Tidied the memory."));

        let line = turn(&p, "p1").unwrap();
        assert!(
            line.starts_with(
                "Koda: since your last turn, user: \"Search box\": todo → in_progress"
            ),
            "{line}"
        );
        assert!(
            line.contains("GitHub: acme/web#12 approved")
                && line.contains("its Claude: \"Search box\": step 1 \"Input\" done, abc1234")
                && line.ends_with("(`koda changes` for more)"),
            "{line}"
        );
        // Not its own, not a message that reaches it anyway, not a tidy.
        assert!(
            !line.contains("by me")
                && !line.contains("→ the plan's Claude")
                && !line.contains("Tidied"),
            "{line}"
        );
        // Told once.
        assert_eq!(turn(&p, "p1"), None);

        // A task Claude: others' changes on its own subtask only.
        let line = turn(&p, "t1").unwrap();
        assert!(
            line.contains("user: \"Search box\"")
                && line.contains("planner: \"Search box\": spec written"),
            "{line}"
        );
        assert!(
            !line.contains("GitHub") && !line.contains("step 1"),
            "{line}"
        );

        // Not one of this plan's conversations: nothing, and no look kept.
        assert_eq!(turn(&p, "zz"), None);
        assert!(lookups::last_look(&p, "zz").is_none());
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn a_turn_line_stays_short() {
        let many: Vec<Value> = (0..30)
            .map(|i| json!({"kind": "step.status", "by": {"role": "user"}, "text": format!("\"Subtask {i}\": step {i} \"{}\" done", "x".repeat(40))}))
            .collect();
        let refs: Vec<&Value> = many.iter().collect();
        let line = turn_line(&refs).unwrap();
        assert!(
            line.chars().count() <= TURN_LIMIT,
            "{}",
            line.chars().count()
        );
        assert!(line.contains(" more (`koda changes` for more)"), "{line}");
        let shown = line.matches("user: ").count();
        assert!(line.contains(&format!("+{} more", 30 - shown)), "{line}");

        let long = [json!({"kind": "spec", "by": {"role": "user"}, "text": "y".repeat(400)})];
        let line = turn_line(&[&long[0], &many[0]]).unwrap();
        // Each change is cut to a short line.
        assert!(
            line.chars().count() <= TURN_LIMIT
                && line.contains("y …")
                && line.contains("Subtask 0"),
            "{line}"
        );
        assert_eq!(turn_line(&[]), None);
    }

    #[test]
    fn a_new_conversation_starts_from_its_roles_last_look() {
        let p = plan();
        let all = sessions(&p);
        assert_eq!(last_look(&p, &all, "p2", &Target::Plan), None);
        lookups::mark_look(&p, "p1", 1_000);
        lookups::mark_look(&p, "t1", 5_000);
        assert_eq!(last_look(&p, &all, "p2", &Target::Plan), Some(1_000));
        // Its own look wins once it has one.
        lookups::mark_look(&p, "p2", 500);
        assert_eq!(last_look(&p, &all, "p2", &Target::Plan), Some(500));
        let _ = std::fs::remove_dir_all(&p.dir);
    }

    #[test]
    fn the_briefing_says_what_changed_since_the_last_look() {
        let e = |at: &str, kind: &str, subtask: Option<&str>, session: Option<&str>, text: &str| {
            let mut v = json!({"id": format!("l{at}"), "at": at, "kind": kind, "subtask": subtask, "text": text,
                               "by": {"who": "x", "role": if session.is_some() { "plan" } else { "user" }}});
            if let Some(s) = session {
                v["by"]["session"] = json!(s);
            }
            v
        };
        let all = vec![
            e(
                "2026-12-13T10:00:00.000Z",
                "spec",
                Some("search"),
                None,
                "old",
            ),
            e(
                "2026-12-13T12:00:00.000Z",
                "subtask.status",
                Some("search"),
                None,
                "user's change",
            ),
            e(
                "2026-12-13T12:01:00.000Z",
                "spec",
                Some("tidy"),
                Some("p1"),
                "my own",
            ),
            e(
                "2026-12-13T12:02:00.000Z",
                "area.added",
                None,
                Some("p9"),
                "another planner",
            ),
        ];
        let since = journal::ms_of("2026-12-13T11:00:00.000Z");
        let text = briefing_part(&all, &Target::Plan, Some("p1"), since).unwrap();
        assert!(
            text.starts_with("## Since you last looked (2026-12-13 11:00)\nWhat others changed:\n"),
            "{text}"
        );
        assert!(
            text.contains("user's change") && text.contains("another planner"),
            "{text}"
        );
        assert!(!text.contains("old") && !text.contains("my own"), "{text}");

        // A task Claude: its subtask and plan-wide.
        let t = Target::Subtask("search".into());
        let text = briefing_part(&all, &t, Some("t1"), since).unwrap();
        assert!(
            text.contains("user's change")
                && text.contains("another planner")
                && !text.contains("my own"),
            "{text}"
        );

        // Nothing new: it says so.
        let later = journal::ms_of("2026-12-13T13:00:00.000Z");
        assert_eq!(
            briefing_part(&all, &Target::Plan, Some("p1"), later).unwrap(),
            "## Since you last looked (2026-12-13 13:00)\nNothing changed.\n"
        );
        // Never looked (or compacted): what happened lately, its own included.
        let text = briefing_part(&all, &Target::Plan, Some("p1"), None).unwrap();
        assert!(
            text.starts_with("## Lately in the journal\nWhat happened:\n")
                && text.contains("my own"),
            "{text}"
        );

        // Many: the newest, and how to see the rest.
        let many: Vec<Value> = (0..20)
            .map(|i| {
                e(
                    &format!("2026-12-13T12:{i:02}:00.000Z"),
                    "spec",
                    None,
                    None,
                    &format!("change {i}"),
                )
            })
            .collect();
        let text = briefing_part(&many, &Target::Plan, Some("p1"), since).unwrap();
        assert!(
            text.contains("(8 earlier not shown: `koda changes --since 2026-12-13T11:00:00.000Z`)"),
            "{text}"
        );
        assert!(
            text.contains("change 19") && !text.contains("change 7\n"),
            "{text}"
        );
    }
}
