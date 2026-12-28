# The app's actions

What the user can do in Koda from any screen (its menu, its shortcuts, opening things, changing settings) is a list of actions, and `koda app` looks them up and runs them. Koda must be running.

- **`koda app list`**: every action: its id and arguments, its shortcut, and what it does. Look here to tell the user a shortcut or how to do something. `koda app list <id>` shows one in full, with the values its arguments take; `koda app list change-setting` every setting, what it's set to and what it takes. `--json` for either. The user changes shortcuts in Settings › Shortcuts (`koda app run open-settings shortcuts`): you can't.
- **`koda app run <id> [arguments]`**: runs one, as the user would see it happen. Arguments go in their order, or as `name=value`: `koda app run open-web-page github.com in=tab`. It says what it did, or why it couldn't.

Examples:

- `koda app run open-plan "Invoice drawer"`: a plan by its id, its ticket, or its title or part of it; closed plans too.
- `koda app run open-subtask "Search" "Invoice drawer"`, `koda app run open-claude planner`: the plan is the one you're in when left out.
- `koda app run toggle-jira show`: what's shown or hidden takes `show` or `hide`; without it, it's switched.
- `koda app run change-setting deep-review-model opus`.

Run one when the user asks for it: it changes what's on their screen. Only the user can do a few (closing the window, starting the assistant fresh, and the instruction texts in Settings).
