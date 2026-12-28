# graph.json

The plan's structure: subtasks, arrows, series and areas. Its schema is `graph.schema.json`, next to it. Change it with `koda` (`koda subtask`, `link`, `pr`, `step`, `area`); the app writes it too, so read it right before changing it by hand, and keep every entry you don't change.

A node is a **subtask**: the unit the user plans and tracks with, often a Jira subtask. Its PRs and steps are listed on it, not as nodes of their own (`koda help prs`).

```json
{
  "version": 1,
  "nodes": [
    {
      "id": "invoice-drawer",
      "title": "InvoiceDrawer",
      "ticket": "PAY-1240",
      "status": "in_progress",
      "now": "Lines table done, payments next",
      "summary": "Drawer that shows an invoice's lines, payments and history.",
      "prs": [
        { "repo": "acme/backend", "title": "Invoice detail endpoint", "number": 42 },
        { "repo": "acme/frontend", "title": "Drawer shell" }
      ]
    }
  ],
  "edges": [{ "from": "invoice-drawer", "to": "invoice-export" }]
}
```

- **`id`**: a short slug. Never change it: the card's position and folder are keyed by it. Rename with `title`.
- **`status`**: `todo`, `in_progress`, `in_review`, `done` or `blocked`: the planner's and the user's judgement of the subtask (`koda subtask update <id> --status …`). Done needs an Outcome in the subtask's memory (`koda help subtasks`).
- **`now`**: one short line (≤140 characters) on where a moving subtask's work is, shown on its card, kept by whoever works on it (`--now "…"`; empty clears it, done clears it).
- **`summary`**: a line or two. The spec is in `subtasks/<id>/spec.md`, not here.
- **`ticket`**: optional on every node; link one when the user gives the key.
- **`edges`**: `{ "from": "a", "to": "b" }` means b needs a first (`koda link a b`, `koda unlink a b`). Link only what a subtask needs directly: when b needs a and c needs b, c needing a goes without saying, and the app doesn't draw an arrow another path implies.
- **`groups`** and **`areas`**: `koda help groups`, `koda help areas`.
- Don't add positions: the app lays out new cards and keeps where the user dragged the rest.

The app checks the file against the schema. If it can't read it, it keeps showing the last good version with the error above the graph.
