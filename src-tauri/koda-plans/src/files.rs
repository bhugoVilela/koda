//! The files the app writes into every plan, and a new plan's templates.

/// Bumped when CLAUDE.md, the schema or the skill change, so plans and installs get the new ones.
/// A plan records the version it has in `.claude/app-files-version`.
pub const VERSION: &str = include_str!("../../../plan-files/version");

/// The plan folder's `CLAUDE.md`: a pointer to `koda help`, for a Claude
/// started there outside Koda. Koda's own Claudes get a role prompt instead.
pub const CLAUDE_MD: &str = include_str!("../../../plan-files/CLAUDE.md");

/// The planner's role prompt, in its system prompt at every start and resume.
pub const PLANNER_ROLE: &str = include_str!("../../../plan-files/roles/planner.md");

/// A task Claude's role prompt, in its system prompt at every start and resume.
pub const TASK_ROLE: &str = include_str!("../../../plan-files/roles/task.md");

/// What the planner's summary keeps when its conversation is compacted (`compaction`).
pub const PLANNER_COMPACTION: &str = include_str!("../../../plan-files/compact/planner.md");

/// The same for a task Claude's.
pub const TASK_COMPACTION: &str = include_str!("../../../plan-files/compact/task.md");

/// `graph.schema.json`, which CLAUDE.md points Claude to.
pub const GRAPH_SCHEMA: &str = include_str!("../../../plan-files/graph.schema.json");

/// The `koda` skill for Claude Code, installed to `~/.claude/skills/koda/SKILL.md`.
/// Bump the version when it changes, so installs get the new one.
pub const SKILL_MD: &str = include_str!("../../../plan-files/skill/SKILL.md");

/// A new plan's `memory.md`.
pub const MEMORY_TEMPLATE: &str = include_str!("../../../plan-files/memory.md");

/// The version as written in a plan's marker file.
pub fn version() -> &'static str {
    VERSION.trim()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_are_there() {
        assert!(version().parse::<u32>().is_ok());
        assert!(CLAUDE_MD.starts_with("# This is a Koda plan"));
        assert!(
            CLAUDE_MD.len() < 1_000,
            "the plan's CLAUDE.md is only a pointer"
        );
        for role in [PLANNER_ROLE, TASK_ROLE] {
            assert!(role.len() < 3_250, "a role prompt stays short");
        }
        assert!(MEMORY_TEMPLATE.contains("## Decisions"));
        assert!(SKILL_MD.starts_with("---\nname: koda\n"));
        let schema: serde_json::Value = serde_json::from_str(GRAPH_SCHEMA).unwrap();
        let statuses = &schema["properties"]["nodes"]["items"]["properties"]["status"]["enum"];
        assert_eq!(
            statuses,
            &serde_json::json!(crate::graph::NODE_STATUSES),
            "the schema and the parser know the same statuses"
        );
        let step = &schema["properties"]["nodes"]["items"]["properties"]["steps"]["items"];
        assert_eq!(
            &step["properties"]["status"]["enum"],
            &serde_json::json!(crate::graph::STEP_STATUSES),
            "the schema and the parser know the same step statuses"
        );
    }
}
