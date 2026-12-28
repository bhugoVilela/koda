/**
 * Changes to a review's findings from the review's own conversation (the one
 * "Open in terminal" resumes), through `koda review`. They go into the latest
 * round in place, each finding keeping what the conversation changed
 * (`Finding.conversation`): added ones are tagged, changed ones keep the
 * review's own values, dismissed ones are hidden until restored. Posted
 * findings can't be changed, and a comment I edited is never overwritten: the
 * new one is offered instead.
 */
import { storeWrite } from "./native";
import { reviewDir } from "./reviewQueue";
import { rundown } from "./reviewer";
import { getState, setPersisted, setRuntime } from "./store";
import type { Draft, EditableField, Finding, FindingChanges, PrKey, Round, Severity } from "./types";

const SEVERITIES: Severity[] = ["high", "medium", "low", "nit"];
const FIELDS: EditableField[] = ["severity", "title", "file", "line", "explanation", "suggestion", "comment"];

type Fields = Pick<Finding, EditableField>;
/** A new finding's fields: these four it needs, the rest may be missing. */
type NewFields = Pick<Fields, "severity" | "title" | "explanation" | "comment"> & Partial<Fields>;

export type FindingEdit =
  | { action: "add"; fields: NewFields }
  | { action: "update"; id: string; fields: Partial<Fields> }
  | { action: "dismiss"; id: string; reason: string }
  | { action: "restore"; id: string };

/** Dismissed in the conversation: hidden on the page, and a follow-up is told not to raise it again. */
export const isDismissed = (f: Finding) => !!f.conversation?.dismissed;

/** One field's value from a request, checked, or why it can't be used. */
function field(name: EditableField, v: unknown): { value: Fields[EditableField] } | { error: string } {
  const text = typeof v === "string" ? v.trim() : null;
  switch (name) {
    case "severity":
      return text && (SEVERITIES as string[]).includes(text)
        ? { value: text as Severity }
        : { error: `severity is one of ${SEVERITIES.join(", ")}.` };
    case "title":
    case "explanation":
    case "comment":
      return text ? { value: text } : { error: `${name} can't be empty.` };
    case "file":
    case "suggestion":
      if (v === null || text === "") return { value: null };
      return text ? { value: text } : { error: `${name} is text, or empty to clear it.` };
    case "line":
      if (v === null) return { value: null };
      return typeof v === "number" && Number.isInteger(v) && v > 0
        ? { value: v }
        : { error: "line is a line number from 1, or none to clear it." };
  }
}

/** The fields a request gives, checked; `all` requires the ones a new finding needs. */
function fieldsOf(raw: unknown, all: boolean): { fields: Partial<Fields> } | { error: string } {
  const given = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const fields: Partial<Fields> = {};
  for (const name of FIELDS) {
    if (!(name in given) || given[name] === undefined) continue;
    const got = field(name, given[name]);
    if ("error" in got) return got;
    (fields as Record<string, unknown>)[name] = got.value;
  }
  if (all) {
    const missing = (["severity", "title", "explanation", "comment"] as const).filter((n) => !(n in fields));
    if (missing.length) return { error: `A new finding needs ${missing.join(", ")}.` };
  }
  return { fields };
}

/** The edit a `koda review` request asks for, checked, or why it can't be done. */
export function parseEdit(request: Record<string, unknown>): FindingEdit | { error: string } {
  const id = typeof request.id === "string" ? request.id.trim() : "";
  const needsId = request.action !== "add";
  if (needsId && !id) return { error: "Say which finding, by its id (`koda review list`)." };
  switch (request.action) {
    case "add": {
      const got = fieldsOf(request.fields, true);
      return "error" in got ? got : { action: "add", fields: got.fields as NewFields };
    }
    case "update": {
      const got = fieldsOf(request.fields, false);
      if ("error" in got) return got;
      if (!Object.keys(got.fields).length) return { error: "Give at least one field to change." };
      return { action: "update", id, fields: got.fields };
    }
    case "dismiss": {
      const reason = typeof request.reason === "string" ? request.reason.trim() : "";
      return reason ? { action: "dismiss", id, reason } : { error: "Say why it's dismissed (--reason)." };
    }
    case "restore":
      return { action: "restore", id };
    default:
      return { error: `koda review doesn't know "${String(request.action)}".` };
  }
}

/** What an edit is applied with: the PR's posted ids, my drafts, every id it has used, and the time. */
export interface EditContext {
  posted: string[];
  drafts: Record<string, Draft>;
  usedIds: string[];
  now: string;
}

export type EditResult = { round: Round; drafts: Record<string, Draft>; id: string; note?: string } | { error: string };

const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);

/** Drop what no longer says anything, so a finding back as the review had it carries no record. */
function tidy(c: FindingChanges): FindingChanges | undefined {
  const out = { ...c };
  if (out.was && !Object.keys(out.was).length) delete out.was;
  if (!out.added) delete out.added;
  if (!out.offered) delete out.offered;
  if (!out.dismissed) delete out.dismissed;
  return out.added || out.was || out.dismissed || out.offered ? out : undefined;
}

/** A finding with its record of changes, or without one when there's nothing to keep. */
function withChanges(f: Finding, c: FindingChanges): Finding {
  const next = { ...f, conversation: tidy(c) };
  if (!next.conversation) delete next.conversation;
  return next;
}

/** Apply one edit to a round, without saving anything. */
export function applyEdit(round: Round, edit: FindingEdit, ctx: EditContext): EditResult {
  const findings = round.result.findings;
  const drafts = { ...ctx.drafts };
  const done = (next: Finding[], id: string, note?: string): EditResult => ({
    round: { ...round, result: { ...round.result, findings: next } },
    drafts,
    id,
    note,
  });

  if (edit.action === "add") {
    const used = new Set([...ctx.usedIds, ...findings.map((f) => f.id)]);
    let n = 1;
    while (used.has(`C${n}`)) n++;
    const id = `C${n}`;
    const f: Finding = {
      ...edit.fields,
      id,
      file: edit.fields.file ?? null,
      line: edit.fields.line ?? null,
      suggestion: edit.fields.suggestion ?? null,
      status: "new",
      conversation: { added: true, at: ctx.now },
    };
    if (f.line !== null && !f.file) return { error: "A line needs a file." };
    return done([...findings, f], id);
  }

  const at = findings.findIndex((f) => f.id.toLowerCase() === edit.id.toLowerCase());
  if (at < 0) {
    const ids = findings.map((f) => f.id).join(", ");
    return { error: `Round ${round.meta.round} has no finding ${edit.id}${ids ? ` (it has ${ids})` : ""}.` };
  }
  const f = findings[at];
  const id = f.id;
  const replace = (g: Finding) => findings.map((x, i) => (i === at ? g : x));
  const c: FindingChanges = { ...f.conversation, at: ctx.now };
  if (ctx.posted.includes(id) && edit.action !== "restore") {
    return { error: `${id} is posted on GitHub already: Koda can't change or dismiss it.` };
  }

  switch (edit.action) {
    case "update": {
      if (c.dismissed) return { error: `${id} is dismissed: restore it first (koda review restore).` };
      const changed = FIELDS.filter((k) => k in edit.fields && !same(edit.fields[k], f[k]));
      if (!changed.length) return done(findings, id, `${id} already says that: nothing changed.`);
      const next = { ...f, ...edit.fields };
      if (next.line !== null && !next.file) return { error: "A line needs a file." };
      if (!c.added) {
        const was = { ...c.was };
        for (const k of changed) {
          if (!(k in was)) (was as Record<string, unknown>)[k] = f[k];
          else if (same(was[k], next[k])) delete was[k];
        }
        c.was = was;
      }
      let note: string | undefined;
      if (changed.includes("comment")) {
        const draft = drafts[id];
        // My draft follows the review's comment until I write my own words.
        if (draft && draft.text === f.comment) drafts[id] = { ...draft, text: next.comment };
        else if (draft && draft.text !== next.comment) {
          c.offered = true;
          note = `The reviewer has edited ${id}'s comment, so Koda keeps their text and offers yours beside it.`;
        } else c.offered = false;
      }
      return done(replace(withChanges(next, c)), id, note);
    }
    case "dismiss": {
      if (c.dismissed) return { error: `${id} is dismissed already.` };
      c.dismissed = { reason: edit.reason, at: ctx.now };
      // Out of my review too; ticking it again after a restore is up to me.
      if (drafts[id]?.checked) drafts[id] = { ...drafts[id], checked: false };
      return done(replace(withChanges(f, c)), id);
    }
    case "restore": {
      if (!c.dismissed) return { error: `${id} isn't dismissed.` };
      delete c.dismissed;
      return done(replace(withChanges(f, c)), id);
    }
  }
}

// --- in the app ----------------------------------------------------------

/** Every finding id the PR has used: drafts, posted and sent ones may be from earlier rounds. */
function usedIds(key: PrKey): string[] {
  const { p } = getState();
  return [...Object.keys(p.drafts[key] ?? {}), ...(p.posted[key] ?? []), ...(p.sentToClaude[key] ?? [])];
}

/** Saves of one PR's round, one after another, so the file ends as the state does. */
const saving = new Map<PrKey, Promise<void>>();

/** Keep the latest round as it now is: in the app, and in its file (and rundown). */
function saveRound(key: PrKey, round: Round): Promise<void> {
  setRuntime((r) => ({ ...r, latest: { ...r.latest, [key]: round } }));
  const write = async () => {
    const now = getState().r.latest[key];
    if (now?.meta.round !== round.meta.round) return;
    const { p } = getState();
    const pr = p.prs[key] ?? p.myPrs[key];
    await storeWrite(`${reviewDir(key)}/round-${round.meta.round}.json`, JSON.stringify(now, null, 1));
    if (pr) await storeWrite(`${reviewDir(key)}/round-${round.meta.round}.md`, rundown(pr, now));
  };
  const next = (saving.get(key) ?? Promise.resolve()).then(write, write);
  saving.set(key, next);
  return next;
}

/** Why a PR's latest round can't be changed now, or null. */
function blocked(key: PrKey): string | null {
  const { r } = getState();
  if (!r.latest[key]) return `Koda has no review of ${key}.`;
  const job = r.jobs[key];
  if (job?.kind === "queued" || job?.kind === "running")
    return `A new review round of ${key} is running: change the findings once it's done.`;
  return null;
}

/** Apply an edit to a PR's latest round and keep it. */
export async function editFindings(
  key: PrKey,
  edit: FindingEdit,
): Promise<{ ok: true; finding: string; note?: string } | { ok: false; error: string }> {
  const why = blocked(key);
  if (why) return { ok: false, error: why };
  const { p, r } = getState();
  const result = applyEdit(r.latest[key], edit, {
    posted: p.posted[key] ?? [],
    drafts: p.drafts[key] ?? {},
    usedIds: usedIds(key),
    now: new Date().toISOString(),
  });
  if ("error" in result) return { ok: false, error: result.error };
  if (result.round !== r.latest[key] || result.drafts !== p.drafts[key]) {
    setPersisted((s) => ({ ...s, drafts: { ...s.drafts, [key]: result.drafts } }));
    await saveRound(key, result.round);
  }
  return { ok: true, finding: result.id, note: result.note };
}

/** A finding as `koda review list` shows it. */
export function listFindings(key: PrKey) {
  const { p, r } = getState();
  const round = r.latest[key];
  if (!round) return { ok: false as const, error: `Koda has no review of ${key}.` };
  const posted = p.posted[key] ?? [];
  const drafts = p.drafts[key] ?? {};
  return {
    ok: true as const,
    round: round.meta.round,
    sha: round.meta.sha,
    findings: round.result.findings.map((f) => ({
      ...f,
      posted: posted.includes(f.id),
      // My own words in its comment draft, which an update to `comment` won't overwrite.
      draftEdited: !!drafts[f.id] && drafts[f.id].text !== f.comment,
    })),
  };
}

/** Restore a dismissed finding from the Review page. */
export const restoreFinding = (key: PrKey, id: string) => editFindings(key, { action: "restore", id });

/**
 * The comment the conversation offered for a finding I'd edited: take it
 * (my draft becomes it) or keep mine. Either way it's no longer offered.
 */
export async function settleOffer(key: PrKey, id: string, take: boolean) {
  const { p, r } = getState();
  const round = r.latest[key];
  const f = round?.result.findings.find((x) => x.id === id);
  if (!round || !f?.conversation?.offered) return;
  if (take) {
    const draft = p.drafts[key]?.[id];
    setPersisted((s) => ({
      ...s,
      drafts: {
        ...s.drafts,
        [key]: { ...(s.drafts[key] ?? {}), [id]: { checked: draft?.checked ?? true, text: f.comment } },
      },
    }));
  }
  const next = withChanges(f, { ...f.conversation, offered: false });
  await saveRound(key, {
    ...round,
    result: { ...round.result, findings: round.result.findings.map((x) => (x.id === id ? next : x)) },
  });
}
