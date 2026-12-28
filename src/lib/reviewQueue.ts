/** The review queue: running review rounds with Claude, one or a few at a time, and automatic follow-ups. */

import { checkSinceReview, sinceReviewOf, stillCurrent } from "./checks";
import { iCommented } from "./classify";
import { repliedSinceRound, skippedIds } from "./commentChecks";
import { fetchDiscussion, prBody } from "./github";
import { storeWrite } from "./native";
import { notify } from "./polling";
import { ensureWorktree } from "./repos";
import { cancelReview, ReviewCancelled, rundown, runReview } from "./reviewer";
import { getState, setPersisted, setRuntime, toast } from "./store";
import { FULL_ACCESS_KEY, type PrKey, type ReviewMode } from "./types";

export const reviewDir = (key: PrKey) => `reviews/${key.replace("/", "-").replace("#", "-")}`;

// --- reviews -------------------------------------------------------------

const queue: { key: PrKey; mode: ReviewMode }[] = [];
/** Queued or running reviews that Koda started by itself. */
const automatic = new Set<PrKey>();
export const isAutomatic = (key: PrKey) => automatic.has(key);
export const restartAfterCancel = new Set<PrKey>();
let active = 0;

export function startReview(key: PrKey, mode: ReviewMode, auto = false) {
  const job = getState().r.jobs[key];
  if (job?.kind === "queued" || job?.kind === "running") return;
  if (auto) automatic.add(key);
  else automatic.delete(key);
  queue.push({ key, mode });
  setRuntime((r) => ({ ...r, jobs: { ...r.jobs, [key]: { kind: "queued", mode } } }));
  pump();
}

function pump() {
  const limit = Math.max(1, getState().p.settings.concurrency);
  while (active < limit && queue.length) {
    const job = queue.shift()!;
    active++;
    void execute(job.key, job.mode).finally(() => {
      active--;
      pump();
    });
  }
}

function setJob(key: PrKey, job: import("./types").JobStatus | null) {
  setRuntime((r) => {
    const jobs = { ...r.jobs };
    if (job) jobs[key] = job;
    else delete jobs[key];
    return { ...r, jobs };
  });
}

/** Every finding id the PR has used, so a new finding never takes one that was posted, left out or edited. */
function usedFindingIds(key: PrKey): string[] {
  const { p, r } = getState();
  return [
    ...Object.keys(p.drafts[key] ?? {}),
    ...(p.posted[key] ?? []),
    ...(p.sentToClaude[key] ?? []),
    ...skippedIds(p.skippedLogged[key]),
    ...(r.latest[key]?.result.findings ?? []).map((f) => f.id),
  ];
}

async function execute(key: PrKey, mode: ReviewMode) {
  const { p, r } = getState();
  const pr = p.prs[key];
  if (!pr) return setJob(key, { kind: "failed", error: "This PR is no longer on your lists." });
  const startedAt = Date.now();
  setJob(key, { kind: "running", mode, step: 0, activity: "Preparing worktree", startedAt });
  try {
    const { clone, worktree } = await ensureWorktree(pr, p.settings);
    setJob(key, { kind: "running", mode, step: 0, activity: "Starting Claude", startedAt });
    const last = r.latest[key] ?? null;
    const me = p.viewer ?? "";
    const replied = !!last && repliedSinceRound(pr, me, last);
    // New commits since the last round, or the author's replies when Koda started it: a follow-up that builds on it.
    const newHead = !!last && last.meta.sha !== pr.headSha;
    const previous = newHead || (automatic.has(key) && replied) ? last : null;
    let sinceDiff: string | null = null;
    let sameCode = !!previous && !newHead;
    if (previous && newHead) {
      setJob(key, {
        kind: "running",
        mode,
        step: 0,
        activity: "Checking what changed since the last round",
        startedAt,
      });
      const check = await checkSinceReview(pr, previous);
      sameCode = stillCurrent(check);
      if (sameCode && !replied) {
        // Only the base branch came in: the review still holds, nothing to follow up.
        setJob(key, null);
        toast(`${pr.repo}#${pr.number}: the review is still current, only ${pr.baseRef} came in.`);
        return;
      }
      if (check.result.kind === "changed") sinceDiff = check.result.diff;
    }
    const roundNo = (p.rounds[key]?.at(-1)?.round ?? 0) + 1;
    const round = await runReview({
      pr,
      body: await prBody(pr.owner, pr.repo, pr.number),
      // The app reads the discussion so the reviewer doesn't need extra token scopes.
      discussion: await fetchDiscussion(pr.owner, pr.repo, pr.number, me).catch(() => null),
      me,
      commented: iCommented(pr, me),
      usedIds: usedFindingIds(key),
      mode,
      choice: p.settings[mode],
      worktree,
      clonePath: clone.path,
      round: roundNo,
      previous,
      sinceDiff,
      sameCode,
      extraInstructions: p.settings.extraInstructions,
      commentInstructions: p.settings.commentInstructions,
      fullAccess: p.settings[FULL_ACCESS_KEY[mode]],
      onProgress: (step, activity) => setJob(key, { kind: "running", mode, step, activity, startedAt }),
    });
    await storeWrite(`${reviewDir(key)}/round-${roundNo}.json`, JSON.stringify(round, null, 1));
    await storeWrite(`${reviewDir(key)}/round-${roundNo}.md`, rundown(pr, round));
    setPersisted((s) => ({ ...s, rounds: { ...s.rounds, [key]: [...(s.rounds[key] ?? []), round.meta] } }));
    setRuntime((rt) => ({ ...rt, latest: { ...rt.latest, [key]: round } }));
    setJob(key, null);
    const open = round.result.findings.filter((f) => f.status !== "fixed").length;
    notify("Review ready", `${pr.repo}#${pr.number}: ${round.result.verdict.replace("_", " ")}, ${open} open findings`);
  } catch (e) {
    if (e instanceof ReviewCancelled) {
      setJob(key, null);
      if (restartAfterCancel.delete(key)) startReview(key, mode);
      return;
    }
    const error = e instanceof Error ? e.message : String(e);
    setJob(key, { kind: "failed", error });
    notify("Review failed", `${pr.repo}#${pr.number}: ${error.slice(0, 120)}`);
  }
}

export async function cancel(key: PrKey) {
  const i = queue.findIndex((q) => q.key === key);
  if (i >= 0) {
    queue.splice(i, 1);
    automatic.delete(key);
    setJob(key, null);
    return;
  }
  await cancelReview(key);
}

export const clearFailure = (key: PrKey) => setJob(key, null);

// --- automatic follow-ups ------------------------------------------------

/** How long the author has to be quiet, so a burst of pushes and replies costs one run. */
export const QUIET_MS = 5 * 60_000;

/** The author did something a follow-up may be for: run one once they've been quiet, if the setting is on. */
export function followUpWhenQuiet(key: PrKey) {
  if (!getState().p.settings.autoFollowUp) return;
  const at = new Date().toISOString();
  setPersisted((s) => ({ ...s, followUpDue: { ...s.followUpDue, [key]: at } }));
}

/** How long until a waiting follow-up can start, for the next check; Infinity with none. */
export function nextFollowUpIn(): number {
  const waits = Object.values(getState().p.followUpDue ?? {}).map((at) => Date.parse(at) + QUIET_MS - Date.now());
  // One that waits for a running review is past its time already: no rush then.
  return waits.length ? Math.max(60_000, Math.min(...waits)) : Infinity;
}

/** Start the follow-ups whose author has gone quiet. Called after each check, with GitHub just read. */
export async function runDueFollowUps() {
  for (const [key, at] of Object.entries(getState().p.followUpDue ?? {})) {
    const { p, r } = getState();
    const on = p.settings.autoFollowUp && !!p.prs[key];
    if (on && Date.now() - Date.parse(at) < QUIET_MS) continue;
    const job = r.jobs[key];
    // Whatever is running may not have read the author's latest: look again when it's done.
    if (on && (job?.kind === "queued" || job?.kind === "running")) continue;
    setPersisted((s) => {
      const followUpDue = { ...s.followUpDue };
      delete followUpDue[key];
      return { ...s, followUpDue };
    });
    if (on) await followUpIfNeeded(key).catch(() => null);
  }
}

/**
 * Run a quick follow-up if the author changed code since my latest round, or
 * answered comments of mine that aren't settled. Nothing runs when only the
 * base branch came in.
 */
async function followUpIfNeeded(key: PrKey) {
  const { p, r } = getState();
  const pr = p.prs[key];
  const round = r.latest[key];
  if (!pr || !round) return;
  if (repliedSinceRound(pr, p.viewer ?? "", round)) return startReview(key, "quick", true);
  if (round.meta.sha === pr.headSha) return;
  const known = sinceReviewOf(pr, round, p.sinceReview[key]);
  const check = known ?? (await checkSinceReview(pr, round));
  if (check.result.kind === "changed") startReview(key, "quick", true);
}

// Dev only: this module holds app-wide state (timers, queues, posts in
// flight). Hot-swapping it would leave the UI on a fresh copy while the
// old one keeps running, so reload the page instead.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
