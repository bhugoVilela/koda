/** Running a setup step's command in Koda's terminal, and checking again when it finishes. */
import { ptyShells } from "./native";
import { checkSetup } from "./polling";
import { getState, toast } from "./store";
import { closeTerminalTab, openTerminalTab, showTerminalTab } from "./views";

/** What's been seen of a shell while waiting for its command to finish. */
export interface Watched {
  /** The command (or one typed since) was seen running. */
  ran: boolean;
  /** Looks in a row that found the shell at its prompt. */
  idle: number;
}

export const NOT_RUN: Watched = { ran: false, idle: 0 };

export const looked = (w: Watched, busy: boolean): Watched =>
  busy ? { ran: true, idle: 0 } : { ...w, idle: w.idle + 1 };

/**
 * Whether this look, a second after the last, says the command finished: two at the prompt in a row, as
 * `a && b` passes through it between the two. One too quick to be seen running gets ten.
 */
export const justFinished = (w: Watched) => w.idle === (w.ran ? 2 : 10);

/** Setup's terminal tab: one, for whichever command was run last. */
let tab: string | null = null;

const isOpen = (id: string) => getState().r.terminal.tabs.some((t) => t.id === id);
const shell = async (id: string) => (await ptyShells().catch(() => [])).find((s) => s.id === id);
const stillAsked = (command: string) =>
  !!getState().r.setup?.some((s) => s.problems.some((p) => p.command === command));

/** Run a step's command in a new tab of Koda's terminal, unless the last one is still running. */
export async function runSetupCommand(command: string) {
  const last = tab;
  if (last && isOpen(last)) {
    if ((await shell(last))?.busy) {
      showTerminalTab(last);
      toast("The last command is still running: finish or stop it first.");
      return;
    }
    closeTerminalTab(last);
  }
  tab = openTerminalTab({ label: "Setup", run: command });
  void watch(tab, command);
}

/** Check again each time its shell finishes something. The tab closes once the command has done its job. */
async function watch(id: string, command: string) {
  let seen = NOT_RUN;
  while (isOpen(id)) {
    await new Promise((r) => setTimeout(r, 1000));
    const now = await shell(id);
    if (!now) continue;
    if (now.exited) break;
    seen = looked(seen, now.busy);
    if (!justFinished(seen)) continue;
    await checkSetup();
    if (stillAsked(command) || (await shell(id))?.busy) continue;
    if (isOpen(id)) closeTerminalTab(id);
    return;
  }
  // Closed, or its shell ended, perhaps right after the command.
  if (tab === id) await checkSetup();
}
