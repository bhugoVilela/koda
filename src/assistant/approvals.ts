/**
 * The user's approval, in their own words, for a plan's planner.
 *
 * The assistant only asks (`koda approval send --plan <id>`): it never gives
 * the words. Koda takes them from what the user sent in the bar in this run of
 * the app, always a whole message, and shows them in the prompt with the plan
 * they go to. Only the user's Allow makes a grant, good for one send to that
 * plan, which the command then picks up.
 *
 * What makes it unforgeable is that the planner doesn't trust the message it
 * gets: it runs `koda approval check <id>`, and Koda answers from the record
 * kept here, in the app's memory. Any Claude can write a message that looks
 * like an approval, or a file; none can put a record here without the prompt.
 * Nothing is kept on disk for the same reason: after a restart Koda can't
 * vouch for an old approval, and says to ask the user.
 */
import type { ApprovalAsk } from "./model";

/** An approval the user allowed, as `koda approval check` confirms it. */
export interface Approval extends ApprovalAsk {
  id: string;
  /** When it was last checked before now (ms): the same approval sent again isn't a new one. */
  checkedAt?: number;
}

/** How long after Allow its command may pick the grant up: it runs at once. */
export const GRANT_MS = 60_000;

export const APPROVAL_FORM = 'koda approval send --plan <id> [--message "part of their message"]';

const COMMAND = /^\s*koda(?:\s+--plan\s+\S+)?\s+approval\s+send\b/;
/** The one form Koda takes: nothing chained, expanded or redirected, so what's shown is all that runs. */
const EXACT = /^\s*koda approval send --plan ([a-z0-9]{1,32})(?: --message (?:"([^"$`\\]+)"|'([^']+)'))?\s*$/;

/** What a command asks to send: null when it isn't `koda approval send`. */
export function parseSend(command: string): { plan: string; part: string } | { error: string } | null {
  if (!COMMAND.test(command)) return null;
  const m = EXACT.exec(command);
  if (!m) return { error: `Run it alone, exactly as: ${APPROVAL_FORM}` };
  return { plan: m[1], part: (m[2] ?? m[3] ?? "").trim() };
}

const loose = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => b.toString(16).padStart(2, "0")).join("");

export class Approvals {
  /** What the user typed in this conversation, in this run of the app, oldest first. */
  private typed: { text: string; at: number; attachments: number }[] = [];
  private grants: { approval: Approval; until: number }[] = [];
  private records = new Map<string, Approval>();

  /** `planTitle`: a plan's title, or null when Koda has no such plan. */
  constructor(private readonly planTitle: (id: string) => string | null) {}

  /** The user typed and sent this in the bar. */
  heard(text: string, at: number, attachments = 0) {
    if (text.trim()) this.typed.push({ text: text.trim(), at, attachments });
  }

  /** Start fresh: the old conversation's words can't be sent any more. Approvals already given still check. */
  forget() {
    this.typed = [];
    this.grants = [];
  }

  /** What to ask the user for `command`; an error to refuse it with; null when it's another command. */
  ask(command: string): ApprovalAsk | { error: string } | null {
    const send = parseSend(command);
    if (!send || "error" in send) return send;
    const planTitle = this.planTitle(send.plan);
    if (planTitle === null) return { error: `Koda has no plan "${send.plan}".` };
    const said = send.part ? this.typed.filter((t) => loose(t.text).includes(loose(send.part))) : this.typed;
    const words = said[said.length - 1];
    if (!words)
      return {
        error: send.part
          ? "The user typed no message with those words since Koda started or this conversation began. Quote a part of theirs exactly, or ask them to say it again."
          : "The user has typed nothing since Koda started or this conversation began: ask them to say it again.",
      };
    return { plan: send.plan, planTitle, words: words.text, at: words.at, attachments: words.attachments };
  }

  /** The user allowed `ask`, as the prompt showed it. */
  grant(ask: ApprovalAsk, now: number) {
    this.grants.push({ approval: { ...ask, id: newId() }, until: now + GRANT_MS });
  }

  /** The command picks up what the user allowed for `plan`, once. */
  take(plan: string, now: number): Approval | null {
    this.grants = this.grants.filter((g) => g.until >= now);
    const i = this.grants.findIndex((g) => g.approval.plan === plan);
    if (i < 0) return null;
    const [{ approval }] = this.grants.splice(i, 1);
    this.records.set(approval.id, approval);
    return approval;
  }

  /** The approval `id` for `plan`, if the user gave it, with when it was checked before. */
  check(plan: string, id: string, now: number): Approval | null {
    const a = this.records.get(id);
    if (a?.plan !== plan) return null;
    this.records.set(id, { ...a, checkedAt: now });
    return a;
  }
}
