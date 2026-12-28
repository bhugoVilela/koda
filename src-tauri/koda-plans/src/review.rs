//! `koda review`: the conversation of a Koda review (the one the Review page's
//! "Open in terminal" resumes) lists and changes the findings Koda shows, after
//! agreeing the change with the user. Requests go to the running app, which
//! owns the review rounds; it checks each change and applies it to the PR's
//! latest round in place (src/lib/reviewEdits.ts). When Koda opens the
//! conversation, a SessionStart hook (`koda review brief`) tells it how.

use std::io::Read;
use std::time::Duration;

use clap::{Args, Subcommand};
use serde_json::{Map, Value, json};

use crate::app;
use crate::cli::parse_pr;

#[derive(Subcommand)]
pub enum ReviewCommand {
    /// The latest round's findings: id, severity, title, where, and whether
    /// it's posted, fixed, dismissed or changed in the conversation.
    List {
        /// The PR, as owner/repo#123 (or its URL).
        pr: String,
        /// Every field of every finding, as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Add a finding. It needs --severity, --title, --explanation and --comment;
    /// Koda gives it an id (C1, C2…).
    Add {
        /// The PR, as owner/repo#123 (or its URL).
        pr: String,
        #[command(flatten)]
        fields: FindingArgs,
    },
    /// Change a finding's fields, by its id. Not one that's posted. A new
    /// --comment doesn't overwrite the user's own words in their draft: Koda
    /// offers it beside them.
    Update {
        /// The PR, as owner/repo#123 (or its URL).
        pr: String,
        /// The finding's id (`koda review list`).
        id: String,
        #[command(flatten)]
        fields: FindingArgs,
    },
    /// Dismiss a finding, saying why: Koda hides it (the user can restore it)
    /// and a follow-up review won't raise it again unless new changes make it
    /// matter. Not one that's posted.
    Dismiss {
        /// The PR, as owner/repo#123 (or its URL).
        pr: String,
        /// The finding's id (`koda review list`).
        id: String,
        /// Why, in a line: the user sees it beside the dismissed finding.
        #[arg(long)]
        reason: String,
    },
    /// Bring back a dismissed finding.
    Restore {
        /// The PR, as owner/repo#123 (or its URL).
        pr: String,
        /// The finding's id (`koda review list`).
        id: String,
    },
    /// What Koda tells a review's conversation when it opens it: how to use
    /// `koda review`, and the findings now. `--hook` answers as a SessionStart hook.
    #[command(hide = true)]
    Brief {
        pr: String,
        #[arg(long)]
        hook: bool,
    },
}

/// A finding's fields, each optional. `-` reads one of them from stdin.
#[derive(Args, Default)]
pub struct FindingArgs {
    /// high, medium, low or nit.
    #[arg(long)]
    severity: Option<String>,
    #[arg(long)]
    title: Option<String>,
    /// Path from the repository root; empty to clear it.
    #[arg(long)]
    file: Option<String>,
    /// Line in the PR head's version of the file; `none` to clear it.
    #[arg(long)]
    line: Option<String>,
    /// Why it matters, for the reviewer (Markdown).
    #[arg(long, allow_hyphen_values = true)]
    explanation: Option<String>,
    /// How to fix it (Markdown); empty to clear it.
    #[arg(long, allow_hyphen_values = true)]
    suggestion: Option<String>,
    /// The comment to post, written to the PR's author (Markdown).
    #[arg(long, allow_hyphen_values = true)]
    comment: Option<String>,
}

/// The fields as the app takes them; `read` gives stdin for the one given as `-`.
fn fields_json(
    a: &FindingArgs,
    read: impl FnOnce() -> Result<String, String>,
) -> Result<Map<String, Value>, String> {
    let texts = [
        ("severity", &a.severity),
        ("title", &a.title),
        ("file", &a.file),
        ("explanation", &a.explanation),
        ("suggestion", &a.suggestion),
        ("comment", &a.comment),
    ];
    if texts
        .iter()
        .filter(|(_, v)| v.as_deref() == Some("-"))
        .count()
        > 1
    {
        return Err("Only one field can come from stdin (`-`).".into());
    }
    let mut read = Some(read);
    let mut out = Map::new();
    for (name, v) in texts {
        let Some(v) = v else { continue };
        let v = if v == "-" {
            (read.take().expect("one field from stdin"))()?
        } else {
            v.clone()
        };
        out.insert(name.into(), json!(v.trim()));
    }
    if let Some(line) = &a.line {
        let v = match line.trim() {
            "" | "none" => Value::Null,
            n => json!(
                n.parse::<u64>()
                    .ok()
                    .filter(|&n| n > 0)
                    .ok_or_else(|| format!("--line {n} isn't a line number (or `none`)."))?
            ),
        };
        out.insert("line".into(), v);
    }
    Ok(out)
}

fn stdin() -> Result<String, String> {
    let mut s = String::new();
    std::io::stdin()
        .read_to_string(&mut s)
        .map_err(|e| format!("couldn't read stdin: {e}"))?;
    Ok(s)
}

/// What a command asks the app.
fn request(cmd: &ReviewCommand) -> Result<Value, String> {
    let base = |pr: &str, action: &str| -> Result<Value, String> {
        let (repo, number) = parse_pr(pr)?;
        Ok(json!({ "cmd": "review", "action": action, "repo": repo, "number": number }))
    };
    Ok(match cmd {
        ReviewCommand::List { pr, .. } | ReviewCommand::Brief { pr, .. } => base(pr, "list")?,
        ReviewCommand::Add { pr, fields } => {
            let mut r = base(pr, "add")?;
            r["fields"] = Value::Object(fields_json(fields, stdin)?);
            r
        }
        ReviewCommand::Update { pr, id, fields } => {
            let mut r = base(pr, "update")?;
            let fields = fields_json(fields, stdin)?;
            if fields.is_empty() {
                return Err(
                    "Give at least one field to change (`koda review update --help`).".into(),
                );
            }
            r["id"] = json!(id.trim());
            r["fields"] = Value::Object(fields);
            r
        }
        ReviewCommand::Dismiss { pr, id, reason } => {
            let mut r = base(pr, "dismiss")?;
            r["id"] = json!(id.trim());
            r["reason"] = json!(reason.trim());
            r
        }
        ReviewCommand::Restore { pr, id } => {
            let mut r = base(pr, "restore")?;
            r["id"] = json!(id.trim());
            r
        }
    })
}

fn ask(req: &Value) -> Result<Value, String> {
    app::request(&crate::data_dir(), req, Duration::from_secs(20)).map_err(|e| e.to_string())
}

/// One finding in a line: id, severity, title, where, and its state.
fn finding_line(f: &Value) -> String {
    let s = |k: &str| f[k].as_str().unwrap_or_default();
    let place = match (f["file"].as_str(), f["line"].as_u64()) {
        (Some(file), Some(line)) => format!("  ({file}:{line})"),
        (Some(file), None) => format!("  ({file})"),
        _ => String::new(),
    };
    let c = &f["conversation"];
    let mut marks = Vec::new();
    if f["posted"] == true {
        marks.push("posted".to_string());
    }
    if s("status") == "fixed" {
        marks.push("fixed".into());
    }
    if let Some(reason) = c["dismissed"]["reason"].as_str() {
        marks.push(format!("dismissed: {reason}"));
    }
    if c["added"] == true {
        marks.push("added in the conversation".into());
    } else if let Some(was) = c["was"].as_object().filter(|w| !w.is_empty()) {
        let fields: Vec<&str> = was.keys().map(String::as_str).collect();
        marks.push(format!(
            "changed in the conversation: {}",
            fields.join(", ")
        ));
    }
    if c["offered"] == true {
        marks.push("new comment offered beside the user's".into());
    } else if f["draftEdited"] == true {
        marks.push("the user edited its comment".into());
    }
    let marks = if marks.is_empty() {
        String::new()
    } else {
        format!("  [{}]", marks.join("; "))
    };
    format!(
        "  {:<4} {:<6}  {}{place}{marks}",
        s("id"),
        s("severity"),
        s("title")
    )
}

/// `koda review list`: the round and its findings, a line each.
fn list_text(pr: &str, answer: &Value) -> String {
    let sha = answer["sha"].as_str().unwrap_or_default();
    let head = format!(
        "{pr}, round {} at {}:",
        answer["round"],
        &sha[..sha.len().min(7)]
    );
    let lines: Vec<String> = answer["findings"]
        .as_array()
        .map(|fs| fs.iter().map(finding_line).collect())
        .unwrap_or_default();
    if lines.is_empty() {
        format!("{head}\n  (no findings)\n")
    } else {
        format!("{head}\n{}\n", lines.join("\n"))
    }
}

/// The findings' share of the brief, at most.
const LIST_MAX: usize = 6_000;

/// What the review's conversation is told when Koda opens it.
pub fn brief_text(pr: &str, answer: Option<&Value>) -> String {
    let findings = match answer {
        Some(a) => {
            let mut list = list_text(pr, a);
            // Within Claude Code's cap on a hook's context, with room for the rest.
            if list.len() > LIST_MAX {
                let cut = list[..LIST_MAX].rfind('\n').unwrap_or(0);
                list = format!("{}\n  … (`koda review list` has them all)\n", &list[..cut]);
            }
            format!("Its findings now:\n{list}")
        }
        None => {
            "(Koda couldn't list its findings just now: `koda review list` shows them.)\n".into()
        }
    };
    format!(
        "# Koda: this review's findings\n\n\
This conversation is the review Koda shows for {pr} on its Review page. When you and the \
user conclude that a finding should change, be dropped, or that one is missing, you can make \
the page say so with `koda review`. Agree each change with the user here first: never change \
findings on your own.\n\n\
Changes go into the latest round in place. Added and changed findings get a \"from the \
conversation\" tag; a dismissed one is hidden, and the user can restore it. A follow-up review \
takes changed findings as they now are, and won't raise dismissed ones again unless new \
changes make them matter, so give a real reason. Posted findings can't be \
changed. If the user has edited a finding's comment, a new --comment is offered beside their \
words rather than replacing them.\n\n\
```\n\
koda review list {pr}\n\
koda review update {pr} F2 --severity low --comment \"…\"\n\
koda review add {pr} --severity medium --title \"…\" --file src/x.ts --line 42 --explanation \"…\" --comment \"…\"\n\
koda review dismiss {pr} F3 --reason \"…\"\n\
koda review restore {pr} F3\n\
```\n\n\
Fields: --severity (high, medium, low, nit), --title, --file, --line (`none` clears), \
--explanation and --suggestion (for the user), --comment (to post, written to the PR's \
author). Markdown is fine; `-` reads one field from stdin. `koda help reviews` has the rest.\n\n\
{findings}"
    )
}

pub fn run(cmd: ReviewCommand) -> Result<(), String> {
    let req = request(&cmd)?;
    match &cmd {
        ReviewCommand::Brief { pr, hook } => {
            let answer = ask(&req).ok();
            let text = brief_text(pr, answer.as_ref());
            if *hook {
                println!("{}", crate::prime::hook_answer(&text));
            } else {
                print!("{text}");
            }
        }
        ReviewCommand::List { pr, json } => {
            let answer = ask(&req)?;
            if *json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&answer["findings"]).unwrap_or_default()
                );
            } else {
                print!("{}", list_text(pr, &answer));
            }
        }
        ReviewCommand::Add { pr, .. }
        | ReviewCommand::Update { pr, .. }
        | ReviewCommand::Dismiss { pr, .. }
        | ReviewCommand::Restore { pr, .. } => {
            let answer = ask(&req)?;
            let id = answer["finding"].as_str().unwrap_or("the finding");
            let done = match &cmd {
                ReviewCommand::Add { .. } => format!("Added {id} to {pr}'s review"),
                ReviewCommand::Update { .. } => format!("Updated {id}"),
                ReviewCommand::Dismiss { .. } => format!("Dismissed {id}"),
                _ => format!("Restored {id}"),
            };
            match answer["note"].as_str() {
                Some(note) if note.contains("nothing changed") => println!("{note}"),
                Some(note) => println!("{done}. {note}"),
                None => println!("{done}: Koda's Review page shows it."),
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(f: impl FnOnce(&mut FindingArgs)) -> FindingArgs {
        let mut a = FindingArgs::default();
        f(&mut a);
        a
    }

    #[test]
    fn fields_as_the_app_takes_them() {
        let a = args(|a| {
            a.severity = Some("low".into());
            a.file = Some("".into());
            a.line = Some("none".into());
            a.comment = Some("-".into());
        });
        let f = fields_json(&a, || Ok("  From stdin\n".into())).unwrap();
        assert_eq!(
            Value::Object(f),
            json!({ "severity": "low", "file": "", "line": null, "comment": "From stdin" })
        );
        let bad = args(|a| a.line = Some("0".into()));
        assert!(fields_json(&bad, || unreachable!()).is_err());
        let two = args(|a| {
            a.title = Some("-".into());
            a.comment = Some("-".into());
        });
        assert!(fields_json(&two, || unreachable!()).is_err());
    }

    #[test]
    fn asks_the_app() {
        let req = request(&ReviewCommand::Dismiss {
            pr: "acme/web#12".into(),
            id: " F3 ".into(),
            reason: "Handled in the base class".into(),
        })
        .unwrap();
        assert_eq!(
            req,
            json!({"cmd":"review","action":"dismiss","repo":"acme/web","number":12,"id":"F3","reason":"Handled in the base class"})
        );
        let empty = ReviewCommand::Update {
            pr: "acme/web#12".into(),
            id: "F1".into(),
            fields: FindingArgs::default(),
        };
        assert!(request(&empty).is_err());
        assert!(
            request(&ReviewCommand::List {
                pr: "web#12".into(),
                json: false
            })
            .is_err()
        );
    }

    #[test]
    fn lists_findings_with_their_state() {
        let answer = json!({
            "round": 2, "sha": "abcdef123",
            "findings": [
                { "id": "F1", "severity": "high", "title": "Race", "file": "a.ts", "line": 3, "status": "new", "posted": true },
                { "id": "F2", "severity": "low", "title": "Name", "file": "b.ts", "line": null, "status": "still_open",
                  "conversation": { "was": { "severity": "medium" }, "offered": true } },
                { "id": "C1", "severity": "nit", "title": "Typo", "file": null, "line": null, "status": "new",
                  "conversation": { "added": true, "dismissed": { "reason": "Not worth it" } } },
            ]
        });
        assert_eq!(
            list_text("acme/web#12", &answer),
            "acme/web#12, round 2 at abcdef1:\n  \
             F1   high    Race  (a.ts:3)  [posted]\n  \
             F2   low     Name  (b.ts)  [changed in the conversation: severity; new comment offered beside the user's]\n  \
             C1   nit     Typo  [dismissed: Not worth it; added in the conversation]\n"
        );
        let brief = brief_text("acme/web#12", Some(&answer));
        assert!(brief.starts_with("# Koda: this review's findings"));
        assert!(brief.contains("koda review dismiss acme/web#12 F3"));
        assert!(brief.len() < 9_000);
    }
}
