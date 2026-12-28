<!-- Generated from src/lib/actions.ts and src/lib/keys.ts by `npm run docs:keys`. Don't edit it by hand. -->

# Keys and actions

Everything Koda can do from any screen, and the shortcuts it comes with. **Help › Keyboard Shortcuts** shows this list in the app with your own shortcuts; change them, or give one to an action without, in **Settings › Shortcuts**.

While the floating terminal has the keyboard, ⌃L, ⌃H, ⌃N, ⌃O, ⌃I, ⌃P go to the program in it instead. "In a terminal" in Settings › Shortcuts sets that for each action.

## Actions

### Koda menu

| Action | What it does | Shortcut |
| --- | --- | --- |
| Settings | Open Koda's settings | ⌘, |

### File menu

| Action | What it does | Shortcut |
| --- | --- | --- |
| New Plan | Plan a piece of work with Claude | ⌘N |
| Open Location | Type an address or a search to open, or edit the address of the web page in front | ⌘L |

### View menu

| Action | What it does | Shortcut |
| --- | --- | --- |
| Close Side Panel or Tab | Close the web page or side panel in front, or else the tab | ⌘W |
| Next Tab | Go to the next tab, or the terminal's next tab while it's open | ⌃L |
| Previous Tab | Go to the previous tab, or the terminal's previous tab while it's open | ⌃H |
| Show or Hide Jira | Show or hide Jira in the side panel, where you left it | ⌘J |
| Show or Hide Terminal | Show or hide the terminal: your shell, over any page | ⌃\ |
| New Terminal Tab | Open a new tab in the terminal | ⌘T |
| Next Claude Needing You | Go to the next subtask whose Claude waits for you, stopped on an error or replied, in any open plan | ⌃N |
| Show the Planner | Go to the Planner's card in the plan in front, and to its conversation if the drawer is open | ⌃. |
| Tidy Up | Fix the spacing in the graph of the plan in front, keeping the order of its cards and areas | ⌘F |
| Show or Hide Assistant | Ask the assistant, or tell it what to do | ⌘K |
| Assistant: Start Fresh | Start a new conversation with the assistant | ⇧⌘K |
| Back to Card | Go back to the card you were on before, in any plan | ⌃O |
| Forward to Card | Go forward again to the card you came back from | ⌃I |
| Previous Card, or Back Again | Switch between this card and the one before it | ⌃P |
| Reload Page | Load the web page in front again | ⌘R |

### Window menu

| Action | What it does | Shortcut |
| --- | --- | --- |
| Close Window | Close Koda's window, which quits Koda | ⇧⌘W |

### Help menu

| Action | What it does | Shortcut |
| --- | --- | --- |
| Keyboard Shortcuts | Look up every shortcut, and what Koda can do | ⌘/ |

### Not in the menu

| Action | What it does | Shortcut |
| --- | --- | --- |
| Add PRs | Add PRs by link and review them |  |
| Board | PRs waiting on your review |  |
| My PRs | Your own open PRs, by repo and stack |  |
| Show or Hide the Plan's Claude | Show or hide the Claude drawer of the plan in front | ⌘B |
| Show or Hide Subtask Details | Show or hide the page of the subtask whose Claude is in the drawer, or else of the selected card |  |
| Fit the Graph | Zoom the graph of the plan in front so all its cards are in view |  |
| Show or Hide Ignored PRs | Show or hide the PRs you ignored, under the Board |  |
| Check GitHub Now | Check GitHub for changes to your PRs now |  |
| Page Back | Go back a page in the web page or side panel in front |  |
| Page Forward | Go forward a page in the web page in front |  |

## What the assistant can do

The assistant (⌘K) runs the actions above when you ask it to, except Assistant: Start Fresh and Close Window. It also does these, which need to be told something, such as which plan, so they have no shortcut. In a terminal, `koda app run <id>` does the same.

| Action | What it does | Command |
| --- | --- | --- |
| Change a Setting | Change one of Koda's settings | `koda app run change-setting <setting> <value>` |
| Open a Web Page | Open a web page in the side panel, or in a tab | `koda app run open-web-page <address> [in]` |
| Open a Plan | Open a plan in its tab | `koda app run open-plan <plan>` |
| Open a Plan's Details | Open a plan's details in the side panel: its conversations and where it stands | `koda app run open-plan-details <plan>` |
| Show a Subtask | Show a subtask's card in its plan's graph | `koda app run open-subtask <subtask> [plan]` |
| Open a Subtask's Claude | Open the conversation of a subtask's Claude, or a plan's planner, in the plan's drawer | `koda app run open-claude <subtask> [plan]` |

## Keys on one screen

These work only where they're listed, and can't be changed.

### Board and My PRs

| Key | What it does |
| --- | --- |
| ↑ ↓ ← → | Move between the cards |
| ⏎ | Open the card you're on |
| Esc | Leave the card |

### A plan's graph

| Key | What it does |
| --- | --- |
| ↑ ↓ ← → | Go to the next card that way, and open it |
| ⏎ | Open the card you're on |
| G | Group the selected subtasks as a series |
| A | Frame the selected cards as an area |
| Esc | Clear the selection |

### Side panel, dialogs and menus

| Key | What it does |
| --- | --- |
| Esc | Close it (a web page that has the keyboard gets Esc itself) |

### Address field

| Key | What it does |
| --- | --- |
| ⏎ | Open it in the side panel; editing a page's address, go there in its place |
| ⌘⏎ | Open it in a new tab |
| Esc | Leave it |

### Writing a comment or a title

| Key | What it does |
| --- | --- |
| ⌘⏎ | Finish the comment, or send the review or reply |
| ⏎ | Save a title |
| Esc | Finish a comment you're editing; leave a title as it was |

### The assistant

| Key | What it does |
| --- | --- |
| ⏎ | Send; with nothing typed, allow what it asks or pick the answer you're on |
| ⇧⏎ | New line |
| / | Commands, at the start of a message |
| ↑ ↓ | Move between a question's answers, or the commands |
| 1 – 9 | Go to an answer by its number, or tick it |
| Space | Tick the answer you're on, when you can pick several |
| ← | Go back a question |
| ⌃W | Delete the word before the cursor |
| ⌃U | Delete to the start of the line |
| ⌃L | Clear what's shown |
| ⌃← ⌃→ | Move by a word (with ⇧, select) |
| ⌫ | At the start of the box, take off the last attachment |
| Esc | Close it |

### A Claude's conversation

| Key | What it does |
| --- | --- |
| ⇧⏎ | New line |
| ⌘C | Copy the selection |
| ⌘V | Paste text or an image |
