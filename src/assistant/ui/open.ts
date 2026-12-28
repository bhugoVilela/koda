/**
 * Whether the bar is open, for the app's shortcuts (⌘K and ⌘⇧K come from the
 * app menu, so they work over terminals and side panel pages too) and the
 * title bar's button. A tiny store of its own, so the rest of Koda needs only
 * these functions.
 */
import { useSyncExternalStore } from "react";

let open = false;
/** Something came while the bar was closed: a reply, or a plan's message. The title bar's mascot shows a dot. */
let unread = false;
/** Bumped by ⌘⇧K: the bar starts fresh when it changes. */
let freshRequests = 0;
/** The last of them the bar took. */
let freshTaken = 0;
const listeners = new Set<() => void>();

const emit = () => listeners.forEach((f) => f());

export function setAssistantOpen(value: boolean) {
  if (open === value) return;
  open = value;
  if (open) unread = false;
  emit();
}

export const isAssistantOpen = () => open;

/** Something new in the conversation: a dot on the mascot, when the bar is closed. */
export function markUnread() {
  if (open || unread) return;
  unread = true;
  emit();
}

export const toggleAssistant = () => setAssistantOpen(!open);

/** ⌘⇧K: start a new conversation, opening the bar on it when it's closed. */
export function requestStartFresh() {
  freshRequests++;
  open = true;
  unread = false;
  emit();
}

/** Whether ⌘⇧K was pressed since the last call: each request is taken once, also one from before the bar was there. */
export function takeFreshRequest() {
  const asked = freshRequests !== freshTaken;
  freshTaken = freshRequests;
  return asked;
}

const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};

export const useAssistantOpen = () => useSyncExternalStore(subscribe, () => open);
export const useAssistantUnread = () => useSyncExternalStore(subscribe, () => unread);
export const useFreshRequests = () => useSyncExternalStore(subscribe, () => freshRequests);
