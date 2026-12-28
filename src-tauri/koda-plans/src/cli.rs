//! `koda`: Koda's plans from the command line, for Claude (any Claude, in the
//! app or not) and for you. File commands work with the app closed; the app
//! picks up changes as they are saved.
//!
//! The installed app is the CLI too: `~/.local/bin/koda` links to the app's
//! binary, which runs this instead of the app when started under that name.

use std::io::Read;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use crate::app::{self, AppError};
use crate::catchup;
use crate::compaction;
use crate::graph::{Graph, Node};
use crate::journal::{self, By, Event};
use crate::knowledge;
use crate::lookups;
use crate::memory;
use crate::messages::{self, Target};
use crate::nudge;
use crate::plan::{self, NodeFields, Plan, Plans, now_ms};
use crate::prime;
use crate::subtasks;
use crate::{search, tidy};
use clap::{Args, Parser, Subcommand};
use serde_json::{Map, Value, json};

#[derive(Parser)]
#[command(
    name = "koda",
    version,
    about = "Koda's plans from the command line.",
    long_about = "Koda's plans from the command line.\n\n\
A plan is a piece of work (a feature, a fix, a refactor): a graph of subtasks, each with \
its PRs or steps, and arrows for what needs what. The Koda app shows it as a tab and gets \
the PRs' state live from GitHub. Changes made here show up in the app within seconds.\n\n\
Most commands work on one plan: give it with --plan <id> (see `koda list`). Inside a \
Claude that Koda started, or in a plan's folder, it's that plan.",
    after_help = "Start with `koda show` to see a plan and its subtasks' ids; `koda show <subtask>` numbers its PRs and steps. \
`koda help` lists the reference's topics (files, graph, memory, journal…).",
    disable_help_subcommand = true
)]
struct Cli {
    /// The plan to work on, by id (`koda list`).
    #[arg(long, global = true, env = "KODA_PLAN")]
    plan: Option<String>,

    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// List plans, most recently changed first.
    List {
        #[arg(long)]
        json: bool,
    },
    /// Make a new plan, and open it in Koda if it's running. Prints its id.
    Create {
        #[command(flatten)]
        story: StoryArgs,
        /// Don't open it in Koda.
        #[arg(long)]
        no_open: bool,
    },
    /// Open the plan as a tab in Koda (the app must be running). With SUBTASK,
    /// show the user that subtask: the graph flies to its card (its series'
    /// card, for one in a series) and spotlights it, and an open drawer switches
    /// to its conversation. Use it when the user asks to see a subtask, in this
    /// plan or, with `--plan`, another.
    Open {
        /// The subtask's id or title (part of it will do).
        subtask: Option<String>,
    },
    /// The plan at a glance: open subtasks one line each by area (status, what
    /// they need, their current step or PR with its live state, the now line),
    /// done ones as titles, and what's in motion. With SUBTASK, that subtask in
    /// layers: its top layer and a list of what else there is (spec, memory,
    /// journal, messages), each printed with its flag. Removed subtasks
    /// too.
    Show {
        /// A subtask's id or title (part of it will do), live or removed.
        subtask: Option<String>,
        /// The whole plan as JSON: story.json and graph.json, as they are.
        #[arg(long, conflicts_with_all = ["subtask", "full"])]
        json: bool,
        /// With --json: each subtask's spec.md too, as `specs` (subtask id → Markdown).
        #[arg(long, requires = "json")]
        specs: bool,
        /// Every subtask in full: summary, PRs, steps, arrows, series and areas.
        #[arg(long, conflicts_with = "subtask")]
        full: bool,
        /// With SUBTASK: its spec.md.
        #[arg(long, requires = "subtask")]
        spec: bool,
        /// With SUBTASK: its memory.md (`--section` for one section).
        #[arg(long, requires = "subtask")]
        memory: bool,
        /// With --memory: just this section (outcome, decisions, gotchas, next).
        #[arg(long, requires = "memory")]
        section: Option<String>,
        /// With SUBTASK: its memory's Outcome.
        #[arg(long, requires = "subtask")]
        outcome: bool,
        /// With SUBTASK: its memory's Decisions.
        #[arg(long, requires = "subtask")]
        decisions: bool,
        /// With SUBTASK: its memory's Gotchas.
        #[arg(long, requires = "subtask")]
        gotchas: bool,
        /// With SUBTASK: its journal entries, oldest first.
        #[arg(long, requires = "subtask")]
        log: bool,
        /// With SUBTASK: the messages to and from its Claudes.
        #[arg(long, requires = "subtask")]
        messages: bool,
    },
    /// What changed in the plan, from its journal, one line each, newest last:
    /// since you last looked (the default), or since a time. Looking without
    /// narrowing it counts as your look.
    Changes {
        /// `last` (your last look, the default), a date (2026-12-01), a time,
        /// or how far back (7d, 12h, 30m).
        #[arg(long)]
        since: Option<String>,
        /// Only about this subtask (its id or title).
        #[arg(long)]
        subtask: Option<String>,
        /// Only by user, plan, task, github, koda, or a subtask's task Claude (its id).
        #[arg(long)]
        by: Option<String>,
        /// Only these kinds, or families of them (step, pr, subtask, github…).
        #[arg(long, value_delimiter = ',')]
        kind: Vec<String>,
        /// Every change found, not only the newest.
        #[arg(long)]
        all: bool,
    },
    /// Set the plan's title, ticket, repos or workspace.
    Story(StoryArgs),
    /// Print one of the plan's files: plan.md, memory.md or
    /// archive.md. `memory.md --subtask <id>` is that subtask's memory
    /// (`--section` for one of its sections), `spec.md --subtask <id>` its spec.
    Read {
        #[arg(value_parser = ["plan.md", "memory.md", "spec.md", "archive.md"])]
        file: String,
        /// With memory.md or spec.md: this subtask's (its id or title).
        #[arg(long)]
        subtask: Option<String>,
        /// With memory.md --subtask: just this section (outcome, decisions, gotchas or next).
        #[arg(long, requires = "subtask")]
        section: Option<String>,
    },
    /// Replace plan.md (the plan in prose), memory.md (the handoff to the
    /// next Claude) or a subtask's spec.md with stdin. memory.md is kept by
    /// the plan's Claude; a task Claude keeps its own subtask's, with
    /// `--subtask`, and logs the rest. A subtask's memory has the sections
    /// Outcome, Decisions, Gotchas and Next, in that order; `--section`
    /// replaces just one of them, and stdin is that section's text only, as
    /// Koda writes its heading.
    Write {
        #[arg(value_parser = ["plan.md", "memory.md", "spec.md"])]
        file: String,
        /// With memory.md or spec.md: this subtask's (its id or title).
        #[arg(long)]
        subtask: Option<String>,
        /// With memory.md --subtask: replace just this section (outcome, decisions, gotchas or next).
        /// Send its text only, without a heading: Koda writes `## Outcome` and the like.
        #[arg(long, requires = "subtask")]
        section: Option<String>,
    },
    /// The plan's journal. Koda records what happens itself (statuses, steps,
    /// commits, PRs, specs, memories, now lines, messages, GitHub);
    /// with TEXT, write what the plan's Claude must act on: a decision, gotcha,
    /// question or note, open until it marks it handled. Without TEXT, read
    /// it: the last 30 entries, narrowed by the options.
    Log {
        /// For the planner, in Markdown; `-` reads it from stdin.
        #[arg(allow_hyphen_values = true)]
        text: Option<String>,
        /// Writing: decision, gotcha, question or note (the default). Reading:
        /// only these kinds, or families of them (step, pr, subtask, github…).
        #[arg(long, value_delimiter = ',')]
        kind: Vec<String>,
        /// The subtask it's about (its id or title). Writing: a task Claude's own by default.
        #[arg(long)]
        subtask: Option<String>,
        /// Reading: from this date (2026-12-01), time, or this far back (7d, 12h, 30m).
        #[arg(long)]
        since: Option<String>,
        /// Reading: only by user, plan, task, github, koda, or a subtask's task Claude (its id).
        #[arg(long)]
        by: Option<String>,
        /// Reading: only what's for the planner and not handled yet.
        #[arg(long)]
        unhandled: bool,
        /// Mark these entries for the planner handled (their ids, from `--unhandled`; one argument may hold several, apart by spaces or commas).
        #[arg(long, num_args = 1.., value_name = "ID", conflicts_with = "text")]
        handled: Vec<String>,
        /// Reading: every entry that matches, not only the last 30.
        #[arg(long)]
        all: bool,
    },
    /// What every Claude working on a repo should know, in any plan: its
    /// knowledge folder's CLAUDE.md, outside the repo, loaded into every Claude
    /// that works on it.
    #[command(subcommand)]
    Repo(RepoCommand),
    /// The briefing a Claude gets when it starts: who it is, the plan's memory,
    /// its subtask's memory, what changed since it last looked. Koda's
    /// Claudes get it from a SessionStart hook (`--hook`); without it, print the
    /// briefing a Claude would get, to see it.
    Prime {
        /// Read the SessionStart hook's input on stdin and answer as the hook.
        #[arg(long)]
        hook: bool,
        /// Read the UserPromptSubmit hook's input on stdin and answer with one
        /// short line on what others changed since the conversation's last
        /// turn (the planner: the plan; a task Claude: its subtask), or
        /// nothing when nothing did.
        #[arg(long, conflicts_with_all = ["hook", "subtask"])]
        turn: bool,
        /// Read the PostToolUse hook's input on stdin and answer with one line
        /// on saving to memory when it has been long since this conversation
        /// wrote to it (80k tokens), or nothing.
        #[arg(long, conflicts_with_all = ["hook", "turn", "subtask"])]
        tool: bool,
        /// Read the PreCompact hook's input on stdin and print what the
        /// summary of the conversation should keep: a text by role, or yours
        /// from Settings › Instructions.
        #[arg(long, conflicts_with_all = ["hook", "turn", "tool", "subtask"])]
        compact: bool,
        /// For a hook in your own Claude Code settings, which runs in every
        /// Claude: outside Koda's, brief it with what Koda knows about the repo
        /// its folder is a checkout of (by origin). Koda's own Claudes get that
        /// already, so it says nothing there.
        #[arg(long, requires = "hook")]
        outside: bool,
        /// With --hook: answer with the plan's overview (what `koda show`
        /// prints) for the plan's Claude, and its subtask's work (spec,
        /// folder, the repos' checkouts now) for a task Claude. It's a hook
        /// of its own, so it has its own room beside the briefing.
        #[arg(long, requires = "hook", conflicts_with = "outside")]
        overview: bool,
        /// Print the briefing for this subtask's Claude (its id or title);
        /// the plan's Claude's without it.
        #[arg(long)]
        subtask: Option<String>,
    },
    /// Move text out of the memory into archive.md (appended, dated), when
    /// tidying it: the memory keeps what's current, nothing is lost.
    Archive {
        /// The text; `-` reads it from stdin.
        #[arg(allow_hyphen_values = true)]
        text: String,
        /// What it's about, for its heading: a subtask's title, say.
        #[arg(long)]
        about: Option<String>,
    },
    /// Tidy the memory, so it holds what's current: prints the journal's
    /// entries for you not handled yet, done subtasks memory.md still has, and
    /// what to do with them. For the plan's Claude, when a subtask is done or the memory
    /// is long.
    Tidy {
        /// Record that the tidy is finished, so the next starts from here.
        #[arg(long)]
        done: bool,
    },
    /// Find what Koda knows, best first: passages from this plan's memory,
    /// plan, log and messages, the other plans, and the repos'
    /// knowledge. A word that's everywhere counts for little, so add the words
    /// that matter, and synonyms ("delete remove"). `koda --plan <id>
    /// search --here …` searches another plan only.
    Search {
        #[arg(required = true)]
        words: Vec<String>,
        /// Only this plan.
        #[arg(long)]
        here: bool,
        /// Only from these: memory, plan, log, messages, auto-memory, knowledge.
        #[arg(long = "in", value_delimiter = ',')]
        within: Vec<String>,
        /// Only these kinds: decision, gotcha, progress, question, note (log
        /// entries, and sections headed so).
        #[arg(long, value_delimiter = ',')]
        kind: Vec<String>,
        /// Only what's about this repo (owner/repo): its knowledge, its
        /// subtasks, and text that names it.
        #[arg(long)]
        repo: Option<String>,
        /// Only from this date (2026-12-01) or this many days back (7d) on.
        #[arg(long)]
        since: Option<String>,
        /// How many to show.
        #[arg(long, default_value_t = search::LIMIT)]
        limit: usize,
    },
    /// Add, change or remove subtasks.
    #[command(subcommand)]
    Subtask(SubtaskCommand),
    /// Say that subtask TO needs FROM done first (an arrow from FROM to TO).
    Link { from: String, to: String },
    /// Remove the arrow from FROM to TO.
    Unlink { from: String, to: String },
    /// Add, change or remove a subtask's PRs.
    #[command(subcommand)]
    Pr(PrCommand),
    /// List or change the findings of a PR's latest Koda review, from that
    /// review's conversation (Review page › Claude Code › Open in terminal),
    /// after agreeing the change with the user. Any PR Koda has reviewed, in a
    /// plan or not; Koda must be running. `koda help reviews` explains.
    #[command(subcommand)]
    Review(crate::review::ReviewCommand),
    /// Koda's own actions (its menu, shortcuts, settings, opening things): list
    /// them with their shortcuts, or run one in the app, which must be running.
    /// `koda help actions` explains.
    #[command(subcommand)]
    App(crate::actions::AppCommand),
    /// Add, change or remove a subtask's steps: units of work that aren't PRs.
    #[command(subcommand)]
    Step(StepCommand),
    /// Add, change or remove areas: frames around what belongs together
    /// (a subsystem, a team's part, a phase). They hold subtasks, series and
    /// other areas. Name a member by its id; `group:<id>` or `area:<id>` when
    /// ids clash. A subtask in a series is named by its series.
    #[command(subcommand)]
    Area(AreaCommand),
    /// Send a message to another of the plan's Claudes: a subtask's, by its id or
    /// title (part of it will do), or the plan's own (`plan`). A running Claude
    /// reads it between tool calls, or as its next turn when it's idle. One that
    /// isn't running is started in Koda with the message (Koda must be open).
    /// `assistant` is Koda's assistant (outside every plan): use it to answer
    /// its messages.
    Send {
        /// A subtask's id or title, `plan`, or `assistant`.
        to: String,
        /// One of its conversations, by session id, rather than the latest:
        /// the one that wrote to you (a message's reply command names it).
        #[arg(long)]
        session: Option<String>,
        /// The message; `-` reads it from stdin.
        #[arg(allow_hyphen_values = true)]
        message: String,
    },
    /// The user's approval in their own words, from Koda's assistant to the
    /// plan's Claude. Koda takes the words from what the user typed and asks
    /// them first; only `check` says whether an approval is real.
    #[command(subcommand)]
    Approval(ApprovalCommand),
    /// Koda's reference: with no TOPIC, the list of topics (files, graph,
    /// subtasks, prs, memory, journal, lookups, messages, repos…); with one,
    /// that topic. A command's name (`koda help pr add`) prints its help.
    Help {
        /// A topic, or a command and its subcommands.
        topic: Vec<String>,
    },
}

#[derive(Subcommand)]
enum ApprovalCommand {
    /// Koda's assistant only: send a message the user typed in its bar, whole,
    /// to the plan's Claude as their approval. Koda shows them the words first.
    Send {
        /// A part of the user's message, to choose an earlier one than the latest.
        #[arg(long)]
        message: Option<String>,
    },
    /// Ask Koda whether an approval you got is the user's: it prints their
    /// words, or fails when it can't confirm it.
    Check {
        /// The id its message gives.
        id: String,
    },
}

#[derive(Subcommand)]
enum RepoCommand {
    /// Print a repo's knowledge.
    Show {
        /// owner/repo; the one this Claude works on when there's one.
        repo: Option<String>,
    },
    /// Replace a repo's knowledge with stdin (the whole CLAUDE.md). Kept by
    /// plans' Claudes and you; a task Claude logs what it learns instead.
    Write { repo: Option<String> },
    /// Print the repo's knowledge folder, for its other files (`.claude/rules/*.md`).
    Path { repo: Option<String> },
    /// Also load another folder's CLAUDE.md and `.claude/rules/` with a repo's
    /// knowledge, such as `~/code/acme` for the rules all of acme's repos share.
    Include {
        /// owner/repo, or an owner for all its repos (`acme`).
        repo: String,
        /// The folder; `~/…` is kept as given.
        folder: String,
        /// Stop including it.
        #[arg(long)]
        remove: bool,
    },
    /// The repos that have knowledge.
    List,
}

#[derive(Args)]
struct StoryArgs {
    /// A few words, like "Invoice drawer".
    #[arg(long)]
    title: Option<String>,
    /// The Jira ticket, like PAY-1234. Empty to clear it.
    #[arg(long)]
    ticket: Option<String>,
    /// A repository the work touches, as owner/repo. Repeat for more; replaces the list.
    #[arg(long = "repo")]
    repos: Vec<String>,
    /// The folder task Claudes work in, usually the one holding the repos' clones.
    #[arg(long)]
    workspace: Option<PathBuf>,
}

#[derive(Args)]
struct NodeArgs {
    /// One of todo, in_progress, in_review, done, blocked.
    #[arg(long)]
    status: Option<String>,
    /// One or two lines, shown on the card.
    #[arg(long)]
    summary: Option<String>,
    /// The subtask's Jira key. Empty to clear it.
    #[arg(long)]
    ticket: Option<String>,
    /// Its now line: one short line on where the work is right now, shown on
    /// its card while it moves. Empty to clear it; marking it done clears it.
    #[arg(long, allow_hyphen_values = true)]
    now: Option<String>,
    /// The subtask's spec (its spec.md) in Markdown, from a file, or `-` for stdin.
    #[arg(long = "plan-md", visible_alias = "spec", value_name = "FILE")]
    plan_md: Option<String>,
}

#[derive(Subcommand)]
enum SubtaskCommand {
    /// Add a subtask. Prints its id.
    Add {
        title: String,
        /// Its id, a short slug; made from the title when not given. Ids never change.
        #[arg(long)]
        id: Option<String>,
        /// A subtask this one needs done first. Repeat for more.
        #[arg(long)]
        after: Vec<String>,
        /// An area to put it in.
        #[arg(long)]
        area: Option<String>,
        #[command(flatten)]
        fields: NodeArgs,
    },
    /// Change a subtask's title, status, summary, ticket or spec. Marking it
    /// done needs an Outcome in its memory first.
    Update {
        id: String,
        #[arg(long)]
        title: Option<String>,
        /// With --status done: mark it done without an Outcome, for a trivial subtask.
        #[arg(long)]
        no_outcome: bool,
        #[command(flatten)]
        fields: NodeArgs,
    },
    /// Remove a subtask, with its arrows and its place in a group or area. Its
    /// folder is kept in subtasks/_removed/<id>/, with when and why.
    Remove {
        id: String,
        /// Why it's removed, kept with it.
        #[arg(long)]
        why: Option<String>,
    },
}

#[derive(Subcommand)]
enum AreaCommand {
    /// Add an area around subtasks, series and areas. It goes inside --in, or else
    /// the deepest area already holding all of them. Prints its id.
    Add {
        title: String,
        /// What goes in it.
        #[arg(required = true)]
        members: Vec<String>,
        /// Its id, a short slug; made from the title when not given.
        #[arg(long)]
        id: Option<String>,
        /// The area to put it in.
        #[arg(long = "in", value_name = "AREA")]
        inside: Option<String>,
    },
    /// Rename an area, add or remove what's in it, or move it into or out of another.
    Update {
        id: String,
        #[arg(long)]
        title: Option<String>,
        /// Put this in the area (out of the one it was in). Repeat for more.
        #[arg(long)]
        add: Vec<String>,
        /// Take this out; it moves up to the area this one is in. Repeat for more.
        #[arg(long)]
        remove: Vec<String>,
        /// Move the area into another.
        #[arg(long = "in", value_name = "AREA", conflicts_with = "out")]
        inside: Option<String>,
        /// Move the area out of the one it's in.
        #[arg(long)]
        out: bool,
    },
    /// Remove an area. What it held stays, in the area it was in, if any.
    Remove { id: String },
}

#[derive(Subcommand)]
enum PrCommand {
    /// Add a PR to a subtask, on top of its repo's stack. Leave --number out while it's only planned.
    Add {
        subtask: String,
        /// owner/repo
        repo: String,
        title: String,
        #[arg(long)]
        number: Option<u64>,
        /// The worktree its branch is checked out in (`.` for the current folder).
        #[arg(long)]
        worktree: Option<PathBuf>,
    },
    /// Change a subtask's PR, by its number in `koda show <subtask>`: set its PR number once opened, its title,
    /// or the worktree its branch is checked out in.
    Update {
        subtask: String,
        /// Its position in `koda show <subtask>`, from 1.
        n: usize,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        number: Option<u64>,
        /// The worktree its branch is checked out in (`.` for the current folder). Empty to clear it.
        #[arg(long)]
        worktree: Option<String>,
    },
    /// Remove a subtask's PR, by its position in `koda show <subtask>`.
    Remove { subtask: String, n: usize },
    /// Reply in a review thread on a GitHub PR, through Koda (it must be running).
    /// The reply is read from stdin. Any PR, in a plan or not.
    Reply {
        /// The PR, as owner/repo#123 (or its URL).
        pr: String,
        /// The review thread's id (`PRRT_…`).
        #[arg(long)]
        thread: String,
        /// Resolve the thread after replying.
        #[arg(long)]
        resolve: bool,
    },
    /// Have Koda get a PR's state from GitHub now (after pushing or replying),
    /// instead of at its next poll. Koda must be running.
    Refresh {
        /// The PR, as owner/repo#123 (or its URL).
        pr: String,
    },
}

/// A PR named as `owner/repo#123` or by its GitHub URL: `("owner/repo", 123)`.
pub(crate) fn parse_pr(s: &str) -> Result<(String, u64), String> {
    let s = s.trim();
    let bad = || format!("\"{s}\" isn't a PR: give it as owner/repo#123.");
    let (repo, number) = match s.strip_prefix("https://github.com/") {
        Some(rest) => {
            let parts: Vec<&str> = rest.split('/').collect();
            match parts.as_slice() {
                [owner, repo, "pull", n, ..] => (format!("{owner}/{repo}"), *n),
                _ => return Err(bad()),
            }
        }
        None => {
            let (repo, n) = s.split_once('#').ok_or_else(bad)?;
            (repo.to_string(), n)
        }
    };
    let valid = |p: &str| {
        !p.is_empty()
            && p.chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    };
    match repo.split_once('/') {
        Some((o, r)) if valid(o) && valid(r) => {}
        _ => return Err(bad()),
    }
    let number = number
        .parse::<u64>()
        .ok()
        .filter(|&n| n > 0)
        .ok_or_else(bad)?;
    Ok((repo, number))
}

/// What `koda pr reply` asks the app.
fn reply_request(pr: &str, thread: &str, body: &str, resolve: bool) -> Result<Value, String> {
    let (repo, number) = parse_pr(pr)?;
    if thread.trim().is_empty() {
        return Err("Say which thread with --thread <id>.".into());
    }
    if body.trim().is_empty() {
        return Err("The reply is empty: give it on stdin.".into());
    }
    Ok(json!({
        "cmd": "pr-reply",
        "repo": repo,
        "number": number,
        "thread": thread.trim(),
        "body": body.trim(),
        "resolve": resolve,
    }))
}

/// What `koda pr refresh` asks the app.
fn refresh_request(pr: &str) -> Result<Value, String> {
    let (repo, number) = parse_pr(pr)?;
    Ok(json!({ "cmd": "pr-refresh", "repo": repo, "number": number }))
}

/// Ask the running app to do something with a PR on GitHub (`koda pr reply|refresh`).
fn pr_request(req: Value) -> Result<(), String> {
    app::request(&crate::data_dir(), &req, Duration::from_secs(60))
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[derive(Subcommand)]
enum StepCommand {
    /// Add a step to a subtask.
    Add {
        subtask: String,
        title: String,
        /// Where its commits go, as owner/repo.
        #[arg(long)]
        repo: Option<String>,
        /// todo (the default), in_progress, done, or blocked: done on our side and waiting on someone else.
        #[arg(long)]
        status: Option<String>,
        /// What a blocked step waits on, like "design team's answer". Makes it blocked.
        #[arg(long)]
        blocked_on: Option<String>,
    },
    /// Change a step, by its position in `koda show <subtask>`: its status, what it's blocked on, its title, or commits that did it.
    Update {
        subtask: String,
        /// Its position in `koda show <subtask>`, from 1.
        n: usize,
        /// todo, in_progress, done, or blocked: done on our side and waiting on someone else.
        /// Any but blocked clears what it waits on.
        #[arg(long)]
        status: Option<String>,
        /// What a blocked step waits on, like "design team's answer". Makes it blocked; empty to clear it.
        #[arg(long)]
        blocked_on: Option<String>,
        #[arg(long)]
        title: Option<String>,
        /// A commit sha that did it. Repeat for more; they're added to the step's.
        #[arg(long = "commit")]
        commits: Vec<String>,
    },
    /// Remove a step, by its position in `koda show <subtask>`.
    Remove { subtask: String, n: usize },
}

/// The names the CLI answers to: `koda`, and `koda-dev` for a dev build's.
pub const NAMES: [&str; 2] = ["koda", "koda-dev"];

/// Run as the CLI when started under one of its names (through the link
/// Settings installs); `None` means start the app.
pub fn run_if_invoked() -> Option<ExitCode> {
    let argv0 = std::env::args_os().next()?;
    let name = std::path::Path::new(&argv0)
        .file_name()?
        .to_str()?
        .to_string();
    NAMES.contains(&name.as_str()).then(main)
}

pub fn main() -> ExitCode {
    // In `koda … | head -1`, head leaves before koda has printed it all. Rust
    // ignores SIGPIPE, so println! would panic, and a release build's panic
    // aborts: macOS then says Koda quit unexpectedly. End quietly instead, as
    // other command-line tools do. (Sockets don't raise it: std turns it off.)
    // SAFETY: restores a signal's default action, before any other thread.
    unsafe { libc::signal(libc::SIGPIPE, libc::SIG_DFL) };
    let cli = Cli::parse();
    match run(cli) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("koda: {e}");
            ExitCode::FAILURE
        }
    }
}

/// What `koda help <words>` prints: a topic of the reference, a command's
/// help, or with no words the list of topics.
fn help_text(words: &[String]) -> Result<String, String> {
    use clap::CommandFactory;
    let Some(first) = words.first() else {
        return Ok(crate::help::index());
    };
    if words.len() == 1
        && let Some(t) = crate::help::find(first)
    {
        return Ok(t.text.to_string());
    }
    let mut cmd = Cli::command();
    let mut at = &mut cmd;
    for w in words {
        at = at.find_subcommand_mut(w).ok_or_else(|| {
            format!(
                "no topic or command \"{}\". The topics: {}",
                words.join(" "),
                crate::help::TOPICS
                    .iter()
                    .map(|t| t.name)
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        })?;
    }
    Ok(at.render_long_help().to_string())
}

/// `koda approval send`, run by Koda's assistant: pick up the words the user
/// just allowed in its bar, and deliver them to the plan's Claude.
fn send_approval(p: &Plan) -> Result<(), String> {
    if !messages::in_assistant() {
        return Err("Only Koda's assistant sends the user's approval, after asking them in its bar. Ask the user yourself.".into());
    }
    let g = p.graph()?;
    let from = me(p)?.1;
    let all = messages::sessions(p);
    let mine = messages::sessions_for(&all, &Target::Plan);
    if mine.is_empty() {
        return Err(
            "The plan's Claude has no conversation yet: ask the user to open the plan in Koda."
                .into(),
        );
    }
    let a = ask_approval(p, json!({ "action": "take" }))?;
    let text = messages::approval_envelope(&a.id, &plan_title(p)?, &a.words);
    deliver(
        p,
        &g,
        &from,
        &Target::Plan,
        &mine,
        &text,
        &a.words,
        Some(&a.id),
    )
}

/// `koda approval check`: whether the user gave this plan approval `id`, and
/// their words, from the running app. Nothing on disk is trusted.
fn check_approval(p: &Plan, id: &str) -> Result<(), String> {
    let a = ask_approval(p, json!({ "action": "check", "id": id }))?;
    println!(
        "{}",
        messages::approval_confirmed(&a.id, &a.at, &a.words, a.checked.as_deref())
    );
    Ok(())
}

struct Approval {
    id: String,
    words: String,
    at: String,
    /// When it was checked before, if it was.
    checked: Option<String>,
}

fn ask_approval(p: &Plan, mut req: Value) -> Result<Approval, String> {
    req["cmd"] = json!("approval");
    req["plan"] = json!(p.id);
    let a =
        app::request(&crate::data_dir(), &req, Duration::from_secs(20)).map_err(|e| match e {
            AppError::NotRunning => {
                "Koda isn't open, so it can't confirm the user's approval: ask the user."
                    .to_string()
            }
            AppError::Failed(e) => e,
        })?;
    let a = &a["approval"];
    match (a["id"].as_str(), a["words"].as_str(), a["at"].as_str()) {
        (Some(id), Some(words), Some(at)) => Ok(Approval {
            id: id.into(),
            words: words.into(),
            at: at.into(),
            checked: a["checkedAt"].as_str().map(str::to_string),
        }),
        _ => Err("Koda's answer didn't read, so nothing is confirmed: ask the user.".into()),
    }
}

/// The plan's title, for a message's heading.
fn plan_title(p: &Plan) -> Result<String, String> {
    Ok(p.story()?
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("Untitled")
        .to_string())
}

/// Ask the running app to show a plan as a tab, and a subtask's card in it.
fn open_in_app(p: &Plan, node: Option<&str>) -> Result<(), AppError> {
    let req = open_request(&p.id, node, messages::in_assistant());
    app::request(&crate::data_dir(), &req, Duration::from_secs(20)).map(|_| ())
}

/// `assistant` says Koda's assistant asks: its bar closes, so the card shows.
fn open_request(plan: &str, node: Option<&str>, assistant: bool) -> Value {
    match node {
        Some(node) => json!({ "cmd": "open", "plan": plan, "node": node, "assistant": assistant }),
        None => json!({ "cmd": "open", "plan": plan }),
    }
}

/// `koda send assistant`: the app hands it to Koda's assistant, as a turn now,
/// when its turn in progress ends, or by starting its Claude.
fn send_to_assistant(p: &Plan, body: &str) -> Result<(), String> {
    let (_, from) = me(p)?;
    if from.assistant {
        return Err("You're Koda's assistant: send it to a plan's Claude.".into());
    }
    let req = json!({
        "cmd": "assistant",
        "plan": p.id,
        "planTitle": plan_title(p)?,
        "from": from.who,
        "reply": messages::reply_command(&from, &p.id),
        "message": body.trim(),
    });
    let answer = app::request(&crate::data_dir(), &req, Duration::from_secs(30)).map_err(|e| match e {
        AppError::NotRunning => "Koda isn't open, so its assistant can't get the message. Ask the user to open Koda, then send it again.".to_string(),
        AppError::Failed(e) => e,
    })?;
    let delivery = answer["delivery"].as_str().unwrap_or("now");
    messages::log_to_assistant(p, &from, delivery, body)?;
    println!(
        "{}",
        match delivery {
            "queued" =>
                "Delivered to Koda's assistant: it's in the middle of a turn, so it reads yours when that ends. The user sees it in its bar.",
            "started" =>
                "Delivered: Koda started its assistant with your message. The user sees it in its bar.",
            _ => "Delivered to Koda's assistant: it reads it now, and the user sees it in its bar.",
        }
    );
    Ok(())
}

/// The plan's graph, and who's running koda (the Claude Code session it runs in).
fn me(p: &Plan) -> Result<(Graph, messages::Sender), String> {
    let g = p.graph()?;
    let session = std::env::var("CLAUDE_CODE_SESSION_ID")
        .ok()
        .filter(|s| !s.is_empty());
    let from = messages::sender(
        &g,
        &messages::sessions(p),
        session.as_deref(),
        messages::in_assistant(),
    );
    Ok((g, from))
}

/// The Claude running koda saved something: its memory nudge starts counting again.
fn saved(p: &Plan) {
    if let Ok(session) = std::env::var("CLAUDE_CODE_SESSION_ID")
        && !session.is_empty()
    {
        nudge::restart(p, &session);
    }
}

/// Who's running koda, for the journal.
fn actor(p: &Plan) -> Result<By, String> {
    Ok(By::from(&me(p)?.1))
}

/// The repos the Claude running koda works on (its plan's, and its
/// subtask's), or None when koda isn't run by one of a plan's Claudes.
fn my_repos(plan_id: Option<&str>) -> Option<Vec<String>> {
    let session = std::env::var("CLAUDE_CODE_SESSION_ID")
        .ok()
        .filter(|s| !s.is_empty())?;
    let p = current(plan_id).ok()?;
    Some(knowledge::repos_for(&p, &session))
}

/// After a change that gave the Claude running koda a repo it didn't have
/// (`before`): what Koda knows about it, printed, so it's in that Claude's
/// context now. Its next start loads it anyway, now that it's recorded.
fn new_repos(plan_id: Option<&str>, before: &[String]) {
    let Some(after) = my_repos(plan_id) else {
        return;
    };
    let cwd = std::env::current_dir().unwrap_or_default();
    for repo in after.iter().filter(|r| !before.contains(r)) {
        if let Some(text) = prime::repo_briefing(&crate::data_dir(), repo, &cwd, true) {
            println!("\nYou now work on {repo}.\n\n{text}");
        }
    }
}

/// What `read`/`write` mean.
enum Doc {
    /// One of the plan's own files.
    File(String),
    /// A subtask's memory.md.
    Memory(String),
    /// A subtask's spec.md.
    Spec(String),
}

impl Doc {
    fn file(&self) -> String {
        match self {
            Doc::File(f) => f.clone(),
            Doc::Memory(id) => subtasks::memory_file(id),
            Doc::Spec(id) => subtasks::spec_file(id),
        }
    }
}

/// The file `read`/`write` mean: memory.md with --subtask is that subtask's
/// memory; spec.md is a subtask's spec (the sender's own when it's a task Claude).
fn doc(p: &Plan, file: &str, subtask: Option<&str>) -> Result<Doc, String> {
    match (file, subtask) {
        ("spec.md", s) => {
            let (g, from) = me(p)?;
            memory::subtask_of(&g, &from, s)?
                .map(Doc::Spec)
                .ok_or_else(|| "spec.md is a subtask's: say which with --subtask <id>.".into())
        }
        ("memory.md", Some(s)) => {
            let (g, from) = me(p)?;
            let id = memory::subtask_of(&g, &from, Some(s))?.unwrap_or_default();
            Ok(Doc::Memory(id))
        }
        (_, Some(_)) => Err("--subtask goes with memory.md or spec.md".into()),
        (f, None) => Ok(Doc::File(f.to_string())),
    }
}

/// `koda send`: into the Claude's inbox when it's running, else Koda starts it with the message.
fn send(p: &Plan, to: &str, session: Option<&str>, body: &str) -> Result<(), String> {
    if body.trim().is_empty() {
        return Err("The message is empty.".into());
    }
    if messages::is_assistant(to) {
        if session.is_some() {
            return Err("The assistant has one conversation: leave out --session.".into());
        }
        return send_to_assistant(p, body);
    }
    let g = p.graph()?;
    let target = messages::resolve(&g, to)?;
    let name = target_name(&g, &target);
    let all = messages::sessions(p);
    let me = std::env::var("CLAUDE_CODE_SESSION_ID")
        .ok()
        .filter(|s| !s.is_empty());
    let from = messages::sender(&g, &all, me.as_deref(), messages::in_assistant());
    let mine = messages::pick(&all, &target, session)?;
    // Another conversation on the same subtask is someone else, when named.
    if session.is_some() && from.session.as_deref() == session {
        return Err("That's your own conversation.".into());
    }
    if session.is_none() && from.target.as_ref() == Some(&target) {
        return Err(format!(
            "You're {name}: send it to another subtask's Claude, or `plan`."
        ));
    }
    let text = messages::envelope(&from, &target, &plan_title(p)?, body);
    deliver(p, &g, &from, &target, &mine, &text, body, None)
}

/// A Claude, as messages about it name it.
fn target_name(g: &Graph, target: &Target) -> String {
    match target {
        Target::Plan => "the plan's Claude".to_string(),
        Target::Subtask(id) => {
            let title = g
                .nodes
                .iter()
                .find(|n| &n.id == id)
                .map_or(id.as_str(), |n| n.title.as_str());
            format!("the Claude working on \"{title}\"")
        }
    }
}

/// Put `text` (the envelope around `body`) in the first of `mine` that's
/// running, else have the app start it; then log it.
#[allow(clippy::too_many_arguments)]
fn deliver(
    p: &Plan,
    g: &Graph,
    from: &messages::Sender,
    target: &Target,
    mine: &[&messages::Session],
    text: &str,
    body: &str,
    approval: Option<&str>,
) -> Result<(), String> {
    let name = target_name(g, target);
    for s in mine {
        if messages::post(&messages::inbox_file(&p.dir, &s.id), text)? {
            messages::log(p, from, target, &s.id, "inbox", body, approval)?;
            println!(
                "Delivered to {name}. It reads it between tool calls, or as its next turn if it's idle."
            );
            return Ok(());
        }
    }
    let node = match target {
        Target::Plan => None,
        Target::Subtask(id) => Some(id.clone()),
    };
    let req = json!({
        "cmd": "send",
        "plan": p.id,
        "session": mine.first().map(|s| s.id.clone()),
        "node": node,
        "message": text,
    });
    let answer = app::request(&crate::data_dir(), &req, Duration::from_secs(60)).map_err(|e| match e {
        AppError::NotRunning => format!(
            "{name} isn't running, and Koda isn't open to start it. Ask the user to open Koda, then send it again."
        ),
        AppError::Failed(e) => e,
    })?;
    let session = answer["session"].as_str().unwrap_or_default();
    let started = mine.is_empty();
    messages::log(
        p,
        from,
        target,
        session,
        if started { "started" } else { "resumed" },
        body,
        approval,
    )?;
    if started {
        println!("Started {name} in Koda, with your message as its task.");
    } else {
        println!("It wasn't running: Koda resumed the conversation of {name} with your message.");
    }
    Ok(())
}

/// The journal's event for a spec just written.
fn spec_event(p: &Plan, id: &str) -> Event {
    let size = subtasks::read_spec(p, id).map_or(0, |s| s.chars().count());
    Event::new(
        "spec",
        Some(id),
        format!("Wrote its spec ({size} characters)"),
    )
}

/// Record a subtask's memory written: which of its sections changed.
fn record_memory(p: &Plan, id: &str, old: &str, new: &str) -> Result<(), String> {
    let changed: Vec<&str> = subtasks::SECTIONS
        .iter()
        .map(|(_, h)| *h)
        .filter(|h| subtasks::section(old, h) != subtasks::section(new, h))
        .collect();
    if changed.is_empty() && old == new {
        return Ok(());
    }
    let text = if changed.is_empty() {
        "Wrote its memory".to_string()
    } else {
        format!("Wrote its memory: {}", changed.join(", "))
    };
    journal::record_one(
        p,
        &actor(p)?,
        Event::new("memory", Some(id), text).with(json!({ "sections": changed })),
    );
    Ok(())
}

fn plans() -> Plans {
    Plans::at(crate::data_dir())
}

/// The plan to work on: --plan (or KODA_PLAN), else the plan folder we're in.
fn current(id: Option<&str>) -> Result<Plan, String> {
    let plans = plans();
    if let Some(id) = id {
        return plans.open(id);
    }
    std::env::current_dir()
        .ok()
        .and_then(|d| plans.containing(&d))
        .ok_or_else(|| "Say which plan with --plan <id>; `koda list` shows them.".into())
}

fn stdin() -> Result<String, String> {
    let mut s = String::new();
    std::io::stdin()
        .read_to_string(&mut s)
        .map_err(|e| format!("couldn't read stdin: {e}"))?;
    Ok(s)
}

/// Text from a file, or stdin for `-`.
fn text_from(arg: &str) -> Result<String, String> {
    if arg == "-" {
        stdin()
    } else {
        std::fs::read_to_string(arg).map_err(|e| format!("couldn't read {arg}: {e}"))
    }
}

fn absolute(p: PathBuf) -> Result<String, String> {
    let p = if p.is_absolute() {
        p
    } else {
        std::env::current_dir().map_err(|e| e.to_string())?.join(p)
    };
    Ok(p.to_string_lossy().into_owned())
}

/// A worktree as recorded: `~/…` as given, anything else made absolute from
/// the current folder, with `.` and `..` worked out (the real path, when the
/// folder exists).
fn worktree_path(p: PathBuf) -> Result<String, String> {
    if p.starts_with("~") {
        return Ok(p.to_string_lossy().into_owned());
    }
    let full = PathBuf::from(absolute(p)?);
    let real = std::fs::canonicalize(&full).unwrap_or_else(|_| {
        let mut out = PathBuf::new();
        for c in full.components() {
            match c {
                std::path::Component::ParentDir => {
                    out.pop();
                }
                std::path::Component::CurDir => {}
                other => out.push(other),
            }
        }
        out
    });
    Ok(real.to_string_lossy().into_owned())
}

fn apply_story(story: &mut Map<String, Value>, a: StoryArgs) -> Result<(), String> {
    if let Some(t) = a.title {
        story.insert("title".into(), json!(t.trim()));
    }
    if let Some(t) = a.ticket {
        if t.trim().is_empty() {
            story.remove("ticket");
        } else {
            story.insert("ticket".into(), json!(t.trim()));
        }
    }
    if !a.repos.is_empty() {
        for r in &a.repos {
            if !crate::graph::is_repo(r) {
                return Err(format!("\"{r}\" should be \"owner/repo\""));
            }
        }
        story.insert("repos".into(), json!(a.repos));
    }
    if let Some(w) = a.workspace {
        story.insert("workspace".into(), json!(absolute(w)?));
    }
    Ok(())
}

fn node_fields(title: Option<String>, a: NodeArgs) -> Result<NodeFields, String> {
    Ok(NodeFields {
        title,
        status: a.status,
        summary: a.summary,
        ticket: a.ticket,
        now: a.now,
    })
}

/// The spec `--plan-md` gives, if any.
fn spec_arg(a: &NodeArgs) -> Result<Option<String>, String> {
    a.plan_md.as_deref().map(text_from).transpose()
}

fn run(cli: Cli) -> Result<(), String> {
    let plan_id = cli.plan.as_deref();
    // Commands that can give the Claude running koda a repo it didn't start
    // with: it gets that repo's knowledge in the output (see new_repos).
    let adds_repos = matches!(
        cli.command,
        Command::Story(_)
            | Command::Pr(PrCommand::Add { .. })
            | Command::Step(StepCommand::Add { .. })
    );
    let before = if adds_repos { my_repos(plan_id) } else { None };
    match cli.command {
        Command::Help { topic } => print!("{}", help_text(&topic)?),
        Command::List { json } => {
            let list = plans().list();
            if json {
                let out: Vec<Value> = list
                    .into_iter()
                    .map(|(id, story)| json!({ "id": id, "story": story }))
                    .collect();
                println!("{}", serde_json::to_string_pretty(&out).unwrap());
            } else if list.is_empty() {
                println!("No plans yet. Make one with `koda create --title …`.");
            } else {
                for (id, story) in list {
                    let title = story
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("Untitled");
                    match story.get("ticket").and_then(Value::as_str) {
                        Some(t) => println!("{id}  {title}  ({t})"),
                        None => println!("{id}  {title}"),
                    }
                }
            }
        }
        Command::Create {
            story: args,
            no_open,
        } => {
            let mut story = Map::new();
            apply_story(&mut story, args)?;
            let p = plans().create(story)?;
            println!("{}", p.id);
            eprintln!(
                "Made plan {} in {}. Use --plan {} with the other commands.",
                p.id,
                p.dir.display(),
                p.id
            );
            if !no_open {
                match open_in_app(&p, None) {
                    Ok(()) => eprintln!("It's open in Koda: what you add shows up there."),
                    Err(AppError::NotRunning) => {
                        eprintln!(
                            "Koda isn't running; the plan is in its + menu under closed plans."
                        )
                    }
                    Err(e) => eprintln!("Koda didn't open it: {e}"),
                }
            }
        }
        Command::Send {
            to,
            session,
            message,
        } => {
            let p = current(plan_id)?;
            let body = if message == "-" { stdin()? } else { message };
            send(&p, &to, session.as_deref(), &body)?;
        }
        Command::Approval(c) => {
            let p = current(plan_id)?;
            match c {
                ApprovalCommand::Send { .. } => send_approval(&p)?,
                ApprovalCommand::Check { id } => check_approval(&p, &id)?,
            }
        }
        Command::Open { subtask } => {
            let p = current(plan_id)?;
            let node = match subtask {
                Some(name) => {
                    let g = p.graph()?;
                    match messages::resolve(&g, &name)? {
                        Target::Subtask(id) => g.nodes.into_iter().find(|n| n.id == id),
                        // `plan` is the plan itself.
                        Target::Plan => None,
                    }
                }
                None => None,
            };
            open_in_app(&p, node.as_ref().map(|n| n.id.as_str())).map_err(|e| e.to_string())?;
            match node {
                Some(n) => println!(
                    "Showing \"{}\" ({}) of plan {} in Koda.",
                    n.title, n.id, p.id
                ),
                None => println!("Opened plan {} in Koda.", p.id),
            }
        }
        Command::Show {
            subtask,
            json,
            specs,
            full,
            spec,
            memory,
            section,
            outcome,
            decisions,
            gotchas,
            log,
            messages,
        } => {
            let p = current(plan_id)?;
            let story = p.story()?;
            let graph = p.graph();
            if let Some(name) = subtask {
                let g = graph?;
                if let Some(s) = &section {
                    subtasks::heading(s)?;
                }
                let parts = lookups::Parts {
                    spec,
                    memory,
                    section,
                    outcome,
                    decisions,
                    gotchas,
                    log,
                    messages,
                };
                let found = lookups::find(&p, &g, &name)?;
                print!("{}", lookups::dossier(&p, &g, &found, &parts, now_ms())?);
            } else if full {
                print!("{}", describe(&p, &story, graph));
            } else if json {
                let graph = graph?;
                let mut out =
                    json!({ "id": p.id, "folder": p.dir, "story": story, "graph": graph });
                if specs {
                    let mut all = Map::new();
                    for n in &graph.nodes {
                        let spec = subtasks::read_spec(&p, &n.id)?;
                        if !spec.trim().is_empty() {
                            all.insert(n.id.clone(), json!(spec));
                        }
                    }
                    out["specs"] = Value::Object(all);
                }
                println!("{}", serde_json::to_string_pretty(&out).unwrap());
            } else {
                match graph {
                    Ok(g) => print!("{}", lookups::overview(&p, &story, &g, now_ms())),
                    Err(e) => print!("{}", describe(&p, &story, Err(e))),
                }
            }
        }
        Command::Changes {
            since,
            subtask,
            by,
            kind,
            all,
        } => {
            let p = current(plan_id)?;
            let (g, from) = me(&p)?;
            let now = now_ms();
            let session = from.session.as_deref().filter(|_| from.target.is_some());
            let last = session.and_then(|s| lookups::last_look(&p, s));
            let (since_ms, note) = match since.as_deref().map(str::trim) {
                None | Some("last") => match last {
                    Some(t) => (t, None),
                    None => (
                        now.saturating_sub(86_400_000),
                        Some(if session.is_some() {
                            "You haven't looked before: the last day."
                        } else {
                            "Since the last day (`last` is for one of the plan's Claudes)."
                        }),
                    ),
                },
                Some(t) => (journal::since(t, now)?, None),
            };
            let subtask = match subtask {
                Some(s) => Some(memory::subtask_of(&g, &from, Some(&s))?.unwrap_or(s)),
                None => None,
            };
            let narrowed = subtask.is_some() || by.is_some() || !kind.is_empty();
            let filter = journal::Filter {
                since: Some(since_ms),
                subtask,
                kinds: kind,
                by,
                unhandled: false,
            };
            if let Some(n) = note {
                println!("{n}");
            }
            let entries = journal::entries(&p)?;
            print!("{}", lookups::changes(&entries, &filter, all));
            // Seen up to now, when it saw everything since its last look.
            if let Some(s) = session
                && !narrowed
                && last.is_none_or(|t| since_ms <= t)
            {
                lookups::mark_look(&p, s, now);
            }
        }
        Command::Story(args) => {
            let p = current(plan_id)?;
            let mut result = Ok(());
            p.change_story(|s| result = apply_story(s, args))?;
            result?;
            println!("Updated story.json.");
        }
        Command::Read {
            file,
            subtask,
            section,
        } => {
            let p = current(plan_id)?;
            let d = doc(&p, &file, subtask.as_deref())?;
            let text = p.read(&d.file())?.unwrap_or_default();
            match (&d, section) {
                (Doc::Memory(_), Some(s)) => {
                    let s = subtasks::section(&text, subtasks::heading(&s)?);
                    if !s.is_empty() {
                        println!("{s}");
                    }
                }
                (_, Some(_)) => return Err("--section goes with memory.md --subtask".into()),
                (Doc::Memory(_), None) if text.trim().is_empty() => {
                    print!("{}", subtasks::memory_template())
                }
                _ => print!("{text}"),
            }
        }
        Command::Write {
            file,
            subtask,
            section,
        } => {
            let p = current(plan_id)?;
            let d = doc(&p, &file, subtask.as_deref())?;
            let target = d.file();
            match &d {
                Doc::File(f) if f == "memory.md" => memory::may_write(&me(&p)?.1, &Target::Plan)?,
                Doc::Memory(id) => memory::may_write(&me(&p)?.1, &Target::Subtask(id.clone()))?,
                _ => {}
            }
            if section.is_some() && !matches!(d, Doc::Memory(_)) {
                return Err("--section goes with memory.md --subtask".into());
            }
            let text = stdin()?;
            if text.trim().is_empty() {
                return Err(format!("stdin was empty; {target} wasn't changed"));
            }
            // Two sections of one memory written at once both land.
            let _lock = p.lock()?;
            match (&d, section) {
                (Doc::Memory(id), Some(s)) => {
                    let h = subtasks::heading(&s)?;
                    let old = p.read(&target)?.unwrap_or_default();
                    subtasks::write_section(&p, id, h, &text)?;
                    let new = p.read(&target)?.unwrap_or_default();
                    record_memory(&p, id, &old, &new)?;
                    println!("Wrote its {h} in {target}.");
                }
                (Doc::Memory(id), None) => {
                    let old = p.read(&target)?.unwrap_or_default();
                    let (text, kept) = subtasks::whole_memory(&old, &text)?;
                    subtasks::write_memory(&p, id, &text)?;
                    record_memory(&p, id, &old, &text)?;
                    println!("Wrote {target}.");
                    if kept {
                        println!(
                            "Your text had no `## {}`, so the ones it had are kept at the end.",
                            subtasks::EARLIER
                        );
                    }
                }
                (Doc::Spec(id), _) => {
                    subtasks::write_spec(&p, id, &text)?;
                    journal::record_one(&p, &actor(&p)?, spec_event(&p, id));
                    println!("Wrote {target}.");
                }
                (Doc::File(f), _) => {
                    p.write(&target, &text)?;
                    let what = if f == "memory.md" {
                        "Wrote the plan's memory (memory.md)"
                    } else {
                        "Wrote plan.md"
                    };
                    journal::record_one(
                        &p,
                        &actor(&p)?,
                        Event::new(f.trim_end_matches(".md"), None, what),
                    );
                    println!("Wrote {target}.");
                }
            }
            if target != "plan.md" {
                saved(&p);
            }
            if target == "memory.md" && text.chars().count() > memory::TIDY_AT {
                eprintln!(
                    "memory.md is {} characters: time to tidy it (`koda tidy`).",
                    text.chars().count()
                );
            }
        }
        Command::Log {
            text,
            kind,
            subtask,
            since,
            by,
            unhandled,
            handled,
            all,
        } => {
            let p = current(plan_id)?;
            let (g, from) = me(&p)?;
            let who = By::from(&from);
            if !handled.is_empty() {
                let n = journal::mark_handled(&p, &who, &handled)?;
                let left = journal::unhandled(&journal::entries(&p)?).len();
                println!(
                    "Marked {n} handled; {left} still open{}.",
                    if left > 0 {
                        " (`koda log --unhandled`)"
                    } else {
                        ""
                    }
                );
                return Ok(());
            }
            match text {
                Some(text) => {
                    if since.is_some() || by.is_some() || unhandled || all {
                        return Err("--since, --by, --unhandled and --all are for reading the journal; leave out the text.".into());
                    }
                    let kind = match kind.as_slice() {
                        [] => "note".to_string(),
                        [k] => k.clone(),
                        _ => return Err("Give one --kind for what you log.".into()),
                    };
                    let text = if text == "-" { stdin()? } else { text };
                    let subtask = memory::subtask_of(&g, &from, subtask.as_deref())?;
                    let id = journal::for_planner(&p, &who, &kind, subtask.as_deref(), &text)?;
                    println!("Logged for the plan's Claude ({id}).");
                }
                None => {
                    let all_entries = journal::entries(&p)?;
                    let filter = journal::Filter {
                        since: since
                            .as_deref()
                            .map(|t| {
                                journal::since(t, journal::ms_of(&plan::iso_now()).unwrap_or(0))
                            })
                            .transpose()?,
                        subtask: match subtask {
                            Some(s) => memory::subtask_of(&g, &from, Some(&s))?,
                            None => None,
                        },
                        kinds: kind,
                        by: by.map(|b| match b.as_str() {
                            "planner" | "plan's" => "plan".to_string(),
                            "me" | "you" => "user".to_string(),
                            _ => b,
                        }),
                        unhandled,
                    };
                    let open = journal::open_ids(&all_entries);
                    let pool = if unhandled {
                        journal::unhandled(&all_entries)
                    } else {
                        all_entries
                    };
                    let entries: Vec<Value> =
                        pool.into_iter().filter(|e| filter.keeps(e)).collect();
                    let skip = if all {
                        0
                    } else {
                        entries.len().saturating_sub(30)
                    };
                    if entries.is_empty() {
                        println!(
                            "{}",
                            if unhandled {
                                "Nothing for the planner is open."
                            } else {
                                "Nothing in the journal matches."
                            }
                        );
                    } else {
                        if skip > 0 {
                            println!("({skip} earlier entries: --all shows them)\n");
                        }
                        print!("{}", journal::describe(&entries[skip..], &open));
                    }
                }
            }
        }
        Command::Repo(c) => {
            let data = crate::data_dir();
            let pick = |repo: Option<String>| -> Result<String, String> {
                if let Some(r) = repo {
                    return Ok(r);
                }
                let p =
                    current(plan_id).map_err(|_| "Say which repo, as owner/repo.".to_string())?;
                let session = std::env::var("CLAUDE_CODE_SESSION_ID").unwrap_or_default();
                match knowledge::repos_for(&p, &session).as_slice() {
                    [one] => Ok(one.clone()),
                    [] => Err("This plan has no repos yet: say which, as owner/repo.".into()),
                    many => Err(format!("Say which repo: {}.", many.join(", "))),
                }
            };
            match c {
                RepoCommand::Show { repo } => {
                    let repo = pick(repo)?;
                    let d = knowledge::ensure(&data, &repo)?;
                    print!(
                        "{}",
                        std::fs::read_to_string(d.join("CLAUDE.md")).unwrap_or_default()
                    );
                    let inc = knowledge::includes(&data, &repo);
                    if !inc.is_empty() {
                        println!("\n(Loaded with it: {}.)", inc.join(", "));
                    }
                }
                RepoCommand::Write { repo } => {
                    let repo = pick(repo)?;
                    if let Ok(p) = current(plan_id)
                        && let Some(Target::Subtask(s)) = me(&p)?.1.target
                    {
                        return Err(format!(
                            "A repo's knowledge is kept by plans' Claudes and the user. Log what you learned \
                             instead: `koda log --kind gotcha --subtask {s} \"{repo}: …\"`."
                        ));
                    }
                    let text = stdin()?;
                    if text.trim().is_empty() {
                        return Err(format!(
                            "stdin was empty; {repo}'s knowledge wasn't changed"
                        ));
                    }
                    let d = knowledge::ensure(&data, &repo)?;
                    let tmp = d.join(".CLAUDE.md.koda-tmp");
                    std::fs::write(&tmp, &text)
                        .and_then(|_| std::fs::rename(&tmp, d.join("CLAUDE.md")))
                        .map_err(|e| format!("couldn't write {repo}'s knowledge: {e}"))?;
                    println!("Wrote {repo}'s knowledge. Claudes started from now on get it.");
                }
                RepoCommand::Include {
                    repo,
                    folder,
                    remove,
                } => {
                    let mut list = knowledge::includes(&data, &repo);
                    let given = folder.trim_end_matches('/').to_string();
                    if remove {
                        list.retain(|f| f.trim_end_matches('/') != given);
                    } else {
                        let full = match given.strip_prefix("~/") {
                            Some(rest) => dirs::home_dir().unwrap_or_default().join(rest),
                            None => PathBuf::from(absolute(PathBuf::from(&given))?),
                        };
                        if !full.is_dir() {
                            return Err(format!("{} isn't a folder", full.display()));
                        }
                        let keep = if given.starts_with("~/") {
                            given
                        } else {
                            full.to_string_lossy().into_owned()
                        };
                        if !list.contains(&keep) {
                            list.push(keep);
                        }
                    }
                    knowledge::set_includes(&data, &repo, &list)?;
                    match list.as_slice() {
                        [] => println!("{repo}'s Claudes load only its knowledge."),
                        l => println!("{repo}'s Claudes also load: {}.", l.join(", ")),
                    }
                }
                RepoCommand::Path { repo } => {
                    let repo = pick(repo)?;
                    println!("{}", knowledge::ensure(&data, &repo)?.display());
                }
                RepoCommand::List => {
                    let root = data.join("repos");
                    let mut found = Vec::new();
                    for owner in std::fs::read_dir(&root).into_iter().flatten().flatten() {
                        for repo in std::fs::read_dir(owner.path())
                            .into_iter()
                            .flatten()
                            .flatten()
                        {
                            let name = format!(
                                "{}/{}",
                                owner.file_name().to_string_lossy(),
                                repo.file_name().to_string_lossy()
                            );
                            let md = std::fs::read_to_string(repo.path().join("CLAUDE.md"))
                                .unwrap_or_default();
                            let blank = md.is_empty() || md == knowledge::starter(&name);
                            found.push(format!(
                                "{name}{}",
                                if blank { "  (nothing yet)" } else { "" }
                            ));
                        }
                    }
                    found.sort();
                    if found.is_empty() {
                        println!("No repo has knowledge yet.");
                    } else {
                        println!("{}", found.join("\n"));
                    }
                }
            }
        }
        Command::Prime {
            hook,
            turn,
            tool,
            compact,
            outside,
            overview,
            subtask,
        } => {
            if compact {
                // A compaction never waits on it: anything wrong, and it says nothing.
                let input: Value =
                    serde_json::from_str(&stdin().unwrap_or_default()).unwrap_or_default();
                if let Some(text) = current(plan_id)
                    .ok()
                    .and_then(|p| compaction::for_hook(&p, &crate::data_dir(), &input))
                {
                    println!("{text}");
                }
                return Ok(());
            }
            if tool {
                // After every tool call: quick, and silent when anything's wrong.
                let input: Value =
                    serde_json::from_str(&stdin().unwrap_or_default()).unwrap_or_default();
                if let Some(line) = current(plan_id)
                    .ok()
                    .and_then(|p| nudge::after_tool(&p, &input))
                {
                    println!("{}", nudge::answer(&line));
                }
                return Ok(());
            }
            if turn {
                // Like the briefing, it must never get in the way of a turn.
                let input: Value =
                    serde_json::from_str(&stdin().unwrap_or_default()).unwrap_or_default();
                if let Some(line) = current(plan_id)
                    .ok()
                    .and_then(|p| catchup::for_turn(&p, &input, now_ms()))
                {
                    println!("{}", catchup::turn_answer(&line));
                }
                return Ok(());
            }
            if outside {
                let input: Value =
                    serde_json::from_str(&stdin().unwrap_or_default()).unwrap_or_default();
                // Koda's own Claudes have the knowledge already: plan and task
                // Claudes (KODA_PLAN), reviews in a PR's worktree (KODA_KNOWLEDGE).
                let koda_claude = ["KODA_PLAN", "KODA_KNOWLEDGE"]
                    .iter()
                    .any(|v| std::env::var(v).is_ok_and(|p| !p.is_empty()));
                let cwd = input["cwd"]
                    .as_str()
                    .map(PathBuf::from)
                    .or_else(|| std::env::current_dir().ok());
                if let (false, Some(cwd)) = (koda_claude, cwd)
                    && let Some(text) = prime::outside(&crate::data_dir(), &cwd)
                {
                    println!("{}", prime::hook_answer(&text));
                }
                return Ok(());
            }
            if hook {
                // A briefing must never stop a conversation from starting:
                // anything wrong, and it says nothing.
                let input: Value =
                    serde_json::from_str(&stdin().unwrap_or_default()).unwrap_or_default();
                if let Some(out) = current(plan_id).ok().and_then(|p| {
                    if overview {
                        prime::overview_for_hook(&p, &input)
                    } else {
                        prime::for_hook(&p, &input)
                    }
                }) {
                    println!("{out}");
                }
                return Ok(());
            }
            let p = current(plan_id)?;
            let target = match subtask {
                Some(s) => match messages::resolve(&p.graph()?, &s)? {
                    Target::Plan => Target::Plan,
                    t => t,
                },
                None => Target::Plan,
            };
            println!(
                "{}",
                prime::briefing(&p, None, Some(target), "startup", None).unwrap_or_default()
            );
        }
        Command::Tidy { done } => {
            let p = current(plan_id)?;
            let (g, from) = me(&p)?;
            if let Some(Target::Subtask(_)) = from.target {
                return Err(
                    "The plan's Claude tidies the memory. Tell it what you'd change: `koda send plan \"…\"`."
                        .into(),
                );
            }
            if done {
                let mem = p.read("memory.md")?.unwrap_or_default();
                let kept: Vec<&str> = tidy::done_in_memory(&g, &mem)
                    .into_iter()
                    .map(|(id, _)| id)
                    .collect();
                memory::log_tidy(&p, &from, &kept);
                let open = journal::unhandled(&journal::entries(&p)?).len();
                println!("Recorded the tidy in the journal.");
                if open > 0 {
                    println!(
                        "{open} entries for you are still open: mark each handled once it's in memory.md or acted on (`koda log --handled <id>…`)."
                    );
                }
            } else {
                print!("{}", tidy::brief(&p, &g, &crate::data_dir()));
            }
        }
        Command::Search {
            words,
            here,
            within,
            kind,
            repo,
            since,
            limit,
        } => {
            let words = search::words(&words);
            if words.is_empty() {
                return Err("What should it find?".into());
            }
            if let Some(w) = within
                .iter()
                .find(|w| !search::PLACES.contains(&w.as_str()))
            {
                return Err(format!(
                    "--in takes {}, not \"{w}\"",
                    search::PLACES.join(", ")
                ));
            }
            if let Some(k) = kind.iter().find(|k| !memory::KINDS.contains(&k.as_str())) {
                return Err(format!(
                    "--kind takes {}, not \"{k}\"",
                    memory::KINDS.join(", ")
                ));
            }
            let p = current(plan_id).ok();
            if here && p.is_none() {
                return Err(
                    "--here searches this plan, and this isn't one: leave it out, or give --plan."
                        .into(),
                );
            }
            let q = search::Query {
                words,
                here,
                kinds: kind,
                repo,
                since: since.as_deref().map(search::since).transpose()?,
                within,
                limit,
            };
            print!("{}", search::run(&crate::data_dir(), p.as_ref(), &q));
        }
        Command::Archive { text, about } => {
            let p = current(plan_id)?;
            let text = if text == "-" { stdin()? } else { text };
            memory::archive(&p, &me(&p)?.1, about.as_deref(), &text)?;
            saved(&p);
            println!("Archived it in archive.md.");
        }
        Command::Subtask(c) => {
            let p = current(plan_id)?;
            match c {
                SubtaskCommand::Add {
                    title,
                    id,
                    after,
                    area,
                    fields,
                } => {
                    let spec = spec_arg(&fields)?;
                    let f = node_fields(Some(title), fields)?;
                    let id = p.change_graph_as(&actor(&p)?, |g| {
                        let id = plan::add_subtask(g, id.as_deref(), f, &after)?;
                        if let Some(area) = &area {
                            plan::update_area(
                                g,
                                area,
                                plan::AreaChange {
                                    title: None,
                                    add: vec![(plan::Kind::Node, id.clone())],
                                    remove: vec![],
                                    inside: None,
                                    out: false,
                                },
                            )?;
                        }
                        Ok(id)
                    })?;
                    if let Some(spec) = spec {
                        subtasks::write_spec(&p, &id, &spec)?;
                        saved(&p);
                    }
                    println!("{id}");
                }
                SubtaskCommand::Update {
                    id,
                    title,
                    no_outcome,
                    fields,
                } => {
                    let spec = spec_arg(&fields)?;
                    let f = node_fields(title, fields)?;
                    let was = p
                        .graph()?
                        .nodes
                        .into_iter()
                        .find(|n| n.id == id)
                        .map(|n| n.status);
                    let done =
                        f.status.as_deref() == Some("done") && was.as_deref() != Some("done");
                    if done && !no_outcome && was.is_some() {
                        subtasks::require_outcome(&p, &id)?;
                    }
                    let by = actor(&p)?;
                    p.change_graph_as(&by, |g| plan::update_subtask(g, &id, f))?;
                    if let Some(spec) = spec {
                        subtasks::write_spec(&p, &id, &spec)?;
                        saved(&p);
                        journal::record_one(&p, &by, spec_event(&p, &id));
                    }
                    println!("Updated \"{id}\".");
                    if done {
                        let (_, from) = me(&p)?;
                        if let Some(Target::Subtask(_)) = from.target {
                            eprintln!(
                                "Tell the plan's Claude it's done, so it tidies the memory: `koda send plan \"…\"`."
                            );
                        } else {
                            eprintln!(
                                "It's done: time to tidy the memory (`koda tidy`), so its history moves out of memory.md."
                            );
                        }
                    }
                }
                SubtaskCommand::Remove { id, why } => {
                    let record = subtasks::removal_record(&p.graph()?, &id, why.as_deref());
                    let by = actor(&p)?;
                    let (_, before, after) =
                        p.change_graph_quietly(|g| plan::remove_subtask(g, &id))?;
                    let kept = subtasks::keep_removed(&p, &id, &record)?;
                    // The removal says why; anything else the change made (an area
                    // left empty) is recorded as usual.
                    let mut events = journal::graph_events(&before, &after);
                    for e in events.iter_mut().filter(|e| e.kind == "subtask.removed") {
                        if let Some(why) = why.as_deref().map(str::trim).filter(|w| !w.is_empty()) {
                            e.text = format!("{}: {why}", e.text);
                        }
                        e.data = Some(json!({ "folder": kept }));
                    }
                    journal::record(&p, &by, events);
                    println!("Removed \"{id}\". Its folder is kept in {kept}.");
                }
            }
        }
        Command::Area(c) => {
            let p = current(plan_id)?;
            let members = |g: &Graph, names: &[String]| {
                names
                    .iter()
                    .map(|n| plan::member(g, n))
                    .collect::<Result<Vec<_>, _>>()
            };
            match c {
                AreaCommand::Add {
                    title,
                    members: names,
                    id,
                    inside,
                } => {
                    let id = p.change_graph_as(&actor(&p)?, |g| {
                        let m = members(g, &names)?;
                        plan::add_area(g, &title, id.as_deref(), &m, inside.as_deref())
                    })?;
                    println!("{id}");
                }
                AreaCommand::Update {
                    id,
                    title,
                    add,
                    remove,
                    inside,
                    out,
                } => {
                    p.change_graph_as(&actor(&p)?, |g| {
                        let change = plan::AreaChange {
                            title,
                            add: members(g, &add)?,
                            remove: members(g, &remove)?,
                            inside,
                            out,
                        };
                        plan::update_area(g, &id, change)
                    })?;
                    println!("Updated area \"{id}\".");
                }
                AreaCommand::Remove { id } => {
                    p.change_graph_as(&actor(&p)?, |g| plan::remove_area(g, &id))?;
                    println!("Removed area \"{id}\"; what it held stays.");
                }
            }
        }
        Command::Link { from, to } => {
            let p = current(plan_id)?;
            let (through, hidden) = p.change_graph_as(&actor(&p)?, |g| {
                plan::link(g, &from, &to)?;
                Ok((
                    plan::implied_through(g, &from, &to),
                    plan::made_implied(g, &from, &to),
                ))
            })?;
            println!("\"{to}\" now needs \"{from}\" first.");
            let title = |id: &str| {
                p.graph()
                    .ok()
                    .and_then(|g| g.nodes.iter().find(|n| n.id == id).map(|n| n.title.clone()))
                    .unwrap_or_else(|| id.to_string())
            };
            if let Some(path) = through {
                let names: Vec<String> =
                    path.iter().map(|id| format!("\"{}\"", title(id))).collect();
                eprintln!(
                    "It already did, through {}: the graph doesn't draw an arrow another path implies. \
                     `koda unlink {from} {to}` if you didn't mean to add it.",
                    names.join(" → ")
                );
            }
            for (a, b) in hidden {
                eprintln!(
                    "The arrow from \"{}\" to \"{}\" is now implied by this one, so the graph won't draw it.",
                    title(&a),
                    title(&b)
                );
            }
        }
        Command::Unlink { from, to } => {
            let p = current(plan_id)?;
            p.change_graph_as(&actor(&p)?, |g| plan::unlink(g, &from, &to))?;
            println!("Removed the arrow from \"{from}\" to \"{to}\".");
        }
        // Not about a plan: Koda talks to GitHub for them.
        Command::Pr(PrCommand::Reply {
            pr,
            thread,
            resolve,
        }) => {
            let (repo, number) = parse_pr(&pr)?;
            pr_request(reply_request(&pr, &thread, &stdin()?, resolve)?)?;
            println!(
                "Replied on {repo}#{number}{}.",
                if resolve {
                    " and resolved the thread"
                } else {
                    ""
                }
            );
        }
        // Not about a plan either: the app owns the reviews.
        Command::App(c) => crate::actions::run(c, plan_id)?,
        Command::Review(c) => crate::review::run(c)?,
        Command::Pr(PrCommand::Refresh { pr }) => {
            let (repo, number) = parse_pr(&pr)?;
            pr_request(refresh_request(&pr)?)?;
            println!("Koda has {repo}#{number}'s latest state from GitHub.");
        }
        Command::Pr(c) => {
            let p = current(plan_id)?;
            match c {
                PrCommand::Add {
                    subtask,
                    repo,
                    title,
                    number,
                    worktree,
                } => {
                    let worktree = worktree.map(worktree_path).transpose()?;
                    p.change_graph_as(&actor(&p)?, |g| {
                        plan::add_pr(g, &subtask, &repo, &title, number, worktree)
                    })?
                }
                PrCommand::Update {
                    subtask,
                    n,
                    title,
                    number,
                    worktree,
                } => {
                    let worktree = match worktree {
                        Some(w) if w.is_empty() => Some(w),
                        Some(w) => Some(worktree_path(PathBuf::from(w))?),
                        None => None,
                    };
                    p.change_graph_as(&actor(&p)?, |g| {
                        plan::update_pr(g, &subtask, n, title, number, worktree)
                    })?
                }
                PrCommand::Remove { subtask, n } => {
                    p.change_graph_as(&actor(&p)?, |g| plan::remove_pr(g, &subtask, n))?
                }
                PrCommand::Reply { .. } | PrCommand::Refresh { .. } => unreachable!(),
            }
            println!("Updated the PRs.");
        }
        Command::Step(c) => {
            let p = current(plan_id)?;
            match c {
                StepCommand::Add {
                    subtask,
                    title,
                    repo,
                    status,
                    blocked_on,
                } => p.change_graph_as(&actor(&p)?, |g| {
                    plan::add_step(g, &subtask, &title, repo, status, blocked_on)
                })?,
                StepCommand::Update {
                    subtask,
                    n,
                    status,
                    blocked_on,
                    title,
                    commits,
                } => p.change_graph_as(&actor(&p)?, |g| {
                    plan::update_step(g, &subtask, n, status, blocked_on, title, &commits)
                })?,
                StepCommand::Remove { subtask, n } => {
                    p.change_graph_as(&actor(&p)?, |g| plan::remove_step(g, &subtask, n))?
                }
            }
            println!("Updated the steps.");
        }
    }
    if let Some(before) = before {
        new_repos(plan_id, &before);
    }
    Ok(())
}

/// A plan in words, for Claude and for you.
fn describe(p: &Plan, story: &Map<String, Value>, graph: Result<Graph, String>) -> String {
    let s = |k: &str| story.get(k).and_then(Value::as_str);
    let mut out = format!("{}  (plan {})\n", s("title").unwrap_or("Untitled"), p.id);
    out += &format!("Folder: {}\n", p.dir.display());
    if let Some(t) = s("ticket") {
        out += &format!("Ticket: {t}\n");
    }
    if let Some(repos) = story.get("repos").and_then(Value::as_array) {
        let repos: Vec<&str> = repos.iter().filter_map(Value::as_str).collect();
        out += &format!("Repos: {}\n", repos.join(", "));
    }
    if let Some(w) = s("workspace") {
        out += &format!("Workspace: {w}\n");
    }
    let g = match graph {
        Ok(g) => g,
        Err(e) => return out + &format!("\n{e}\n"),
    };
    if g.nodes.is_empty() {
        return out + "\nNo subtasks yet. Add them with `koda subtask add`.\n";
    }
    out += "\nSubtasks:\n";
    for n in &g.nodes {
        let has_spec = subtasks::read_spec(p, &n.id).is_ok_and(|s| !s.trim().is_empty());
        out += &node_lines(n, &g, has_spec);
    }
    if !g.groups.is_empty() {
        out += "\nGroups (series, done in order):\n";
        for gr in &g.groups {
            out += &format!("  {} \"{}\": {}\n", gr.id, gr.title, gr.nodes.join(" → "));
        }
    }
    if !g.areas.is_empty() {
        out += "\nAreas (frames around what belongs together):\n";
        let inside: Vec<&String> = g.areas.iter().flat_map(|a| &a.areas).collect();
        for a in g.areas.iter().filter(|a| !inside.contains(&&a.id)) {
            out += &area_lines(a, &g, 1, &mut vec![]);
        }
    }
    out
}

/// An area and the areas inside it, indented by depth.
fn area_lines<'a>(
    a: &'a crate::graph::Area,
    g: &'a Graph,
    depth: usize,
    seen: &mut Vec<&'a str>,
) -> String {
    if seen.contains(&a.id.as_str()) {
        return String::new();
    }
    seen.push(&a.id);
    let held: Vec<String> = a
        .nodes
        .iter()
        .cloned()
        .chain(a.groups.iter().map(|x| format!("series {x}")))
        .collect();
    let mut out = format!(
        "{}{} \"{}\": {}\n",
        "  ".repeat(depth),
        a.id,
        a.title,
        held.join(", ")
    );
    for inner in &a.areas {
        if let Some(x) = g.areas.iter().find(|x| &x.id == inner) {
            out += &area_lines(x, g, depth + 1, seen);
        }
    }
    out
}

fn node_lines(n: &Node, g: &Graph, has_spec: bool) -> String {
    let mut out = format!("\n  {}  [{}]  {}", n.id, n.status, n.title);
    if let Some(t) = &n.ticket {
        out += &format!("  ({t})");
    }
    out += "\n";
    if let Some(s) = n.summary.as_deref().filter(|s| !s.is_empty()) {
        out += &format!("    {s}\n");
    }
    let needs: Vec<&str> = g
        .edges
        .iter()
        .filter(|e| e.to == n.id)
        .map(|e| e.from.as_str())
        .collect();
    if !needs.is_empty() {
        out += &format!("    Needs: {}\n", needs.join(", "));
    }
    for (i, pr) in n.prs.iter().enumerate() {
        let num = pr.number.map_or("planned".to_string(), |x| format!("#{x}"));
        out += &format!("    PR {}. {} {}: {}\n", i + 1, pr.repo, num, pr.title);
        if let Some(w) = &pr.worktree {
            out += &format!("      Worktree: {w}\n");
        }
    }
    for (i, st) in n.steps.iter().enumerate() {
        let commits = if st.commits.is_empty() {
            String::new()
        } else {
            format!(" ({})", st.commits.join(", "))
        };
        out += &format!(
            "    Step {}. [{}] {}{}\n",
            i + 1,
            st.status,
            st.title,
            commits
        );
        if let Some(b) = &st.blocked_on {
            out += &format!("      Waiting on: {b}\n");
        }
    }
    if has_spec {
        out += &format!("    Has a spec (`koda read spec.md --subtask {}`).\n", n.id);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn help_prints_topics_and_commands() {
        assert!(help_text(&[]).unwrap().contains("journal"));
        assert!(
            help_text(&["memory".into()])
                .unwrap()
                .starts_with("# Memory")
        );
        let pr_add = help_text(&["pr".into(), "add".into()]).unwrap();
        assert!(pr_add.contains("--number"), "{pr_add}");
        assert!(help_text(&["show".into()]).unwrap().contains("--spec"));
        // A section write's text has no heading: the docs say so.
        let write = help_text(&["write".into()]).unwrap();
        assert!(write.contains("without a heading"), "{write}");
        let memory = help_text(&["memory".into()]).unwrap();
        assert!(memory.contains("without its heading"), "{memory}");
        assert!(help_text(&["nope".into()]).unwrap_err().contains("journal"));
        // A topic never hides a command.
        for t in crate::help::TOPICS {
            for n in std::iter::once(&t.name).chain(t.aliases) {
                assert!(
                    Cli::command().find_subcommand(n).is_none(),
                    "{n} is a command"
                );
            }
        }
    }

    #[test]
    fn opens_a_plan_or_a_subtask() {
        let subtask = |args: &[&str]| match Cli::try_parse_from(args).unwrap().command {
            Command::Open { subtask } => subtask,
            _ => panic!("not open"),
        };
        assert_eq!(subtask(&["koda", "open"]), None);
        assert_eq!(
            subtask(&["koda", "open", "Stable tidy up", "--plan", "abc123"]).as_deref(),
            Some("Stable tidy up")
        );
        assert_eq!(
            open_request("abc123", None, true),
            json!({ "cmd": "open", "plan": "abc123" })
        );
        assert_eq!(
            open_request("abc123", Some("search"), true),
            json!({ "cmd": "open", "plan": "abc123", "node": "search", "assistant": true })
        );
        assert_eq!(
            open_request("abc123", Some("search"), false)["assistant"],
            false
        );
        let help = help_text(&["open".into()]).unwrap();
        assert!(
            help.contains("when the user asks to see a subtask"),
            "{help}"
        );
    }

    #[test]
    fn text_may_start_with_a_dash() {
        let cases: [&[&str]; 4] = [
            &["koda", "log", "- a bullet"],
            &["koda", "archive", "- a bullet"],
            &["koda", "send", "plan", "- a bullet"],
            &["koda", "send", "search", "--session", "s1", "- a bullet"],
        ];
        for args in cases {
            assert!(Cli::try_parse_from(args).is_ok(), "{args:?}");
        }
    }

    #[test]
    fn names_a_pr() {
        assert_eq!(parse_pr("acme/web#12"), Ok(("acme/web".into(), 12)));
        assert_eq!(
            parse_pr("https://github.com/acme/web.js/pull/7/files"),
            Ok(("acme/web.js".into(), 7))
        );
        for bad in [
            "acme/web",
            "web#12",
            "acme/web#x",
            "acme/web#0",
            "a/b/c#1",
            "#3",
        ] {
            assert!(parse_pr(bad).is_err(), "{bad}");
        }
        let cli = Cli::try_parse_from([
            "koda",
            "pr",
            "reply",
            "acme/web#12",
            "--thread",
            "PRRT_1",
            "--resolve",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Pr(PrCommand::Reply { ref pr, ref thread, resolve: true }) if pr == "acme/web#12" && thread == "PRRT_1"
        ));
        assert!(Cli::try_parse_from(["koda", "pr", "reply", "acme/web#12"]).is_err());
        assert!(Cli::try_parse_from(["koda", "pr", "refresh", "acme/web#12"]).is_ok());
    }

    #[test]
    fn asks_the_app_about_a_pr() {
        assert_eq!(
            reply_request("acme/web#12", " PRRT_1 ", "  Done in abc123.\n", true).unwrap(),
            json!({"cmd":"pr-reply","repo":"acme/web","number":12,"thread":"PRRT_1","body":"Done in abc123.","resolve":true})
        );
        assert!(reply_request("acme/web#12", "PRRT_1", " \n", false).is_err());
        assert!(reply_request("acme/web#12", " ", "Hi", false).is_err());
        assert_eq!(
            refresh_request("acme/web#12").unwrap(),
            json!({"cmd":"pr-refresh","repo":"acme/web","number":12})
        );
    }

    #[test]
    fn cli_is_well_formed() {
        Cli::command().debug_assert();
    }

    #[test]
    fn takes_what_a_step_waits_on() {
        let cli = Cli::try_parse_from([
            "koda",
            "step",
            "update",
            "a",
            "2",
            "--status",
            "blocked",
            "--blocked-on",
            "design team's answer",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Step(StepCommand::Update { n: 2, blocked_on: Some(ref b), .. }) if b == "design team's answer"
        ));
        let cli =
            Cli::try_parse_from(["koda", "step", "add", "a", "Ask", "--blocked-on", ""]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Step(StepCommand::Add { blocked_on: Some(ref b), .. }) if b.is_empty()
        ));
    }

    #[test]
    fn shows_what_a_blocked_step_waits_on() {
        let g = crate::graph::parse_graph(
            r#"{"version":1,"nodes":[{"id":"a","title":"A","steps":[{"title":"Ask the design team","status":"blocked","blockedOn":"design team's answer"},{"title":"Ship"}]}],"edges":[]}"#,
        )
        .unwrap();
        let out = node_lines(&g.nodes[0], &g, false);
        assert!(
            out.contains(
                "    Step 1. [blocked] Ask the design team\n      Waiting on: design team's answer\n"
            ),
            "{out}"
        );
        assert!(out.ends_with("    Step 2. [todo] Ship\n"), "{out}");
    }
}
