/**
 * Stopping the Claudes nobody is using: a task Claude once its subtask is
 * done, and any idle for as long as Settings allows. Every minute the native
 * side (src-tauri/src/idle.rs) checks each one and stops those; this says
 * which are in front of me, and leaves a plan's drawer ready to resume its.
 */

import { ptyStopIdle } from "./native";
import { refreshStory, setDrawer, drawerState } from "./stories";
import { getState, type Runtime } from "./store";

const CHECK_MS = 60_000;

/** The terminals I'm looking at, by pty id: the open plan's drawer, and the floating terminal's tab. */
export function terminalsInFront(r: Pick<Runtime, "activeTab" | "planDrawer" | "terminal">): string[] {
  const out: string[] = [];
  if (r.activeTab.startsWith("story:")) {
    const drawer = r.planDrawer[r.activeTab.slice("story:".length)];
    if (drawer?.launch && !drawer.hidden) out.push(drawer.launch.session);
  }
  if (r.terminal.open && r.terminal.active) out.push(r.terminal.active);
  return out;
}

let checking = false;

/** Stop those that aren't used any more. */
export async function stopIdleClaudes() {
  if (checking) return;
  checking = true;
  try {
    const { p, r } = getState();
    const stopped = await ptyStopIdle(terminalsInFront(r), p.settings.stopIdleHours || null);
    for (const { id, story, reason } of stopped) {
      if (!story) continue;
      if (drawerState(story).launch?.session === id) setDrawer(story, { ended: true, stopped: reason });
      if (getState().r.storyFiles[story]) void refreshStory(story);
    }
  } catch {
    // The next check tries again.
  } finally {
    checking = false;
  }
}

/** Check every minute from now on. */
export const watchIdleClaudes = () => void setInterval(() => void stopIdleClaudes(), CHECK_MS);
