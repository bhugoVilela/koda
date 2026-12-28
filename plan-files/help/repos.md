# Repo knowledge

What every Claude working on a repo should know, in any plan, lives outside the repo, in Koda's knowledge folder for it: how to build and check it, its conventions, its gotchas. Its `CLAUDE.md` is loaded into every Claude Koda starts on that repo (the planner, task Claudes, PR reviews), so it doesn't need reading. It's found by the repo's GitHub name, so every clone and worktree of a repo shares it.

- `koda repo show [owner/repo]` prints it; `koda repo write [owner/repo]` replaces it with stdin (the whole file); `koda repo list` lists them.
- `koda repo path` gives the folder, where `.claude/rules/*.md` files load too.
- `koda repo include <owner/repo or owner> <folder>` loads another folder's CLAUDE.md and rules with it (`koda repo include acme ~/code/acme` gives every acme repo the rules kept there).
- The planner keeps it, with the user. A task Claude logs what it learns about a repo (`koda log --kind gotcha "owner/repo: …"`), and the planner moves it there when it holds for any plan.
- A subtask often has no repos until its work is understood. Record them as soon as they're known (`koda pr add`, `koda step add --repo`, `koda story --repo`): the Claude that does it gets the new repo's knowledge in koda's output there and then, and every later start loads it.
- What's only true for one plan stays in its memory.md.
- A repo's knowledge can say how its work is done, overriding Koda's defaults: for example, to work in its checkout on its main branch rather than in worktrees.
