/** Re-approval and since-review checks: what changed since my approval, or since the latest review round. */

import { listOf, pushCheckCandidates } from "./classify";
import { post } from "./posting";
import { checkReapproval, type ReapprovalCheck, type ReapprovalResult } from "./reapproval";
import { findLocalClone } from "./repos";
import { getState, setPersisted } from "./store";
import type { PrKey, PrSnapshot, PushCheck, Round } from "./types";
import { pushPanel } from "./views";

// --- re-approval checks ---------------------------------------------------

/** PRs I approved before, now back on my list with a new head. */
function reapprovalCandidates() {
  const { p } = getState();
  const me = p.viewer ?? "";
  return Object.values(p.prs).filter(
    (pr) => pr.myApprovedSha && pr.myApprovedSha !== pr.headSha && listOf(pr, me) === "toReview",
  );
}

let checkingReapprovals = false;

/**
 * Work out what changed since my last approval for each candidate, one at a
 * time in the background. Results are kept per approved/head commit pair.
 * Uses the local clone only: never clones a repository just for this.
 */
export async function runReapprovalChecks() {
  if (checkingReapprovals) return;
  checkingReapprovals = true;
  try {
    // Forget checks for PRs that left the board.
    setPersisted((s) => ({
      ...s,
      reapproval: Object.fromEntries(Object.entries(s.reapproval).filter(([k]) => s.prs[k])),
      sinceReview: Object.fromEntries(Object.entries(s.sinceReview ?? {}).filter(([k]) => s.prs[k])),
      pushChecks: Object.fromEntries(Object.entries(s.pushChecks ?? {}).filter(([k]) => s.prs[k])),
      noRush: Object.fromEntries(Object.entries(s.noRush ?? {}).filter(([k]) => s.prs[k])),
    }));
    for (const pr of reapprovalCandidates()) {
      const approvedSha = pr.myApprovedSha!;
      const done = getState().p.reapproval[pr.key];
      if (done && done.approvedSha === approvedSha && done.headSha === pr.headSha) continue;
      const settings = getState().p.settings;
      const clone = await findLocalClone(pr, settings).catch(() => null);
      const result: ReapprovalResult = clone
        ? await checkReapproval({
            key: pr.key,
            number: pr.number,
            baseRef: pr.baseRef,
            approvedSha,
            headSha: pr.headSha,
            clone: clone.path,
            remote: clone.remote,
          }).catch((e) => ({ kind: "unknown" as const, reason: e instanceof Error ? e.message : String(e) }))
        : { kind: "unknown", reason: "No local clone of this repository." };
      setPersisted((s) => ({
        ...s,
        reapproval: {
          ...s.reapproval,
          [pr.key]: { approvedSha, headSha: pr.headSha, checkedAt: new Date().toISOString(), result },
        },
      }));
    }
    await runPushChecks();
    // Reviewed PRs with new commits: is the review still current?
    for (const pr of Object.values(getState().p.prs)) {
      const round = getState().r.latest[pr.key];
      if (!round || round.meta.sha === pr.headSha) continue;
      const done = getState().p.sinceReview[pr.key];
      if (done && done.approvedSha === round.meta.sha && done.headSha === pr.headSha) continue;
      await checkSinceReview(pr, round);
    }
  } finally {
    checkingReapprovals = false;
  }
}

const RETRY_UNKNOWN_MS = 60 * 60 * 1000;

/**
 * For feedback on an older commit, did the author change code since, or only
 * bring in the base branch? The board's columns read the answers (see
 * pushedSince). Cached per commit and head; an "unknown" is retried hourly.
 */
async function runPushChecks() {
  const me = getState().p.viewer ?? "";
  for (const pr of Object.values(getState().p.prs)) {
    if (listOf(pr, me) === "hidden" && !getState().p.manual.includes(pr.key)) continue;
    const due = pushCheckCandidates(pr, me, getState().p.noRush?.[pr.key]).filter((sha) => {
      const c = getState().p.pushChecks?.[pr.key]?.[sha];
      if (!c || c.headSha !== pr.headSha) return true;
      return c.kind === "unknown" && Date.now() - Date.parse(c.checkedAt) > RETRY_UNKNOWN_MS;
    });
    if (!due.length) continue;
    const clone = await findLocalClone(pr, getState().p.settings).catch(() => null);
    for (const sha of due) {
      const result: ReapprovalResult = clone
        ? await checkReapproval({
            key: pr.key,
            number: pr.number,
            baseRef: pr.baseRef,
            approvedSha: sha,
            headSha: pr.headSha,
            clone: clone.path,
            remote: clone.remote,
          }).catch((e) => ({ kind: "unknown" as const, reason: e instanceof Error ? e.message : String(e) }))
        : { kind: "unknown", reason: "No local clone of this repository." };
      const kind: PushCheck["kind"] =
        result.kind === "identical" || result.kind === "resolved"
          ? "baseOnly"
          : result.kind === "changed"
            ? "changed"
            : "unknown";
      setPersisted((s) => ({
        ...s,
        pushChecks: {
          ...s.pushChecks,
          [pr.key]: {
            ...(s.pushChecks?.[pr.key] ?? {}),
            [sha]: { headSha: pr.headSha, kind, checkedAt: new Date().toISOString() },
          },
        },
      }));
    }
  }
}

/** Compare the latest review round's commit with the PR head, and keep the result. */
export async function checkSinceReview(pr: PrSnapshot, round: Round): Promise<ReapprovalCheck> {
  const settings = getState().p.settings;
  const clone = await findLocalClone(pr, settings).catch(() => null);
  const track = openFindingRefs(round);
  const result: ReapprovalResult = clone
    ? await checkReapproval({
        key: pr.key,
        number: pr.number,
        baseRef: pr.baseRef,
        approvedSha: round.meta.sha,
        headSha: pr.headSha,
        clone: clone.path,
        remote: clone.remote,
        track,
      }).catch((e) => ({ kind: "unknown" as const, reason: e instanceof Error ? e.message : String(e) }))
    : { kind: "unknown", reason: "No local clone of this repository." };
  const check = { approvedSha: round.meta.sha, headSha: pr.headSha, checkedAt: new Date().toISOString(), result };
  setPersisted((s) => ({ ...s, sinceReview: { ...s.sinceReview, [pr.key]: check } }));
  return check;
}

const openFindingRefs = (round: Round) =>
  round.result.findings
    .filter((f) => f.status !== "fixed" && !f.conversation?.dismissed && f.file && f.line)
    .map((f) => ({ file: f.file!, line: f.line! }));

/**
 * The review's standing against the PR head: null when the review covers
 * the head; otherwise the check (once it has run) comparing the two.
 */
export function sinceReviewOf(pr: PrSnapshot, round: Round | undefined, check: ReapprovalCheck | undefined) {
  if (!round || round.meta.sha === pr.headSha) return null;
  return check && check.approvedSha === round.meta.sha && check.headSha === pr.headSha ? check : undefined;
}

/** The review still holds at the head: nothing but the base branch came in. */
export const stillCurrent = (check: ReapprovalCheck | null | undefined) =>
  !!check && (check.result.kind === "identical" || check.result.kind === "resolved");

/** The current re-approval check for a PR, if it matches its head and my last approval. */
export function currentReapproval(pr: PrSnapshot, check: ReapprovalCheck | undefined) {
  return check && check.headSha === pr.headSha && check.approvedSha === pr.myApprovedSha ? check : null;
}

/** Approve again, at the head commit that was checked against my approval. */
export function reapprove(key: PrKey) {
  const { p } = getState();
  const pr = p.prs[key];
  const check = pr && currentReapproval(pr, p.reapproval[key]);
  if (!pr || !check) return false;
  return post(key, "APPROVE", "", { approveOnly: { commitId: check.headSha } });
}

export const openReapproval = (key: PrKey) => pushPanel({ kind: "since", key, of: "approval" });
export const openSinceReview = (key: PrKey) => pushPanel({ kind: "since", key, of: "review" });

// Dev only: this module holds app-wide state (timers, queues, posts in
// flight). Hot-swapping it would leave the UI on a fresh copy while the
// old one keeps running, so reload the page instead.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
