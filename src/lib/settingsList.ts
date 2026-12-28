/**
 * Settings that can be changed by name (`koda app run change-setting`), each
 * with what it does and the values it takes; and Settings' pages.
 *
 * The instruction texts aren't here, nor what a compaction's summary keeps:
 * every Claude gets them, so only the user changes them. Nor is reviews' full access: a Claude
 * mustn't be able to give it. Nor are shortcuts, recorded on the
 * page, widths, set by dragging, or the assistant's model, chosen in its bar.
 */

import { checkSetup, poll } from "./polling";
import { showPlanTabs } from "./stories";
import { getState, setPersisted } from "./store";
import { jiraSprintUrl } from "./text";
import type { ModelChoice, Settings } from "./types";

/**
 * Settings' pages, in order, and the places on each that `open-settings` can
 * go to, from the top of the page down.
 */
export const SETTINGS_PAGES = [
  {
    id: "general",
    title: "General",
    intro: "How Koda checks GitHub, what it opens things in, and which tabs you see.",
    places: ["general", "tabs", "jira"],
  },
  {
    id: "shortcuts",
    title: "Shortcuts",
    intro:
      "Click a shortcut to press another, or ⌫ for none. “In a terminal” is who gets the keys while you're in one: Koda, or the program running there. In a plan's Claude drawer it's always Koda.",
    places: ["shortcuts"],
  },
  {
    id: "reviews",
    title: "Reviews",
    intro: "The model and effort for each kind of review, and when they run.",
    places: ["reviews"],
  },
  {
    id: "instructions",
    title: "Instructions",
    intro:
      "Your own words, added to what Koda gives each Claude. Koda's own instructions stay as they are; only its texts for compacting a conversation are yours to change.",
    places: ["instructions"],
  },
  {
    id: "storage",
    title: "Folders & storage",
    intro: "Where your clones are, and what Koda keeps on disk. It never removes a subtask's worktree by itself.",
    places: ["folders", "storage"],
  },
  {
    id: "about",
    title: "Setup & updates",
    intro: "What Koda needs on this Mac, and which version you have.",
    places: ["setup", "updates"],
  },
] as const;
export type SettingsPage = (typeof SETTINGS_PAGES)[number];
export type SettingsPageId = SettingsPage["id"];

/** What `open-settings` can go to: a page, or a part of one. */
export type SettingsSection = SettingsPage["places"][number];
export const SETTINGS_PLACES: readonly SettingsSection[] = SETTINGS_PAGES.flatMap((p) => [...p.places]);

/** The page a place is on. */
export const pageOf = (place: SettingsSection): SettingsPage =>
  SETTINGS_PAGES.find((p) => (p.places as readonly SettingsSection[]).includes(place))!;

/** The id of a place's element on its page. */
export const placeAnchor = (id: SettingsSection) => `settings-${id}`;

/** Whether every word typed in Settings' search is in one of these texts. */
export function matchesFilter(query: string, texts: (string | null | undefined)[]): boolean {
  const text = texts.join(" ").toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}

/** Save a setting, and do what has to follow at once. */
export function saveSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
  setPersisted((s) => ({ ...s, settings: { ...s.settings, [key]: value } }));
  if (key === "plansTab") showPlanTabs(!!value);
  // Fetch the PRs a tab turned on shows now, rather than at the next check.
  if ((key === "plansTab" || key === "myPrsTab") && value) void poll();
}

export interface SettingEntry {
  id: string;
  description: string;
  /** The values it takes; without them, `takes` says what the text is. */
  values?: () => readonly string[] | Promise<readonly string[]>;
  takes?: string;
  read: (s: Settings) => string;
  /** Save a value that's one of `values`, or any text without them. Throws what's wrong with it. */
  write: (value: string) => void;
}

const ON_OFF = ["on", "off"] as const;
export const POLL_MINUTES = [1, 2, 5, 10, 15, 30];
export const STOP_IDLE_HOURS = [1, 2, 4, 8, 24];
export const REVIEWS_AT_ONCE = [1, 2, 3, 4];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

type KeysOf<T> = { [K in keyof Settings]: Settings[K] extends T ? K : never }[keyof Settings];

const onOff = (id: string, key: KeysOf<boolean>, description: string): SettingEntry => ({
  id,
  description,
  values: () => ON_OFF,
  read: (s) => (s[key] ? "on" : "off"),
  write: (v) => saveSetting(key, v === "on"),
});

const number = (id: string, key: KeysOf<number>, values: number[], description: string): SettingEntry => ({
  id,
  description,
  values: () => values.map(String),
  read: (s) => String(s[key]),
  write: (v) => saveSetting(key, Number(v)),
});

const model = (id: string, key: "quick" | "deep", kind: string): SettingEntry[] => {
  const change = (part: Partial<ModelChoice>) => saveSetting(key, { ...getState().p.settings[key], ...part });
  return [
    {
      id: `${id}-model`,
      description: `The model for ${kind}`,
      takes: "sonnet, opus, haiku, or another model's name or id",
      read: (s) => s[key].model,
      write: (v) => change({ model: v }),
    },
    {
      id: `${id}-effort`,
      description: `The effort for ${kind}`,
      values: () => EFFORTS,
      read: (s) => s[key].effort,
      write: (v) => change({ effort: v }),
    },
  ];
};

/** A folder; `~/…` is kept as given. */
function folder(value: string): string {
  if (!/^(\/|~(\/|$))/.test(value)) throw new Error(`"${value}" isn't a folder's full path: start it with / or ~/.`);
  return value;
}

export const SETTINGS: readonly SettingEntry[] = [
  number("check-github-every", "pollMinutes", POLL_MINUTES, "Minutes between checks of GitHub"),
  {
    id: "stop-idle-claudes-after",
    description: "Hours a Claude can be idle before Koda stops it to free its memory; opening it resumes it",
    values: () => [...STOP_IDLE_HOURS.map(String), "never"],
    read: (s) => (s.stopIdleHours ? String(s.stopIdleHours) : "never"),
    write: (v) => saveSetting("stopIdleHours", v === "never" ? 0 : Number(v)),
  },
  ...model("quick-review", "quick", "quick reviews and automatic follow-ups"),
  ...model("deep-review", "deep", "deep reviews"),
  number("reviews-at-once", "concurrency", REVIEWS_AT_ONCE, "How many reviews run at the same time"),
  onOff(
    "follow-up-automatically",
    "autoFollowUp",
    "Quick-review what's new when the author pushes code, answers your comments or asks for your review again, and say on the card whether your comments were fixed",
  ),
  {
    id: "code-folder",
    description:
      "Where your clones are: repositories are found here up to two folders deep, and new ones cloned here. Made if it doesn't exist",
    takes: "a folder",
    read: (s) => s.codeFolder,
    write: (v) => {
      saveSetting("codeFolder", folder(v));
      void checkSetup();
    },
  },
  {
    id: "jira-board",
    description: "Your team's Jira board, which the Jira button opens",
    takes: "the board's https:// address",
    read: (s) => s.jiraBoardUrl,
    write: (v) => {
      if (!jiraSprintUrl(v)) throw new Error("The Jira board needs to be an https:// address.");
      saveSetting("jiraBoardUrl", v);
    },
  },
  onOff("my-prs-tab", "myPrsTab", "The My PRs tab: your open PRs, by repo and stack"),
  onOff("plans-tab", "plansTab", "Plans, each in a tab of its own"),
];

/** Change a setting by its id. Throws what's wrong; returns what it says now. */
export async function changeSetting(id: string, value: string): Promise<string> {
  const entry = SETTINGS.find((s) => s.id === id);
  if (!entry) throw new Error(`Koda has no setting "${id}". It has: ${SETTINGS.map((s) => s.id).join(", ")}.`);
  const values = await entry.values?.();
  if (values && !values.includes(value)) throw new Error(`${id} takes one of: ${values.join(", ")}. Not "${value}".`);
  if (!value.trim()) throw new Error(`Give ${id} a value: ${entry.takes ?? "it can't be empty"}.`);
  entry.write(value.trim());
  return entry.read(getState().p.settings);
}
