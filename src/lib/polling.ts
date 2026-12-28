/** Startup, the setup check, polling GitHub, refreshing one PR, PR events and notifications, and managing the lists (ignore, PRs added by hand). */

import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { runReapprovalChecks } from "./checks";
import { refreshClaudeCode } from "./claudeCode";
import { classify, classifyMine, diffSnapshots, listOf, type PrEvent } from "./classify";
import {
  fetchPr,
  fetchThreads,
  forgetToken,
  GitHubError,
  myTeamsOrNone,
  parseKey,
  prKeyFromUrl,
  searchMyPrs,
  searchPrs,
  UNREACHABLE,
  viewerLogin,
  whyUnreachable,
} from "./github";
import { reloadEnv, storeRead } from "./native";
import { applyOverrides } from "./optimistic";
import { removeWorktree, sweepWorktrees } from "./repos";
import {
  followUpWhenQuiet,
  isAutomatic,
  nextFollowUpIn,
  restartAfterCancel,
  reviewDir,
  runDueFollowUps,
  startReview,
} from "./reviewQueue";
import { cancelReview } from "./reviewer";
import { watchIdleClaudes } from "./idleClaudes";
import { beingSetUp, blocking, runChecks, setupShows } from "./setup";
import { getState, load, setPersisted, setRuntime, subscribe, toast } from "./store";
import { extractPrRefs } from "./text";
import type { Classified, PrKey, PrSnapshot, ReviewMode, Round } from "./types";

export function classifyAll(prs: Record<PrKey, PrSnapshot>) {
  const { p } = getState();
  const me = p.viewer ?? "";
  const out = new Map<PrKey, { pr: PrSnapshot; c: Classified }>();
  for (const pr of Object.values(prs)) {
    out.set(pr.key, {
      pr,
      c: classify(pr, me, {
        ignoredAt: p.ignored[pr.key],
        noRush: p.noRush?.[pr.key],
        manual: p.manual.includes(pr.key),
        pushChecks: p.pushChecks?.[pr.key],
      }),
    });
  }
  return out;
}

// --- startup -------------------------------------------------------------

let started = false;
/** Leftover worktrees are swept once per launch, after the first poll says what's listed. */
let swept = false;

export async function start() {
  if (started) return;
  started = true;
  await load();
  const { p } = getState();
  const latest: Record<PrKey, Round> = {};
  await Promise.all(
    Object.entries(p.rounds).map(async ([key, rounds]) => {
      const last = rounds.at(-1);
      if (!last) return;
      const raw = await storeRead(`${reviewDir(key)}/round-${last.round}.json`).catch(() => null);
      if (raw) latest[key] = JSON.parse(raw);
    }),
  );
  setRuntime((r) => ({ ...r, ready: true, latest }));
  void isPermissionGranted()
    .then((ok) => (ok ? null : requestPermission()))
    .catch(() => null);
  watchPanel();
  watchIdleClaudes();
  window.addEventListener("focus", () => {
    const { r } = getState();
    // Back from fixing something elsewhere: a browser, another terminal, an installer.
    if (setupShows(r) && !r.checking) return void checkSetup();
    const last = getState().p.lastPollAt;
    if (!last || Date.now() - new Date(last).getTime() > 30_000) void poll();
  });
  await checkSetup();
}

let checksAsked = 0;

/**
 * Check gh, git and claude are installed and signed in. While anything
 * required is missing the app shows the setup screen instead of polling.
 * Asked again meanwhile, only the latest answer counts.
 */
export async function checkSetup() {
  const asked = ++checksAsked;
  setRuntime((r) => ({ ...r, checking: true }));
  try {
    // What a command fixed may be on a PATH, or need a token, from after Koda started (refreshClaudeCode does claude's).
    const before = getState().r.setup ?? [];
    if (before.some((s) => (s.id === "github" || s.id === "code") && s.problems.some((p) => p.command))) {
      forgetToken();
      await reloadEnv().catch(() => undefined);
    }
    const steps = await runChecks(getState().p.settings, refreshClaudeCode());
    if (asked !== checksAsked) return;
    const isNew = beingSetUp(getState().p, steps);
    if (isNew && !getState().p.settingUp) setPersisted((p) => ({ ...p, settingUp: true }));
    setRuntime((r) => ({ ...r, setup: steps, settingUp: r.settingUp || isNew }));
    if (!blocking(steps)) await poll();
  } finally {
    if (asked === checksAsked) setRuntime((r) => ({ ...r, checking: false }));
  }
}

// --- polling -------------------------------------------------------------

let pollTimer: number | undefined;

function schedule() {
  clearTimeout(pollTimer);
  const minutes = Math.max(1, getState().p.settings.pollMinutes);
  // A follow-up that's waiting starts from a check, so it reads what's on GitHub then.
  pollTimer = window.setTimeout(() => void poll(), Math.min(minutes * 60_000, nextFollowUpIn()));
}

export async function poll() {
  const { r } = getState();
  if (r.polling || !r.setup || blocking(r.setup)) return;
  setRuntime((r) => ({ ...r, polling: true }));
  const startedAt = Date.now();
  try {
    let { p } = getState();
    const me = p.viewer ?? (await viewerLogin());
    if (!p.viewer) setPersisted((s) => ({ ...s, viewer: me }));

    // With My PRs off: no extra searches, threads or notifications.
    // Plans show their PRs' state, so they need my PRs too (but no notifications).
    const withMine = p.settings.myPrsTab || (p.settings.plansTab && Object.keys(p.stories).length > 0);
    const teams = await myTeamsOrNone();
    const [snaps, mineSnaps] = await Promise.all([
      searchPrs(me, p.manual, teams),
      withMine ? searchMyPrs(me) : Promise.resolve([]),
    ]);
    const isManual = (k: PrKey) => getState().p.manual.includes(k);
    const listed = snaps.filter((s) => listOf(s, me) !== "hidden" || (isManual(s.key) && s.state === "OPEN"));
    // Threads for both boards in one go.
    const details = await fetchThreads(
      [...listed, ...mineSnaps].map((s) => s.id),
      me,
    );
    const next: Record<PrKey, PrSnapshot> = {};
    for (const s of listed) next[s.key] = { ...s, threads: [], ...details.get(s.id) };
    applyOverrides(next, startedAt);
    const nextMine: Record<PrKey, PrSnapshot> = {};
    for (const s of mineSnaps) nextMine[s.key] = { ...s, threads: [], ...details.get(s.id) };

    // PRs added by hand that closed or were approved leave the manual list.
    const found = new Set(snaps.map((s) => s.key));
    const keepManual = getState().p.manual.filter((k) => !found.has(k) || !!next[k]);

    p = getState().p;
    const firstPoll = !p.lastPollAt;
    const prev = classifyAll(p.prs);
    const prevMine = p.myPrs;
    setPersisted((s) => ({
      ...s,
      prs: next,
      myPrs: nextMine,
      manual: keepManual,
      lastPollAt: new Date().toISOString(),
    }));
    const events = diffSnapshots(prev, classifyAll(next), me);
    setRuntime((r) => ({ ...r, pollError: null }));
    if (!firstPoll) {
      await handleEvents(events, prev);
      if (p.settings.myPrsTab) notifyMine(prevMine, nextMine, me);
    }
    void runDueFollowUps();
    void runReapprovalChecks();
    if (!swept) {
      swept = true;
      const { p: now } = getState();
      void sweepWorktrees([...Object.values(now.prs), ...Object.values(now.myPrs)], now.settings).catch(() => null);
    }
  } catch (e) {
    const at = new Date().toISOString();
    const message =
      e instanceof GitHubError && e.status === UNREACHABLE
        ? await whyUnreachable()
        : String(e instanceof Error ? e.message : e);
    setRuntime((r) => ({ ...r, pollError: { message, at } }));
  } finally {
    setRuntime((r) => ({ ...r, polling: false }));
    schedule();
  }
}

async function handleEvents(events: PrEvent[], prev: Map<PrKey, { pr: PrSnapshot }>, quiet = false) {
  const { p, r } = getState();
  const notes: string[] = [];
  for (const e of events) {
    const pr = p.prs[e.key] ?? prev.get(e.key)?.pr;
    const label = pr ? `${pr.repo}#${pr.number} ${pr.title}` : e.key;
    switch (e.kind) {
      case "requested":
        notes.push(`Review requested: ${label}`);
        break;
      case "reRequested":
        notes.push(`Review re-requested: ${label}`);
        followUpWhenQuiet(e.key);
        break;
      case "authorBack":
        followUpWhenQuiet(e.key);
        break;
      case "ready":
        notes.push(`Likely ready to approve${e.reason ? ` (${e.reason.toLowerCase()})` : ""}: ${label}`);
        break;
      case "newCommits":
        // A review running on the old head is stale: restart it at the new one,
        // an automatic one once the author is quiet again.
        if (r.jobs[e.key]?.kind === "running") {
          if (isAutomatic(e.key)) followUpWhenQuiet(e.key);
          else restartAfterCancel.add(e.key);
          await cancelReview(e.key);
        }
        break;
      case "gone":
        if (pr && !p.manual.includes(e.key)) void removeWorktree(pr, p.settings).catch(() => null);
        break;
    }
  }
  if (quiet) return;
  if (notes.length > 3) notify(`${notes.length} pull requests need you`, notes.slice(0, 3).join("\n"));
  else for (const n of notes) notify("Koda", n);
}

export function notify(title: string, body: string) {
  if (document.hasFocus()) {
    toast(body);
  } else {
    void isPermissionGranted()
      .then((ok) => ok && sendNotification({ title, body }))
      .catch(() => null);
  }
}

// --- refreshing one PR ----------------------------------------------------

const refreshing = new Set<PrKey>();

/**
 * Re-read one PR from GitHub now, e.g. after the user acted on it in the
 * GitHub panel. It leaves the board if it no longer needs me, exactly as a
 * full poll would decide, without notifications.
 */
export async function refreshPr(key: PrKey) {
  const { p } = getState();
  const me = p.viewer;
  if (me && p.myPrs[key] && !refreshing.has(key)) return refreshMine(key, me);
  if (!me || refreshing.has(key) || !p.prs[key]) return;
  refreshing.add(key);
  try {
    const { owner, repo, number } = parseKey(key);
    const snap = await fetchPr(owner, repo, number, me, await myTeamsOrNone());
    const cur = getState().p;
    const manual = cur.manual.includes(key);
    const keep = snap && (listOf(snap, me) !== "hidden" || (manual && snap.state === "OPEN"));
    const next = { ...cur.prs };
    if (keep) next[key] = snap;
    else delete next[key];
    applyOverrides(next, Date.now());
    const prev = classifyAll(cur.prs);
    setPersisted((s) => ({ ...s, prs: next }));
    await handleEvents(diffSnapshots(prev, classifyAll(next), me), prev, true);
    void runReapprovalChecks();
  } catch {
    // The next poll will catch up.
  } finally {
    refreshing.delete(key);
  }
}

/** Re-read one of my PRs, e.g. after replying to comments on GitHub in the panel. */
async function refreshMine(key: PrKey, me: string) {
  refreshing.add(key);
  try {
    const { owner, repo, number } = parseKey(key);
    const snap = await fetchPr(owner, repo, number, me);
    const prev = getState().p.myPrs;
    const next = { ...prev };
    // Drafts stay: stacks often have them on top.
    if (snap && snap.state === "OPEN") next[key] = snap;
    else delete next[key];
    setPersisted((s) => ({ ...s, myPrs: next }));
    notifyMine(prev, next, me);
  } catch {
    // The next poll will catch up.
  } finally {
    refreshing.delete(key);
  }
}

/** Tell me when one of my PRs gets comments to answer, or gets approved. */
function notifyMine(prev: Record<PrKey, PrSnapshot>, next: Record<PrKey, PrSnapshot>, me: string) {
  const notes: string[] = [];
  for (const pr of Object.values(next)) {
    const now = classifyMine(pr, me);
    const before = prev[pr.key] ? classifyMine(prev[pr.key], me) : null;
    const label = `${pr.repo}#${pr.number} ${pr.title}`;
    if (now.column === "needsYou" && (before?.column !== "needsYou" || now.unaddressed > before.unaddressed)) {
      notes.push(`New comments on your PR: ${label}`);
    } else if (now.column === "approved" && before && before.column !== "approved") {
      notes.push(`Approved: ${label}`);
    }
  }
  if (notes.length > 3) notify(`${notes.length} updates on your PRs`, notes.slice(0, 3).join("\n"));
  else for (const n of notes) notify("Koda", n);
}

/** The PR whose GitHub page the panel is showing, if any. */
function panelPr(): PrKey | null {
  const { panel } = getState().r;
  const top = panel.open ? panel.stack.at(-1) : undefined;
  return top?.kind === "github" ? prKeyFromUrl(top.url) : null;
}

/**
 * When a PR's GitHub page leaves the panel (closed, back, or replaced),
 * refresh that PR: the user may have approved or commented there.
 */
export function watchPanel() {
  let shown = panelPr();
  subscribe(() => {
    const now = panelPr();
    if (now === shown) return;
    const left = shown;
    shown = now;
    if (left) void refreshPr(left);
  });
}

// --- list management -----------------------------------------------------

export function ignore(key: PrKey) {
  setPersisted((s) => ({ ...s, ignored: { ...s.ignored, [key]: new Date().toISOString() } }));
}

export function stopIgnoring(key: PrKey) {
  setPersisted((s) => {
    const ignored = { ...s.ignored };
    delete ignored[key];
    return { ...s, ignored };
  });
}

/**
 * Move a PR from Unblock someone to No rush, until something changes (see
 * changedSince): for a coworker's comment that might block.
 */
export function moveToNoRush(key: PrKey) {
  const pr = getState().p.prs[key];
  if (!pr) return;
  const hold = { at: new Date().toISOString(), sha: pr.headSha };
  setPersisted((s) => ({ ...s, noRush: { ...s.noRush, [key]: hold } }));
}

export function backToUnblock(key: PrKey) {
  setPersisted((s) => {
    const noRush = { ...s.noRush };
    delete noRush[key];
    return { ...s, noRush };
  });
}

export function removeManual(key: PrKey) {
  const { p } = getState();
  const pr = p.prs[key];
  const leaves = !!pr && listOf(pr, p.viewer ?? "") === "hidden";
  setPersisted((s) => {
    const prs = { ...s.prs };
    if (leaves) delete prs[key];
    return { ...s, manual: s.manual.filter((k) => k !== key), prs };
  });
  // Off the board entirely: its worktree goes too.
  if (pr && leaves) void removeWorktree(pr, p.settings).catch(() => null);
}

/**
 * Put one of my PRs on the board, as if added by hand (it shows like any
 * added PR), and review it. Its My PRs snapshot goes on the board right
 * away, so the review starts without waiting for a poll.
 */
export function reviewMine(key: PrKey, mode: ReviewMode): boolean {
  const mine = getState().p.myPrs[key];
  if (!mine && !getState().p.prs[key]) return false;
  setPersisted((s) => ({
    ...s,
    prs: s.prs[key] || !mine ? s.prs : { ...s.prs, [key]: mine },
    manual: s.manual.includes(key) ? s.manual : [...s.manual, key],
  }));
  startReview(key, mode);
  return true;
}

/** Add the PRs linked in `text` to the board, and review them in `mode` (null: just add them). */
export async function addPrs(text: string, mode: ReviewMode | null) {
  const refs = extractPrRefs(text);
  if (!refs.length) {
    toast("No pull request links found in that text.", "error");
    return;
  }
  const before = getState().p;
  const already = refs.filter((k) => before.prs[k]);
  const fresh = refs.filter((k) => !before.prs[k]);
  setPersisted((s) => ({ ...s, manual: [...s.manual, ...fresh.filter((k) => !s.manual.includes(k))] }));
  await poll();
  const after = getState().p;
  const added = fresh.filter((k) => after.prs[k]);
  const skipped = fresh.filter((k) => !after.prs[k]);
  if (skipped.length) setPersisted((s) => ({ ...s, manual: s.manual.filter((k) => !skipped.includes(k)) }));
  for (const k of mode ? [...already, ...added] : []) {
    if (!getState().r.latest[k] || getState().r.latest[k].meta.sha !== after.prs[k]?.headSha) startReview(k, mode!);
  }
  const parts = [
    added.length && `${added.length} added`,
    already.length && `${already.length} already listed`,
    skipped.length && `${skipped.length} skipped (closed or not found): ${skipped.join(", ")}`,
  ].filter(Boolean);
  toast(parts.join(" · "), skipped.length ? "error" : "info");
}

// Dev only: this module holds app-wide state (timers, queues, posts in
// flight). Hot-swapping it would leave the UI on a fresh copy while the
// old one keeps running, so reload the page instead.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
