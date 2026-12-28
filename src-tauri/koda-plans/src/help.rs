//! `koda help <topic>`: Koda's reference for its Claudes (the files, the
//! graph, memory, the journal, messages…), versioned with Koda. Claudes get a
//! short role prompt that points here, and read a topic when they need it.
//! The texts live in `plan-files/help/`.

/// A topic: its name, other names it answers to, one line on it, and its text.
pub struct Topic {
    pub name: &'static str,
    pub aliases: &'static [&'static str],
    pub about: &'static str,
    pub text: &'static str,
}

macro_rules! topic {
    ($name:literal, [$($alias:literal),*], $about:literal) => {
        Topic {
            name: $name,
            aliases: &[$($alias),*],
            about: $about,
            text: include_str!(concat!("../../../plan-files/help/", $name, ".md")),
        }
    };
}

/// Every topic, in the order `koda help` lists them.
pub const TOPICS: &[Topic] = &[
    topic!(
        "files",
        ["folder", "story.json"],
        "A plan's folder: each file, what it is and who writes it; story.json"
    ),
    topic!(
        "graph",
        ["graph.json", "edges", "arrows"],
        "graph.json: subtasks' fields, statuses, now lines, arrows"
    ),
    topic!(
        "subtasks",
        ["spec", "specs", "outcome", "tasks"],
        "Subtask folders: spec.md, memory.md, Outcome at done, removal, task Claudes' folders"
    ),
    topic!(
        "prs",
        ["steps", "worktrees"],
        "PRs and steps: stack order, worktrees, numbers, review replies, step status"
    ),
    topic!(
        "groups",
        ["series"],
        "Series: subtasks done one after another, drawn as one card"
    ),
    topic!("areas", [], "Areas: frames around what belongs together"),
    topic!(
        "memory",
        ["memory.md", "tidying", "auto-memory"],
        "memory.md, subtask memories, auto-memory, and tidying"
    ),
    topic!(
        "journal",
        ["log.jsonl"],
        "log.jsonl: what Koda records, reading it, writing for the planner"
    ),
    topic!(
        "lookups",
        ["dossier", "overview", "briefing", "catching-up"],
        "The overview, dossiers, `koda changes`, `koda search`, the briefing and per-turn lines"
    ),
    topic!(
        "messages",
        ["messaging"],
        "`koda send`: messages between the plan's Claudes"
    ),
    topic!(
        "reviews",
        ["findings"],
        "`koda review`: a Koda review's conversation changes the findings it shows"
    ),
    topic!(
        "actions",
        ["shortcuts", "settings"],
        "`koda app`: what the app can do, its shortcuts and settings, and doing it for the user"
    ),
    topic!(
        "repos",
        ["knowledge"],
        "Repo knowledge: what every Claude on a repo should know, in any plan"
    ),
];

/// The topic `name` names (its name or an alias, any case).
pub fn find(name: &str) -> Option<&'static Topic> {
    let name = name.trim().to_lowercase();
    TOPICS
        .iter()
        .find(|t| t.name == name)
        .or_else(|| TOPICS.iter().find(|t| t.aliases.contains(&name.as_str())))
}

/// What `koda help` prints with no topic.
pub fn index() -> String {
    let width = TOPICS.iter().map(|t| t.name.len()).max().unwrap_or(0);
    let lines: Vec<String> = TOPICS
        .iter()
        .map(|t| format!("  {:width$}  {}", t.name, t.about))
        .collect();
    format!(
        "Koda's reference. `koda help <topic>` prints one:\n\n{}\n\n\
         `koda --help` lists the commands; `koda help <command>` (or `koda <command> --help`) explains one.\n",
        lines.join("\n")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_topic_has_its_text_and_unique_names() {
        let mut names = std::collections::HashSet::new();
        for t in TOPICS {
            assert!(t.text.starts_with("# "), "{} starts with a title", t.name);
            assert!(t.text.len() < 4_500, "{} stays short", t.name);
            for n in std::iter::once(&t.name).chain(t.aliases) {
                assert!(names.insert(*n), "{n} names one topic");
            }
        }
    }

    #[test]
    fn finds_by_name_or_alias() {
        assert_eq!(find("memory").unwrap().name, "memory");
        assert_eq!(find("Steps").unwrap().name, "prs");
        assert_eq!(find("series").unwrap().name, "groups");
        assert!(find("nothing").is_none());
        assert!(index().contains("journal"));
    }

    /// Every `koda help <topic>` a topic, the role prompts or the skill
    /// mention is a topic.
    #[test]
    fn mentioned_topics_exist() {
        let texts: Vec<&str> = TOPICS
            .iter()
            .map(|t| t.text)
            .chain([
                crate::files::PLANNER_ROLE,
                crate::files::TASK_ROLE,
                crate::files::SKILL_MD,
                crate::files::CLAUDE_MD,
            ])
            .collect();
        for text in texts {
            for part in text.split("`koda help ").skip(1) {
                let name = part.split(['`', ' ']).next().unwrap();
                if name.starts_with('[') || name.starts_with('<') {
                    continue;
                }
                assert!(find(name).is_some(), "`koda help {name}` is a topic");
            }
        }
    }
}
