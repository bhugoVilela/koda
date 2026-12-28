# Leak check

`scripts/leak-check.mjs` stops a push that would publish something private. It's off until you turn it on, once per clone:

```sh
npm run leak-check -- --install
```

That writes a `pre-push` hook in the clone, which its worktrees share. Each push then runs the script of the worktree it's made from. To turn it off, delete `.git/hooks/pre-push`.

## What it checks

All that a push sends: for every new commit, not only the last, its added lines, file names, message, author and committer, and the names and messages of branches and tags. What's new is what the remote doesn't have, asked of the remote itself, so a first push to an empty one checks everything.

It looks for:

- **tokens and keys** in known formats, private keys, passwords in addresses, `apiKey: "…"` and the like, and files such as `.env` and `*.pem`
- **email addresses,** except noreply and `example.com` ones. For an author or committer any other address counts: set `git config user.email` to GitHub's noreply address
- **home folders with a user's name.** The made-up `/Users/me` and a few more are fine
- **the words on your private list**

By hand: `npm run leak-check` checks what pushing this branch to origin would publish. `npm run leak-check -- --tree` checks every file of the last commit, or of the commit you name after it.

## Your private list

Names of companies, people and projects that must not get out. It's `~/.config/koda/private-words.txt`, or the file in `KODA_PRIVATE_WORDS`; keep it out of any repo. Without one the rest is still checked, and it says so.

```
# A comment
acme
acme corp
/\bAC-\d+/
```

- One entry per line. Capitals don't matter.
- A word matches alone or as part of a name (`acme-api`, `getAcme`), not inside another word (`acmeite`).
- A space also matches `-`, `_`, `.` or nothing: `acme corp` finds `AcmeCorp`.
- `/…/` is a regular expression, where capitals matter unless it ends in `/i`.

A match says which line of your list it is, not the word.

## When it stops a push

It says the file, line, commit and rule. Take it out of **the commit that has it** (`git commit --amend`, `git rebase`): a later commit that removes it still publishes the earlier one. A token that was pushed anywhere should also be revoked.

If it's not a leak, add the code it shows in brackets, and why, to `.leak-check-allow` in the repo's top folder, and commit that:

```
0123456789abcdef  a made-up key in a test
```

The code stands for that rule on that exact line of that file; change the line and it's checked again. The file is public. It doesn't have the word, but anyone can work out which line it's about, so don't give the word away in the why.

An error (git fails, the list can't be read, node isn't found) stops the push too. `git push --no-verify` skips the check.

## What it can't see

Words inside compressed files (zip, PDF), text in pictures, and tokens in formats it doesn't know. It isn't in CI, which can't have your list.

## Changing it

The tests push to a throwaway remote. Leaks planted in them are put together from parts, or the check would find them in its own test file.
