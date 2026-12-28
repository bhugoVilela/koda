//! `koda app`: Koda's app-wide actions, looked up and run from the command
//! line. The running app has the list (src/lib/actions.ts) and runs them
//! (src/lib/runActions.ts); this asks it over its socket and prints.

use std::time::Duration;

use clap::Subcommand;
use serde_json::{Value, json};

use crate::{app, messages};

#[derive(Subcommand)]
pub enum AppCommand {
    /// Koda's actions: each one's id and arguments, its shortcut, and what it
    /// does. With ID, that one in full, with the values its arguments take; for
    /// `change-setting`, every setting, what it's set to and what it takes.
    List {
        /// An action's id.
        id: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Run an action in the app, like `koda app run toggle-jira show`.
    Run {
        /// Its id, from `koda app list`.
        id: String,
        /// Its arguments in their order, or as name=value.
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
}

/// What a command asks the app. `plan`: the plan `koda` is run in, for actions on one.
fn request(cmd: &AppCommand, plan: Option<&str>, assistant: bool) -> Value {
    match cmd {
        AppCommand::List { id, .. } => json!({ "cmd": "app", "action": "list", "id": id }),
        AppCommand::Run { id, args } => json!({
            "cmd": "app", "action": "run", "id": id, "args": args, "plan": plan, "assistant": assistant,
        }),
    }
}

pub fn run(cmd: AppCommand, plan: Option<&str>) -> Result<(), String> {
    let req = request(&cmd, plan, messages::in_assistant());
    let answer = app::request(&crate::data_dir(), &req, Duration::from_secs(30))
        .map_err(|e| e.to_string())?;
    match cmd {
        AppCommand::Run { .. } => println!("{}", text(&answer["did"])),
        AppCommand::List { json: true, .. } => {
            let mut out = answer;
            if let Some(o) = out.as_object_mut() {
                o.remove("ok");
            }
            println!("{}", serde_json::to_string_pretty(&out).unwrap());
        }
        AppCommand::List { id, .. } => print!("{}", listing(&answer, id.is_some())),
    }
    Ok(())
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn values(v: &Value) -> Option<String> {
    v.as_array()
        .map(|all| all.iter().map(text).collect::<Vec<_>>().join("|"))
}

/// The actions as text: two lines each, or `full` with their arguments too.
fn listing(answer: &Value, full: bool) -> String {
    let mut out = String::new();
    for a in list(&answer["actions"]) {
        out += text(&a["id"]);
        for arg in list(&a["args"]) {
            let name = text(&arg["name"]);
            out += &if arg["optional"] == true {
                format!(" [{name}]")
            } else {
                format!(" <{name}>")
            };
        }
        if let Some(shortcut) = a["shortcut"].as_str() {
            out += &format!("  {shortcut}");
        }
        out += &format!("\n  {}: {}\n", text(&a["title"]), text(&a["description"]));
        if let Some(why) = a["userOnly"].as_str() {
            out += &format!("  Only the user runs it: {why}.\n");
        }
        if !full {
            continue;
        }
        for arg in list(&a["args"]) {
            out += &format!("  {}: {}\n", text(&arg["name"]), text(&arg["description"]));
            // The settings are listed below, with what each takes.
            if let (Some(v), false) = (values(&arg["values"]), text(&arg["name"]) == "setting") {
                out += &format!("    one of {v}\n");
            }
        }
    }
    let settings = list(&answer["settings"]);
    if !settings.is_empty() {
        out += "\nSettings, with what each is now:\n";
    }
    for s in settings {
        let takes = values(&s["values"]).unwrap_or_else(|| text(&s["takes"]).to_string());
        let value = Some(text(&s["value"]))
            .filter(|v| !v.is_empty())
            .unwrap_or("not set");
        out += &format!(
            "{} = {value}\n  {}. Takes {takes}\n",
            text(&s["id"]),
            text(&s["description"])
        );
    }
    if !full {
        out += "\n`koda app list <id>` shows an action's arguments in full; `koda app run <id> [arguments]` runs it.\n";
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asks_with_the_plan_and_who_asks() {
        let run = AppCommand::Run {
            id: "open-subtask".into(),
            args: vec!["Search box".into()],
        };
        assert_eq!(
            request(&run, Some("abc123"), true),
            json!({ "cmd": "app", "action": "run", "id": "open-subtask", "args": ["Search box"],
                    "plan": "abc123", "assistant": true })
        );
    }

    #[test]
    fn lists_actions_and_settings() {
        let answer = json!({
            "actions": [
                { "id": "toggle-jira", "title": "Show or Hide Jira", "description": "Jira", "shortcut": "⌘J",
                  "args": [{ "name": "state", "description": "Which", "optional": true, "values": ["show", "hide"] }] },
                { "id": "close-window", "title": "Close Window", "description": "Quits", "shortcut": null,
                  "userOnly": "it quits Koda", "args": [] },
            ],
        });
        let short = listing(&answer, false);
        assert!(short.starts_with("toggle-jira [state]  ⌘J\n  Show or Hide Jira: Jira\n"));
        assert!(short.contains("Only the user runs it: it quits Koda."));
        assert!(!short.contains("one of"));
        assert!(listing(&answer, true).contains("  state: Which\n    one of show|hide\n"));

        let settings = json!({
            "actions": [],
            "settings": [
                { "id": "plans-tab", "description": "Plans", "value": "on", "values": ["on", "off"] },
                { "id": "jira-board", "description": "The board", "value": "", "takes": "an address" },
            ],
        });
        let text = listing(&settings, true);
        assert!(text.contains("plans-tab = on\n  Plans. Takes on|off\n"));
        assert!(text.contains("jira-board = not set\n  The board. Takes an address\n"));
    }
}
