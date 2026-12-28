# Review findings

Koda reviews PRs with Claude: each round is a `claude -p` session whose findings (id, severity, title, file, line, explanation, suggestion, comment) the Review page shows, with the comments as drafts the user posts. The Review page's **Claude Code › Open in terminal** resumes that session in the PR's worktree, so the user can ask it about the review. That conversation can change what the page shows with `koda review`; Koda tells it how when it opens it.

- **Agree each change with the user first**, in the conversation. Never change findings on your own.
- `koda review list owner/repo#123` lists the latest round's findings and their state (posted, fixed, dismissed, changed); `--json` gives every field.
- `koda review add owner/repo#123 --severity medium --title "…" --explanation "…" --comment "…" [--file path --line 42] [--suggestion "…"]`. Koda gives it an id: C1, C2…
- `koda review update owner/repo#123 F2 [--severity …] [--title …] [--file …] [--line …|none] [--explanation …] [--suggestion …] [--comment …]`: only the fields given change. An empty `--file` or `--suggestion` clears it.
- `koda review dismiss owner/repo#123 F3 --reason "…"`: hidden on the page, with the reason; the user can restore it. `koda review restore owner/repo#123 F3` brings it back.
- `-` reads one field from stdin, for long Markdown: `koda review update owner/repo#123 F2 --comment - <<'EOF'`.

What Koda does with a change:

- It goes into the **latest round, in place**: no new round. The round's file keeps what the conversation changed: added findings are marked, changed ones keep the review's own values, dismissed ones their reason. The page tags added and changed findings "from the conversation".
- **Posted findings** can't be changed or dismissed: Koda refuses, saying it's posted.
- **The user's own words** in a comment draft aren't overwritten: a new `--comment` is offered beside them, for the user to take or not. A draft the user hasn't edited follows the new comment.
- A dismissed finding leaves the user's review (its draft is unticked).
- A **follow-up round** (after new commits) takes changed findings as they now are, and gets dismissed ones apart, with their reason, told not to raise them again unless the new changes make them matter.
- While a new round is running for the PR, changes wait: Koda refuses until it's done.
- Only findings: the verdict, risk, summary and questions stay as the review wrote them.
