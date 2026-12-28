# Areas

An area is a **frame around what belongs together**: a subsystem, a team's part, a phase. The app draws it as a box around its cards, which keep their own place and arrows (unlike a group). Areas hold subtasks, groups and other areas.

- `koda area add "Backend" <member>… [--in <area>]`, `koda area update <id> [--title …] [--add …] [--remove …] [--in <area> | --out]`, `koda area remove <id>`; `koda subtask add … --area <id>` puts a new subtask straight in one.
- A member is named by its id; `group:<id>` or `area:<id>` when ids clash. A subtask in a series is named by its series.

```json
"areas": [
  { "id": "backend", "title": "Backend", "nodes": ["invoice-endpoint"], "groups": ["page-features"], "areas": ["search"] },
  { "id": "search", "title": "Search", "nodes": ["search-index", "search-endpoint"] }
]
```

- In the file, `nodes` are subtasks that aren't in a group; a grouped subtask is in by its group, in `groups`. All three lists are optional.
- Each subtask, group or area is directly in at most one area, and an area can't be inside itself.
- The user makes, renames and removes areas in the app, which rewrites graph.json.
- Suggest or make areas when the work splits into clear parts. A removed node leaves its area too.
