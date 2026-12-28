import { currentReapproval, openReviewInPanel, reapprove, sinceReviewOf, startReview } from "../lib/app";
import type { ReapprovalCheck } from "../lib/reapproval";
import { useStore } from "../lib/store";
import { shortSha } from "../lib/text";
import type { PrSnapshot } from "../lib/types";
import { PatchView } from "./DiffView";

/** CI states that should stop a one-click re-approval. */
export const CI_BLOCKS = new Set(["FAILURE", "ERROR"]);

/** The card's one-line summary of a re-approval check. */
export function reapprovalLabel(check: ReapprovalCheck): { text: string; tone: "ok" | "warn" | "" } | null {
  const r = check.result;
  switch (r.kind) {
    case "identical":
      return { text: "Just a rebase or merge, nothing changed since your approval", tone: "ok" };
    case "resolved":
      return r.stillUsed.length
        ? { text: "Just a rebase or merge · check resolved conflicts", tone: "warn" }
        : { text: "Just a rebase or merge, conflicts resolved, nothing changed since your approval", tone: "ok" };
    case "changed": {
      const n = r.added + r.removed;
      return { text: `${n} line${n === 1 ? "" : "s"} changed since your approval`, tone: "warn" };
    }
    default:
      return null;
  }
}

/** The card's one-line summary of how a review stands after new commits. */
export function sinceReviewLabel(
  check: ReapprovalCheck | undefined,
  base: string,
): { text: string; tone: "ok" | "warn" | "" } {
  const r = check?.result;
  switch (r?.kind) {
    case "identical":
      return { text: `Review still current · only ${base} came in`, tone: "ok" };
    case "resolved":
      return r.stillUsed.length
        ? { text: "Review still current · check resolved conflicts", tone: "warn" }
        : { text: "Review still current · conflicts resolved", tone: "ok" };
    case "changed": {
      const n = r.added + r.removed;
      return { text: `${n} line${n === 1 ? "" : "s"} changed since review`, tone: "warn" };
    }
    default:
      return { text: "New commits", tone: "warn" };
  }
}

/** One-click re-approval is offered when nothing new needs reading and CI isn't failing. */
export const canReapprove = (pr: PrSnapshot, check: ReapprovalCheck) =>
  (check.result.kind === "identical" || check.result.kind === "resolved") && !CI_BLOCKS.has(pr.ciState ?? "");

/**
 * What changed since my approval, or since the latest review round: the
 * check's result, in the side panel.
 */
export function SinceView({ prKey, of }: { prKey: string; of: "approval" | "review" }) {
  const pr = useStore((s) => s.p.prs[prKey]);
  const round = useStore((s) => s.r.latest[prKey]);
  const job = useStore((s) => s.r.jobs[prKey]);
  const storedApproval = useStore((s) => s.p.reapproval[prKey]);
  const storedReview = useStore((s) => s.p.sinceReview[prKey]);
  const posting = useStore((s) => !!s.r.posting[`review:${prKey}`]);
  if (!pr) return <p className="pad">This pull request is no longer on your lists.</p>;
  const check = of === "approval" ? currentReapproval(pr, storedApproval) : sinceReviewOf(pr, round, storedReview);
  if (of === "review" && check === null)
    return <p className="pad dim">The latest review covers the PR's current commit.</p>;
  if (!check) return <p className="pad dim">Checking what changed…</p>;
  const r = check.result;
  const from = shortSha(check.approvedSha);
  const to = shortSha(check.headSha);
  const what = of === "approval" ? "your approval" : "this review";
  const busy = job?.kind === "queued" || job?.kind === "running";

  return (
    <div className="page reapproval">
      <h1>
        Since {what}{" "}
        <span className="dim">
          {pr.repo}#{pr.number}
        </span>
      </h1>
      <p className="dim small">
        {of === "approval" ? `You approved ${from}` : `The review covered ${from}`}; the PR is now at {to}. This replays
        exactly that code onto today's <code>{pr.baseRef}</code> and compares the result with the PR.
      </p>
      {of === "approval" && pr.ciState && (
        <p className="small">
          CI:{" "}
          <span className={CI_BLOCKS.has(pr.ciState) ? "error" : pr.ciState === "SUCCESS" ? "add-text" : "dim"}>
            {pr.ciState.toLowerCase()}
          </span>
        </p>
      )}

      {r.kind === "identical" && (
        <div className="notice">
          Nothing changed. The new commits only brought in {pr.baseRef}
          {of === "review"
            ? ", so the review still holds: comments post on the latest commit, with lines moved where needed."
            : "."}
        </div>
      )}

      {r.kind === "resolved" && (
        <>
          <div className="notice">
            Nothing new from the author. The new commits merged {pr.baseRef} and resolved conflicts in{" "}
            {r.conflicted.length} file
            {r.conflicted.length === 1 ? "" : "s"} by keeping the code{" "}
            {of === "approval" ? "you approved" : "that was reviewed"}.
          </div>
          {r.stillUsed.length > 0 && (
            <div className="notice error">
              The resolution dropped names that are still used elsewhere:
              <ul>
                {r.stillUsed.map((u) => (
                  <li key={u.name}>
                    <code>{u.name}</code> in {u.files.join(", ")}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <h2>What the resolution dropped from {pr.baseRef}</h2>
          {r.dropped.length === 0 && <p className="dim small">Nothing: the conflicts only overlapped.</p>}
          {r.dropped.map((d) => (
            <div key={d.file} className="file-block">
              <div className="file-head">
                <span className="file-path">{d.file}</span>
                <span className="del-text small">−{d.lines.length}</span>
              </div>
              <pre className="dropped">{d.lines.join("\n")}</pre>
            </div>
          ))}
          {r.conflicted.some((f) => !r.dropped.some((d) => d.file === f)) && (
            <p className="dim small">
              Also conflicted, nothing dropped:{" "}
              {r.conflicted.filter((f) => !r.dropped.some((d) => d.file === f)).join(", ")}
            </p>
          )}
        </>
      )}

      {r.kind === "changed" && (
        <>
          <div className="notice">
            The author changed {r.files.length} file{r.files.length === 1 ? "" : "s"} since {what}:{" "}
            <span className="add-text">+{r.added}</span> <span className="del-text">−{r.removed}</span>. Changes that
            came from {pr.baseRef} are left out.
          </div>
          <PatchView diff={r.diff} />
        </>
      )}

      {r.kind === "unknown" && <div className="notice">Couldn't compare: {r.reason}</div>}

      <div className="modal-actions">
        <button onClick={() => openReviewInPanel(prKey)}>Review</button>
        {of === "review" && (r.kind === "changed" || r.kind === "unknown") && (
          <button className="primary" disabled={busy} onClick={() => startReview(prKey, "quick")}>
            {busy ? "Following up…" : "Follow-up review"}
          </button>
        )}
        {of === "approval" && canReapprove(pr, check) && (
          <button className="primary" disabled={posting} onClick={() => reapprove(prKey)}>
            Re-approve
          </button>
        )}
      </div>
    </div>
  );
}
