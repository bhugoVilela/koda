# Groups (series)

A group is a **series**: subtasks done one after another, each needing the one before. The app draws it as one card with its subtasks stacked in order, and arrows go into and out of the group rather than its subtasks.

```json
"groups": [{ "id": "page-features", "title": "Page features", "nodes": ["filters", "search", "export"] }]
```

- `nodes` are node ids in the order they're done. A node is in at most one group.
- `koda` doesn't make groups yet: edit graph.json by hand. The user makes, renames and ungroups them in the app, which rewrites graph.json: read it right before changing it.
- Suggest or make a group when a run of subtasks is a series. Keep the `edges` as they are, including those between a group's subtasks.
- When a node is removed, take it out of its group too.
