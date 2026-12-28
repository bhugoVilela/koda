![Koda](docs/images/banner.webp)

**An IDE for visual agent orchestration.** Plan the work as a graph, give every task its own Claude, and see at a glance what's running, what's stuck and what needs you.

**[See how it works](https://bhugo.dev/projects/koda)**: a tour with recordings of the app, and one feature followed from an empty plan to a merged pull request.

![A plan in Koda: the planner's conversation on the left, and beside it a graph of subtasks. Two Claudes are working, one needs an answer, and one subtask is blocked.](docs/images/plan.webp)

You talk a piece of work through with a planner, which draws it as a graph and writes a spec for each part. Each subtask then gets a Claude of its own, in its own folder, and its card shows where it is and the live state of its PRs.

Your teammates' pull requests are there too: the Board sorts the ones waiting on your review by who you'd unblock, Claude reviews one when you ask, and you edit the findings before anything is posted.

It all runs on your Mac, with your own `gh` and Claude Code logins. There is no Koda server.

## What to expect

Koda fits how one engineer works, and it's shared so you can make it yours: fork it, and change what doesn't suit you, with a Claude per change to help. To get updates from your own fork, clone that instead of this repository.

There are no downloads and no support, and an update may change how things work without notice. Issues and pull requests are open, but may go unanswered: your fork is the surest place for changes.

## What you need

- **macOS**, the only system Koda runs on, with the Xcode command line tools (`xcode-select --install`), which bring `git`. Git 2.40 or newer is best (`brew install git`): one check, "no changes since your approval", needs it.
- **Rust** 1.91 or newer: [rustup.rs](https://rustup.rs).
- **Node** 22.13 or newer, with npm.
- **GitHub CLI**, logged in: `brew install gh`, then `gh auth login`. Or set `GITHUB_TOKEN` in your shell profile instead.
- **Claude Code** 2.1.346 or newer, logged in with your Claude subscription: [install it](https://claude.com/claude-code), then `claude auth login`. `claude update` brings an older one up to date.

The `brew` commands use [Homebrew](https://brew.sh). Without it, get Git from [git-scm.com](https://git-scm.com) and the GitHub CLI from [cli.github.com](https://cli.github.com).

## Install

```sh
git clone https://github.com/bhugoVilela/koda.git ~/code/koda
cd ~/code/koda
npm install
npm run tauri build
cp -R src-tauri/target/release/bundle/macos/Koda.app /Applications/
```

The first build takes several minutes, most of it compiling Rust. Then open Koda from /Applications.

Keep the clone where you cloned it: **Settings › Setup & updates** rebuilds Koda from that clone's `origin/master` when it has moved on, and installs the new build in /Applications when you restart. It builds a fresh copy, so your clone's working tree is never touched.

**If macOS asks for Desktop, Documents, Photos or Music:** that's a command a Claude or a terminal in Koda ran, such as a `find` over the whole disk; macOS asks in Koda's name. Koda itself doesn't need those folders, so Don't Allow is fine. Your answers hold across updates, as `npm run tauri build` signs each build with the same identity (build with it, not `npx tauri build`).

## First run

Koda opens on **Set up Koda**, in the Board's and My PRs' place: what it needs, as four things (GitHub, Claude Code, your code, trusting Koda's folder), each with a command to copy or run in Koda's own terminal. What's under To do blocks the app; what's under Worth doing doesn't. Koda checks again when a command finishes or you come back to its window. When it says **Koda is ready**, click Open the Board. The same list stays in **Settings › Setup & updates**.

All along it also asks whether to add **a plan for changing Koda**: a planner to take changes to, a guide to ask about each part of the code, and a small first change to try. Say no and nothing is added; the plan stays on offer in Settings › Setup & updates.

1. **Code folder.** Tell Koda where your clones live (it offers the folders it finds some in, such as `~/code`). It finds a repository there up to two folders deep (`~/code/company/repo` counts), by its GitHub address, and clones the ones it doesn't find into it. The folder is created if it doesn't exist. Change it in **Settings › Folders & storage**. Each PR under review gets its own worktree in Koda's data folder, so your clones are left alone.
2. **GitHub sign-in.** If your organization uses SAML single sign-on, `gh`'s token has to be authorized for it, or the Board stays empty and errors mention SAML. On github.com, go to Settings › Applications › Authorized OAuth Apps › GitHub CLI and grant (or request) access for the organization, or run `gh auth refresh` and finish the sign-in in the browser with your SSO session open. A personal access token in `GITHUB_TOKEN` is authorized from its own page (Configure SSO).
3. **Team review requests.** PRs that ask for a review from a team you're in show on the Board with the ones asking you by name. Koda needs to list your teams for that; if it can't, run `gh auth refresh -s read:org`.
4. **Claude Code trust.** Claude Code asks before working in a folder it hasn't been told to trust. Trust Koda's data folder once, as the setup says: `cd ~/.koda && claude`, choose Yes, then `/exit`. Since Claude Code 2.1.353 trust is per git repository, so do the same once in each repository Koda's Claudes work in (`cd ~/code/web && claude`); otherwise each new conversation asks again.
5. **The `koda` command** (for plans). **Settings › General › Plans from any Claude › Install** links `~/.local/bin/koda` to the app and adds a skill that teaches Claude to use it. If Settings says `~/.local/bin` isn't on your PATH, add `export PATH="$HOME/.local/bin:$PATH"` to your shell profile (`~/.zshrc`) and open a new terminal.

Optional: change keyboard shortcuts in Settings › Shortcuts (Help › Keyboard Shortcuts, ⌘/, lists them all, as does [docs/keys-and-actions.md](docs/keys-and-actions.md)), and paste your Jira board's address in Settings › General for a Jira button beside the Board.

## Using it

- **Plans** (⌘N) hold a piece of work: a planner Claude talks it through with you and writes each subtask's spec; a Claude per subtask builds it in its own folder; the graph shows their status and their PRs' live state. Claudes keep plans up to date with the `koda` CLI (`koda help` lists what it does), and any Claude, in Koda or a terminal, can be asked to "make a Koda plan for this". A plan can carry a Jira ticket key, but Jira is optional. More in [docs/plans.md](docs/plans.md).
- **The assistant** (⌘K, over any screen) is a Claude outside every plan: ask it what's waiting for you or what you decided last week, or have it do something in Koda or pass a message to a planner.
- **The Board** lists PRs requested of you, in columns: Unblock someone, No rush, Likely ready, Waiting on author. It checks GitHub every couple of minutes.
- **Review** runs a quick review; **Deep review** a slower, more thorough one. When it's done, the review page shows Claude's findings beside the diff: edit, drop or keep each one, then Comment or Approve. Either can be undone for a few seconds.
- **Follow-ups.** When the author comes back, a follow-up review looks at just what changed since your last one, and at what became of each comment you left. The card says so, and suggests Approve when every one led to a code change and no colleague's comment is waiting on the author; Koda never approves by itself. You start follow-ups by hand unless you turn on Settings › Reviews › Follow up automatically: then one runs once the author has pushed code or answered you and been quiet for five minutes.
- **My PRs** lists your own open PRs by repository and stack, where a Claude Code session can address the comments waiting on you.
- **Web pages** (⌘L): type an address, or a search, and open it in the side panel (⏎) or a tab (⌘⏎). With a web page in front, ⌘L edits its address.

## What reviews cost

Reviews run Claude Code on your account, so with a Claude subscription they use your plan's limits; on an API key they're billed to it. Settings › Reviews sets the model and effort of each kind:

| Review | Default           | Roughly, in API prices, for a typical PR    |
| ------ | ----------------- | ------------------------------------------- |
| Quick  | Sonnet, medium    | ten to twenty cents                         |
| Deep   | Opus, high effort | under a dollar to about a dollar and a half |

Big PRs cost more. Each review shows its own model, time and estimated cost (hover the round's line on the review page). Automatic follow-ups are off by default, so nothing runs unless you ask; Settings › Reviews › Reviews at once (one by default) caps how many run together. Planners, task Claudes and the assistant are Claude Code conversations and cost what such conversations do.

## Security

- **There is no Koda server.** Koda talks to GitHub with your `gh` login, and to Claude through your Claude Code, which sends what a Claude reads to Anthropic as it does in a terminal. Koda's data stays in `~/.koda`; Claude Code keeps its conversations in its own folder.
- **Koda posts a review only when you click Comment or Approve.** Claudes can write to GitHub as well, with your `gh` and `git` or with `koda pr reply`. They're told to do it only when you've said so, to them or to the plan's planner, which passes it on; that's an instruction, not a lock.
- **Planners and task Claudes** are ordinary interactive Claude Code sessions with your usual permission settings, plus leave to edit their plan's files and run any `koda` command without asking, `koda pr reply` included.
- **The assistant (⌘K) works in Claude Code's auto mode:** commands and file edits run without asking you, and Claude Code's own check refuses what looks dangerous. A short list always asks: merging a PR, deleting or archiving a repo or changing who can see it, force pushes, `git reset --hard`, removing things from a plan, and passing on your approval.
- **The reviewer reads, it doesn't write, unless you let it.** It runs `claude -p` with only read tools (`Read`, `Grep`, `Glob`, `gh pr view/diff`, and the shell commands Claude Code itself checks are read-only) and `--permission-mode dontAsk`. Those aren't limited to the PR's worktree: it can read other files your user can.
- **Full access for reviews** (Settings › Instructions › Reviewer) makes quick or deep reviews run with `--permission-mode bypassPermissions` and your own settings, plugins and MCP servers: they do anything without asking you, and can run the PR's code. Use it only if you trust the authors.
- **Continuing a review's conversation loads a settings file from the PR.** A review itself, with full access or without, loads no project or local settings, so a PR can't add hooks to it. But **Open in terminal** and **Copy resume command**, in a review's Claude Code menu, start Claude Code in the PR's worktree with its local settings. If the PR has a `.claude/settings.local.json` committed, that file is loaded, and hooks in it run commands on your Mac. Look for one before you use either on a PR whose author you don't trust.
- **`koda.sock`.** The app listens on a Unix socket in its data folder that only your user can open. Any process running as you can ask Koda to do what the `koda` command does, including posting replies on GitHub as you.
- **Updates build whatever is on master** of your clone: its `origin/master`, or local commits not pushed yet. They're built when you click, never by themselves. Only pull from a remote you trust.
- **Web pages** (GitHub, Jira, anything you open with ⌘L) are in separate web views that can't call the app.

## Developing Koda

```sh
npm install
npm run app:dev        # "Koda Dev": its own bundle id and data in ~/.koda-dev, beside the installed app; one per worktree
npm run tauri build    # Koda.app (signed, see scripts/tauri.mjs) in src-tauri/target/release/bundle
npm test               # unit and git tests
npm run check          # everything CI runs: types, lint, format, tests, build, rustfmt, clippy, Rust tests
```

Koda is meant to be changed, and Claude knows its way around: [CLAUDE.md](CLAUDE.md) has how we work on it and which file explains which part. [docs/dev/koda-dev.md](docs/dev/koda-dev.md) has more on Koda Dev.

### Where the data lives

The installed app's data lives in `~/.koda/`. An install from before the name Koda keeps using `~/.review-assistant-app/` if that folder exists, as plan conversations and worktrees are filed by its path:

- `state.json`: PRs, settings, drafts
- `reviews/<owner>-<repo>-<n>/round-<k>.json|md`: review rounds
- `comment-feedback.jsonl`: each finding's outcome when a review is posted (`posted` with the edited text, or `skipped`)
- `worktrees/`: one detached checkout per PR under review
- `tasks/<plan>/<subtask>/`: the folder a task Claude works in, with its worktrees
- `assistant/`: the assistant's conversation and memory
- `repos/`: what Koda's Claudes know about each repository
- `stories/<id>/`: a plan's files (see `docs/plans.md`)
- `koda.sock`: the socket the `koda` CLI talks to while the app runs

## License

[Apache 2.0](LICENSE)
