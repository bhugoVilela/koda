/** Comment drafts and posting a review (Comment / Approve), through the Undo window. */

import { sinceReviewOf, stillCurrent } from "./checks";
import { BODY_SEPARATOR, commentStanding } from "./commentChecks";
import { classify } from "./classify";
import { FEEDBACK_FILE } from "./feedback";
import { compareFiles, postReview, type ReviewComment } from "./github";
import { storeAppend } from "./native";
import { type Override, overrides, setPosting, undoable } from "./optimistic";
import { poll } from "./polling";
import { removeWorktree } from "./repos";
import { BOARD_TAB, getState, type PanelItem, setPersisted, setRuntime, type Tab, tabId, toast } from "./store";
import { commentableLines } from "./text";
import type { Finding, PersistedState, PrKey, PrSnapshot, Round } from "./types";
import { blobUrl, openReviewInPanel } from "./views";

// --- drafts and posting --------------------------------------------------

export function setDraft(key: PrKey, findingId: string, draft: { checked: boolean; text: string }) {
  setPersisted((s) => ({
    ...s,
    drafts: { ...s.drafts, [key]: { ...(s.drafts[key] ?? {}), [findingId]: draft } },
  }));
}

/** The review summary for a PR, as typed (or with questions added). */
export function setSummary(key: PrKey, text: string) {
  setRuntime((r) => ({ ...r, summaries: { ...r.summaries, [key]: text } }));
}

/** Close the side panel and tabs showing a PR; returns how to put them back. */
function closeViewsOf(pr: PrSnapshot) {
  const { panel, tabs, activeTab } = getState().r;
  const about = (it: PanelItem | Tab) =>
    it.kind === "github" ? it.url === pr.url || it.url.startsWith(`${pr.url}/`) : "key" in it && it.key === pr.key;
  setRuntime((r) => {
    const stack = r.panel.stack.filter((it) => !about(it));
    const keep = r.tabs.filter((t) => !about(t));
    return {
      ...r,
      panel: stack.length && r.panel.open ? { open: true, stack } : { open: false, stack: [] },
      tabs: keep,
      activeTab: keep.some((t) => tabId(t) === r.activeTab) ? r.activeTab : BOARD_TAB,
    };
  });
  return () => setRuntime((r) => ({ ...r, panel, tabs, activeTab }));
}

/** Approve the PR as it is now, without a review or comments. Undoable for a few seconds. */
export function approve(key: PrKey) {
  const pr = getState().p.prs[key];
  return !!pr && post(key, "APPROVE", "", { approveOnly: { commitId: pr.headSha } });
}

/** How my comments on a PR stand, from what the app has now: the card's words, and whether it suggests Approve. */
export function standingOf(p: PersistedState, pr: PrSnapshot, round: Round | undefined) {
  const me = p.viewer ?? "";
  const { column } = classify(pr, me, {
    ignoredAt: p.ignored[pr.key],
    noRush: p.noRush?.[pr.key],
    manual: p.manual.includes(pr.key),
    pushChecks: p.pushChecks?.[pr.key],
  });
  return commentStanding(pr, round, {
    me,
    column,
    posted: p.posted[pr.key],
    skippedLogged: p.skippedLogged[pr.key],
    since: sinceReviewOf(pr, round, p.sinceReview[pr.key]),
    pushChecks: p.pushChecks?.[pr.key],
  });
}

/** Approve as the card suggests, at the commit that was checked: nothing when that no longer holds. */
export function approveSuggested(key: PrKey) {
  const { p, r } = getState();
  const pr = p.prs[key];
  const commitId = pr && standingOf(p, pr, r.latest[key])?.approve;
  return !!commitId && post(key, "APPROVE", "", { approveOnly: { commitId } });
}

/**
 * Post the ticked comments as one GitHub review. The PR leaves the board
 * and its views close at once; the request goes out after the Undo window.
 * Only a failure is reported, and it puts the PR back. Drafts stay until
 * GitHub accepts, so nothing typed is lost.
 * Returns whether the post was started.
 */
export function post(
  key: PrKey,
  event: "COMMENT" | "APPROVE",
  summary: string,
  /** Re-approve: approve this exact commit, without the review's comments. */
  opts: { approveOnly?: { commitId: string } } = {},
): boolean {
  const { p, r } = getState();
  const pr = p.prs[key];
  const round = opts.approveOnly ? undefined : r.latest[key];
  const me = p.viewer;
  const opId = `review:${key}`;
  if (!pr || !me || r.posting[opId] || (!round && !opts.approveOnly)) return false;
  // A review that's still current posts on today's head, with lines moved there.
  const since = round ? sinceReviewOf(pr, round, p.sinceReview[key]) : null;
  const atHead = stillCurrent(since);
  const lineMap = since && atHead && "lines" in since.result ? (since.result.lines ?? {}) : {};
  const where = (f: Finding): number | null => {
    if (!f.file || !f.line) return f.line;
    if (!atHead) return f.line;
    const moved = lineMap[`${f.file}:${f.line}`];
    return moved === undefined ? f.line : moved;
  };
  const commitId = opts.approveOnly?.commitId ?? (atHead ? pr.headSha : round!.meta.sha);
  const drafts = p.drafts[key] ?? {};
  const posted = new Set(p.posted[key] ?? []);
  const selected = (round?.result.findings ?? []).filter(
    (f) => f.status !== "fixed" && drafts[f.id]?.checked && !posted.has(f.id),
  );
  if (event === "COMMENT" && !selected.length && !summary.trim()) {
    toast("Tick at least one comment, or write a summary.", "error");
    return false;
  }
  const texts = new Map(selected.map((f) => [f.id, (drafts[f.id]?.text ?? f.comment).trim() || f.comment]));
  const roundKey = (id: string) => `${round?.meta.round}:${id}`;
  const alreadySkipped = new Set(p.skippedLogged[key] ?? []);
  const skipped = (round?.result.findings ?? []).filter(
    (f) => f.status !== "fixed" && !selected.includes(f) && !posted.has(f.id) && !alreadySkipped.has(roundKey(f.id)),
  );
  const label = `${pr.repo}#${pr.number}`;

  // Assume it goes through: my request is answered and my review is in.
  const before = pr;
  const override: Override = {
    key,
    settledAt: null,
    apply: (x) => ({
      ...x,
      requestedUsers: x.requestedUsers.filter((u) => u.toLowerCase() !== me.toLowerCase()),
      myLatestReview: {
        author: { login: me, isBot: false },
        state: event === "APPROVE" ? "APPROVED" : "COMMENTED",
        submittedAt: new Date().toISOString(),
      },
    }),
  };
  overrides.set(opId, override);
  setPosting(opId, true);
  setPersisted((s) => (s.prs[key] ? { ...s, prs: { ...s.prs, [key]: override.apply(s.prs[key]) } } : s));
  const reopen = closeViewsOf(pr);

  const putBack = () => {
    overrides.delete(opId);
    setPosting(opId, false);
    // Put the summary back in the box, unless a new one was started meanwhile.
    if (summary.trim() && !getState().r.summaries[key]?.trim()) setSummary(key, summary);
    setPersisted((s) => {
      const cur = s.prs[key];
      return {
        ...s,
        prs: {
          ...s.prs,
          [key]: cur
            ? { ...cur, requestedUsers: before.requestedUsers, myLatestReview: before.myLatestReview }
            : before,
        },
      };
    });
  };

  const send = async () => {
    try {
      const files = selected.length ? await compareFiles(pr.owner, pr.repo, pr.baseRef, commitId) : [];
      const lines = commentableLines(files);
      const inline: ReviewComment[] = [];
      const bodyParts = summary.trim() ? [summary.trim()] : [];
      for (const f of selected) {
        const text = texts.get(f.id)!;
        const line = where(f);
        if (f.file && line && lines.get(f.file)?.has(line)) {
          inline.push({ path: f.file, line, side: "RIGHT", body: text });
        } else {
          // Outside the diff: GitHub would refuse the whole review, so link it in the body.
          const where = f.file
            ? `[\`${f.file}${line ? `:${line}` : ""}\`](${blobUrl(pr, line ? commitId : round!.meta.sha, f.file, line ?? f.line)})`
            : f.title;
          bodyParts.push(`**${where}**\n\n${text}`);
        }
      }
      await postReview(pr.owner, pr.repo, pr.number, {
        commitId,
        event,
        body: bodyParts.join(BODY_SEPARATOR),
        comments: inline,
      });
    } catch (e) {
      putBack();
      const what = event === "APPROVE" ? "approve" : "post the review on";
      toast(`Couldn't ${what} ${label}: ${e instanceof Error ? e.message : String(e)}`, "error", {
        label: "Open",
        run: () => openReviewInPanel(key),
      });
      return;
    }

    // GitHub has it: record it, and only now clear the drafts.
    override.settledAt = Date.now();
    setPersisted((s) => {
      const d = { ...(s.drafts[key] ?? {}) };
      for (const f of selected) delete d[f.id];
      return {
        ...s,
        posted: { ...s.posted, [key]: [...(s.posted[key] ?? []), ...selected.map((f) => f.id)] },
        skippedLogged: {
          ...s.skippedLogged,
          [key]: [...(s.skippedLogged[key] ?? []), ...skipped.map((f) => roundKey(f.id))],
        },
        drafts: { ...s.drafts, [key]: d },
      };
    });
    setPosting(opId, false);
    // Tracking only: what was posted and what was left out.
    // Entries are keyed by pr, round and findingId; a later line wins.
    const at = new Date().toISOString();
    const entry = (f: Finding, outcome: "posted" | "skipped", round: Round) =>
      JSON.stringify({
        at,
        outcome,
        pr: key,
        round: round.meta.round,
        sha: round.meta.sha,
        model: round.meta.model,
        mode: round.meta.mode,
        findingId: f.id,
        severity: f.severity,
        title: f.title,
        file: f.file,
        line: f.line,
        suggested: f.comment,
        submitted: outcome === "posted" ? texts.get(f.id) : null,
        event,
      });
    if (round) {
      for (const f of selected) await storeAppend(FEEDBACK_FILE, entry(f, "posted", round));
      for (const f of skipped) await storeAppend(FEEDBACK_FILE, entry(f, "skipped", round));
    }
    if (event === "APPROVE" && !p.manual.includes(key)) void removeWorktree(pr, p.settings).catch(() => null);
    void poll();
  };

  undoable(
    event === "APPROVE" ? `Approved ${label}` : `Commented on ${label}`,
    () => void send(),
    () => {
      putBack();
      reopen();
    },
  );
  return true;
}

// Dev only: this module holds app-wide state (timers, queues, posts in
// flight). Hot-swapping it would leave the UI on a fresh copy while the
// old one keeps running, so reload the page instead.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
