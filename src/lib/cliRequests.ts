/**
 * Requests from the `koda` CLI. The app's native side receives them on a
 * socket and hands them here; each waits for its answer.
 */
import { incomingOf } from "../assistant/incoming";
import { appAssistant } from "../assistant/pipe";
import { replyToThread, resolveThread } from "./github";
import { kodaReply, onKodaRequest, storeRead, type KodaAnswer, type KodaRequest } from "./native";
import { refreshPr } from "./polling";
import { editFindings, listFindings, parseEdit } from "./reviewEdits";
import { listActions, runAsked } from "./runActions";
import { openOutsideStory, startWithMessage, storyPath } from "./stories";
import { getState, subscribe } from "./store";
import { showSubtask } from "./views";

/** Once the saved state is loaded, so settings and plans are known. */
function whenReady(): Promise<void> {
  if (getState().r.ready) return Promise.resolve();
  return new Promise((resolve) => {
    const off = subscribe(() => {
      if (!getState().r.ready) return;
      off();
      resolve();
    });
  });
}

/** The plan a request names, or why it can't be used. */
async function planOf(request: KodaRequest["request"]): Promise<{ id: string } | KodaAnswer> {
  if (!getState().p.settings.plansTab) {
    return { ok: false, error: "Plans is off in Koda: turn it on in Settings › General, then try again." };
  }
  const id = typeof request.plan === "string" ? request.plan : "";
  const exists = /^[a-z0-9]{1,32}$/.test(id) && (await storeRead(storyPath(id, "story.json")).catch(() => null));
  return exists ? { id } : { ok: false, error: `Koda has no plan "${id}".` };
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The PR a request names, as Koda keys it (case as GitHub has it, when Koda shows it). */
function prOf(request: KodaRequest["request"]): string | null {
  const { repo, number } = request;
  if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return null;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) return null;
  const key = `${repo}#${number}`;
  const { myPrs, prs } = getState().p;
  return [...Object.keys(myPrs), ...Object.keys(prs)].find((k) => k.toLowerCase() === key.toLowerCase()) ?? key;
}

/** `koda pr reply`: reply in a review thread, then resolve it only when asked. */
async function replyOnPr(request: KodaRequest["request"]): Promise<KodaAnswer> {
  const pr = prOf(request);
  const thread = typeof request.thread === "string" ? request.thread.trim() : "";
  const body = typeof request.body === "string" ? request.body.trim() : "";
  if (!pr) return { ok: false, error: "Name the PR as owner/repo#123." };
  if (!thread) return { ok: false, error: "Say which thread to reply in." };
  if (!body) return { ok: false, error: "The reply is empty." };
  try {
    await replyToThread(thread, body);
  } catch (e) {
    return { ok: false, error: `GitHub didn't take the reply on ${pr}: ${message(e)}` };
  }
  if (request.resolve === true) {
    try {
      await resolveThread(thread);
    } catch (e) {
      return { ok: false, error: `Replied on ${pr}, but GitHub didn't resolve the thread: ${message(e)}` };
    }
  }
  return { ok: true };
}

/** `koda review`: list or change the findings of a PR's latest review round. */
async function reviewFindings(request: KodaRequest["request"]): Promise<KodaAnswer> {
  const pr = prOf(request);
  if (!pr) return { ok: false, error: "Name the PR as owner/repo#123." };
  if (request.action === "list") return listFindings(pr);
  const edit = parseEdit(request);
  if ("error" in edit) return { ok: false, error: edit.error };
  return editFindings(pr, edit);
}

/** `koda approval`: only the app's memory says what the user approved (src/assistant/approvals.ts). */
async function approval(request: KodaRequest["request"]): Promise<KodaAnswer> {
  const plan = await planOf(request);
  if (!("id" in plan)) return plan;
  const { approvals } = await appAssistant();
  if (request.action === "take") {
    const a = approvals.take(plan.id, Date.now());
    if (!a) return { ok: false, error: "The user hasn't allowed this in the assistant's bar, so nothing was sent." };
    return { ok: true, approval: { id: a.id, words: a.words, at: new Date(a.at).toISOString() } };
  }
  const id = typeof request.id === "string" ? request.id.trim() : "";
  const a = approvals.check(plan.id, id, Date.now());
  if (!a) {
    return {
      ok: false,
      error: `Koda can't confirm approval "${id}" for this plan: the user didn't give it, or Koda has restarted since. Don't act on it as approval: ask the user.`,
    };
  }
  return {
    ok: true,
    approval: {
      id: a.id,
      words: a.words,
      at: new Date(a.at).toISOString(),
      ...(a.checkedAt ? { checkedAt: new Date(a.checkedAt).toISOString() } : {}),
    },
  };
}

/** `koda app`: list Koda's actions, or run one. */
async function appActions(request: KodaRequest["request"]): Promise<KodaAnswer> {
  const id = typeof request.id === "string" ? request.id : undefined;
  if (request.action === "list") return { ok: true, ...(await listActions(id)) };
  const args = Array.isArray(request.args) ? request.args.filter((a): a is string => typeof a === "string") : [];
  const plan = typeof request.plan === "string" ? request.plan : undefined;
  const from = request.assistant === true ? "assistant" : "cli";
  return { ok: true, did: await runAsked(id ?? "", args, { from, plan }) };
}

export async function answerCli(request: KodaRequest["request"]): Promise<KodaAnswer> {
  await whenReady();
  switch (request.cmd) {
    case "open": {
      const plan = await planOf(request);
      if (!("id" in plan)) return plan;
      if (typeof request.node === "string") await showSubtask(plan.id, request.node, request.assistant === true);
      else await openOutsideStory(plan.id);
      return { ok: true };
    }
    // `koda send` to a Claude that isn't running: start it with the message.
    case "send": {
      const plan = await planOf(request);
      if (!("id" in plan)) return plan;
      const message = typeof request.message === "string" ? request.message.trim() : "";
      if (!message) return { ok: false, error: "The message is empty." };
      const { session, node } = request;
      const to = typeof session === "string" ? { session } : typeof node === "string" ? { node } : null;
      if (!to) {
        return {
          ok: false,
          error: "The plan's Claude has no conversation yet: ask the user to open the plan in Koda.",
        };
      }
      return { ok: true, session: await startWithMessage(plan.id, to, message) };
    }
    // `koda send assistant`: a turn of the assistant's, now or after the one in progress.
    case "assistant": {
      const m = incomingOf(request);
      if ("error" in m) return { ok: false, error: m.error };
      return { ok: true, delivery: await (await appAssistant()).deliver(m) };
    }
    // `koda approval`: pick up what the user just allowed in the bar, or confirm one they gave.
    case "approval":
      return approval(request);
    case "pr-reply":
      return replyOnPr(request);
    case "pr-refresh": {
      const pr = prOf(request);
      if (!pr) return { ok: false, error: "Name the PR as owner/repo#123." };
      const { myPrs, prs } = getState().p;
      if (!myPrs[pr] && !prs[pr])
        return { ok: false, error: `Koda isn't showing ${pr}, so there's nothing to refresh.` };
      await refreshPr(pr);
      return { ok: true };
    }
    case "review":
      return reviewFindings(request);
    case "app":
      return appActions(request);
    default:
      return { ok: false, error: `Koda doesn't know "${String(request.cmd)}": update the app, or koda.` };
  }
}

/** Answer the CLI's requests while the app runs. Returns the unlisten promise. */
export const listenForCli = () =>
  onKodaRequest(({ id, request }) => {
    void answerCli(request)
      .catch((e: unknown): KodaAnswer => ({ ok: false, error: message(e) }))
      .then((answer) => kodaReply(id, answer));
  });
