/** The review queue: running review rounds with Claude, one or a few at a time, and automatic follow-ups. */

import { checkSinceReview, sinceReviewOf, stillCurrent } from "./checks";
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
export const restartAfterCancel = new Set<PrKey>();
let active = 0;

export function startReview(key: PrKey, mode: ReviewMode) {
  const job = getState().r.jobs[key];
  if (job?.kind === "queued" || job?.kind === "running") return;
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
    // New commits since the last round: a follow-up that builds on it.
    const previous = last && last.meta.sha !== pr.headSha ? last : null;
    let sinceDiff: string | null = null;
    if (previous) {
      setJob(key, {
        kind: "running",
        mode,
        step: 0,
        activity: "Checking what changed since the last round",
        startedAt,
      });
      const check = await checkSinceReview(pr, previous);
      if (stillCurrent(check)) {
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
      discussion: await fetchDiscussion(pr.owner, pr.repo, pr.number, p.viewer ?? "").catch(() => null),
      mode,
      choice: p.settings[mode],
      worktree,
      clonePath: clone.path,
      round: roundNo,
      previous,
      sinceDiff,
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
    setJob(key, null);
    return;
  }
  await cancelReview(key);
}

export const clearFailure = (key: PrKey) => setJob(key, null);

/**
 * My review was requested again: if I reviewed it before and the author
 * changed code since, run a quick follow-up on just those changes. Nothing
 * runs when only the base branch came in, or when the setting is off.
 */
export async function followUpIfChanged(key: PrKey) {
  const { p, r } = getState();
  const pr = p.prs[key];
  const round = r.latest[key];
  const job = r.jobs[key];
  if (!p.settings.autoFollowUp || !pr || !round || round.meta.sha === pr.headSha) return;
  if (job?.kind === "queued" || job?.kind === "running") return;
  const known = sinceReviewOf(pr, round, p.sinceReview[key]);
  const check = known ?? (await checkSinceReview(pr, round));
  if (check.result.kind === "changed") startReview(key, "quick");
}

// Dev only: this module holds app-wide state (timers, queues, posts in
// flight). Hot-swapping it would leave the UI on a fresh copy while the
// old one keeps running, so reload the page instead.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
