/** `owner/repo#123` */
export type PrKey = string;

export interface Person {
  login: string;
  isBot: boolean;
}

export interface Review {
  author: Person;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";
  submittedAt: string | null;
  /** The commit the review was made on. Missing in snapshots saved before it existed. */
  commitSha?: string | null;
}

/** A comment in the PR's conversation (not on a line of code). */
export interface ConversationComment {
  author: Person;
  createdAt: string;
}

export interface ThreadComment {
  author: Person;
  createdAt: string;
  /** The commit the comment was made on. Missing in snapshots saved before it existed. */
  commitSha?: string | null;
}

/**
 * Whether the PR's head differs from an earlier commit in more than the base
 * branch: "baseOnly" when the author only merged or rebased onto it (or just
 * resolved conflicts), "changed" when they changed the code.
 */
export interface PushCheck {
  headSha: string;
  kind: "baseOnly" | "changed" | "unknown";
  checkedAt: string;
}

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  /** A push changed the lines it's on, as GitHub tells it. */
  isOutdated: boolean;
  path: string;
  line: number | null;
  /** The comment that opened the thread. */
  starter: Person | null;
  /** The thread's latest comments, oldest first. */
  comments: ThreadComment[];
}

export interface PrSnapshot {
  key: PrKey;
  id: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  author: Person;
  createdAt: string;
  updatedAt: string;
  headSha: string;
  baseRef: string;
  /** The PR's own branch. Missing in snapshots saved before it existed. */
  headRef?: string;
  /** MERGEABLE, CONFLICTING or UNKNOWN (GitHub is still working it out). */
  mergeable?: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  /** Users (by login) whose review is requested. Teams are not included. */
  requestedUsers: string[];
  /**
   * Teams I'm in (`org/slug`) whose review is requested: a request of me too.
   * GitHub drops a team's request once one of its members reviews.
   */
  myTeamRequests?: string[];
  /** When my review was last requested, of me or of a team I'm in, if it was. */
  myRequestAt: string | null;
  readyAt: string | null;
  /** My latest submitted review. */
  myLatestReview: Review | null;
  /** Latest approve/request-changes review per person. */
  opinions: Review[];
  /** Latest review of any kind per person, comments included. Missing in snapshots saved before it existed. */
  latestReviews?: Review[];
  /** Only fetched for PRs on a list. */
  threads: ReviewThread[] | null;
  /**
   * The PR conversation's latest comments, oldest first. Fetched with
   * threads; missing in snapshots saved before it existed.
   */
  conversation?: ConversationComment[];
  /**
   * I said something that isn't on a line of code: in a review's own text
   * (where Koda puts comments outside the diff) or in the conversation. An
   * answer to it is usually a plain conversation comment. Fetched with
   * threads; missing in snapshots saved before it existed.
   */
  saidOutsideDiff?: boolean;
  /**
   * Reviews with a text of their own, oldest first: like the conversation,
   * they can ask for something outside the diff. Fetched with threads;
   * missing in snapshots saved before it existed.
   */
  reviewTexts?: ConversationComment[];
  /**
   * The commit of my last approval, when my latest opinion (approve or
   * request changes, dismissed or not) was an approval. Fetched with threads.
   */
  myApprovedSha?: string | null;
  /** GitHub's review decision: APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED, or null when the repo requires none. */
  reviewDecision?: string | null;
  /**
   * When the head commit was made (its committer date, so a rebase or amend
   * counts). Tells whether the author pushed after a review. Missing in
   * snapshots saved before it existed.
   */
  headCommitAt?: string | null;
  /** The head commit's combined CI state, e.g. SUCCESS, FAILURE, PENDING. */
  ciState?: string | null;
}

export type List = "toReview" | "waiting" | "hidden";
/** Listed on the board, ignored by me, or not shown at all. */
export type Group = "listed" | "ignored" | "hidden";
/**
 * Whose move it is. unblock: mine, and the author is stuck until I review.
 * noRush: the author has work, or it's approved already. ready: the author
 * answered my review, so it's likely ready to approve. waiting: I reviewed and
 * the author hasn't answered yet.
 */
export type Column = "unblock" | "noRush" | "ready" | "waiting";

/** What another human reviewer's latest review says. */
export type CoworkerState = "commented" | "changes_requested" | "approved";

export interface Classified {
  list: List;
  group: Group;
  column: Column | null;
  /** Other human reviewers (not me, not the author) and where they stand. */
  coworkers: { login: string; state: CoworkerState }[];
  /** Why it's in its column, for the card, e.g. "Changes requested" or "Author replied". */
  reason: string | null;
  /** When it started waiting in its column, for oldest-first sorting. */
  waitingSince: string;
  manual: boolean;
  /** I moved it from Unblock someone to No rush, and nothing has changed since. */
  held?: boolean;
}

/** I moved a PR to No rush: when, and the commit it was on. */
export interface NoRushHold {
  at: string;
  sha: string;
}

export type Severity = "high" | "medium" | "low" | "nit";
export type FindingStatus = "new" | "still_open" | "fixed";
export type Verdict = "looks_good" | "needs_changes" | "needs_discussion";

export interface Finding {
  id: string;
  severity: Severity;
  title: string;
  file: string | null;
  line: number | null;
  explanation: string;
  suggestion: string | null;
  comment: string;
  status: FindingStatus;
  /** What the review's conversation changed with `koda review` (reviewEdits.ts). Missing when it changed nothing. */
  conversation?: FindingChanges;
}

/** The fields of a finding the review's conversation can change. */
export type EditableField = "severity" | "title" | "file" | "line" | "explanation" | "suggestion" | "comment";

/** How the review's conversation changed a finding, kept in the round's file. */
export interface FindingChanges {
  /** The conversation added it: the review didn't have it. */
  added?: boolean;
  /** The review's own values of the fields the conversation changed. */
  was?: Partial<Pick<Finding, EditableField>>;
  /** Dismissed, and why: hidden on the Review page until restored; a follow-up round is told not to raise it again. */
  dismissed?: { reason: string; at: string };
  /**
   * It wrote a new comment while my draft had my own words: the page keeps
   * mine and offers its comment (the finding's `comment`) until I take it or keep mine.
   */
  offered?: boolean;
  /** When it last changed. */
  at: string;
}

/**
 * What became of a comment I left: "changed" when the author's code change
 * addresses it, "answered" when they replied without one, "open" when neither,
 * "nothing_asked" when it asks for nothing (thanks, a summary), "unclear" when
 * the reviewer couldn't tell, or couldn't tell which comment a reply answers.
 */
export type CommentOutcome = "changed" | "answered" | "open" | "nothing_asked" | "unclear";

/** One of my comments on GitHub, posted by Koda or written there, as a round found it. */
export interface CommentCheck {
  /** The thread's id on GitHub, or `review:<id>:<n>` / `comment:<id>` for one outside the diff. */
  id: string;
  /** `file:line`, or null when it's on no line. */
  where: string | null;
  /** The start of what I wrote. */
  text: string;
  /** The commit I wrote it on, when GitHub says. */
  sha: string | null;
  outcome: CommentOutcome;
  /** What was changed or answered, or what to check. */
  note: string;
}

/**
 * A colleague's comment outside the diff (a review's own text, or in the
 * conversation), as a round found it. "automated" is text a tool posted with
 * a person's account, as CI often does.
 */
export interface ColleagueCheck extends Omit<CommentCheck, "outcome"> {
  author: string;
  outcome: CommentOutcome | "automated";
}

export interface ReviewResult {
  verdict: Verdict;
  risk: "low" | "medium" | "high";
  summary: string;
  whereToLook: { file: string; line: number | null; reason: string }[];
  findings: Finding[];
  questions: string[];
  /**
   * What became of each comment I left. Null when they couldn't all be read;
   * missing when I had left none, and in rounds saved before it existed.
   */
  comments?: CommentCheck[] | null;
  /** What became of colleagues' comments outside the diff, when `comments` is there. Missing in rounds saved before it existed. */
  colleagues?: ColleagueCheck[];
}

export interface RoundMeta {
  round: number;
  sha: string;
  sessionId: string;
  mode: ReviewMode;
  model: string;
  effort: string;
  costUsd: number;
  durationMs: number;
  turns: number;
  finishedAt: string;
  /** The time of the last thing said on the PR that this round read, by GitHub's clock. Missing in older rounds. */
  readUpTo?: string | null;
  rulesRead: string[];
  worktree: string;
}

export interface Round {
  meta: RoundMeta;
  result: ReviewResult;
}

export type ReviewMode = "quick" | "deep";

/** The setting that gives each kind of review full access. */
export const FULL_ACCESS_KEY = { quick: "quickFullAccess", deep: "deepFullAccess" } as const;

export interface ModelChoice {
  model: string;
  effort: string;
}

export interface Settings {
  pollMinutes: number;
  /** Stop a Claude idle for this many hours (it resumes when opened); 0 never does. */
  stopIdleHours: number;
  /** Where clones are found, two folders deep, and new ones made. Blank until chosen. */
  codeFolder: string;
  /** Where review worktrees went when that was a setting, if not Koda's data folder (else blank): ones left there still count. */
  formerWorktreeRoot: string;
  quick: ModelChoice;
  deep: ModelChoice;
  /** Quick reviews and follow-ups run like any other Claude, rather than reading only. */
  quickFullAccess: boolean;
  /** Deep reviews run like any other Claude, rather than reading only. */
  deepFullAccess: boolean;
  concurrency: number;
  /** When the author pushes code or answers my comments, or asks for my review again, run a quick follow-up. */
  autoFollowUp: boolean;
  extraInstructions: string;
  /** How to write review comments, learned from the comment feedback log. */
  commentInstructions: string;
  /** Added to the system prompt of every plan's Claude (the planner) at each launch. */
  plannerInstructions: string;
  /** Added to the system prompt of every task Claude at each launch. */
  taskInstructions: string;
  /** What the summary keeps when a planner's conversation is compacted, instead of Koda's text (src/lib/compaction.ts); null is Koda's. */
  plannerCompaction: string | null;
  /** The same for a task Claude's. */
  taskCompaction: string | null;
  /** Added to the system prompt of Koda's assistant (⌘K) at each launch. */
  assistantInstructions: string;
  /** The assistant's model (`opus`, a model's id…), chosen in its bar; "" leaves it to Claude Code. */
  assistantModel: string;
  panelWidth: number;
  /** The width of a plan's Claude drawer. */
  planDrawerWidth: number;
  /** The team's Jira board; the tab bar's Jira button opens its current sprint. */
  jiraBoardUrl: string;
  /** The My PRs tab (my own open PRs by repo and stack, and Address comments). On unless turned off. */
  myPrsTab: boolean;
  /** Plans: a tab per piece of work planned with Claude as a graph of subtasks. On unless turned off. */
  plansTab: boolean;
  /** The shortcuts I changed in Settings › Shortcuts; every other action has its default (src/lib/shortcutChoices.ts). */
  shortcuts: ShortcutChoices;
}

/** By action id, what isn't its default: the shortcut (null for none), and whether the floating terminal keeps it. */
export type ShortcutChoices = Record<string, { shortcut?: string | null; leaveToTerminals?: boolean }>;

export interface Draft {
  checked: boolean;
  text: string;
}

export interface PersistedState {
  version: 1;
  viewer: string | null;
  prs: Record<PrKey, PrSnapshot>;
  ignored: Record<PrKey, string>;
  /** PRs I moved from Unblock someone to No rush, until something changes. */
  noRush: Record<PrKey, NoRushHold>;
  manual: PrKey[];
  rounds: Record<PrKey, RoundMeta[]>;
  drafts: Record<PrKey, Record<string, Draft>>;
  /** Finding ids already posted, per PR. */
  posted: Record<PrKey, string[]>;
  /** Finding ids sent to Claude from my own PR's Review page, per PR. */
  sentToClaude: Record<PrKey, string[]>;
  /** My own open PRs (not drafts), kept apart from the ones I review. */
  myPrs: Record<PrKey, PrSnapshot>;
  /** What changed since the latest review round's commit, per PR. */
  sinceReview: Record<PrKey, import("./reapproval").ReapprovalCheck>;
  /** Per PR, by the earlier commit: did the author change code since it, or only bring in the base? */
  pushChecks: Record<PrKey, Record<string, PushCheck>>;
  /** Re-approval checks: what changed since my last approval, per PR. */
  reapproval: Record<PrKey, import("./reapproval").ReapprovalCheck>;
  /** Automatic follow-ups waiting for the author to go quiet: when Koda last saw them do something, per PR. */
  followUpDue?: Record<PrKey, string>;
  /** `round:findingId` already logged as skipped, per PR. */
  skippedLogged: Record<PrKey, string[]>;
  /** Stories, by their folder's id: what the tabs need without reading the folder. */
  stories: Record<string, StoryEntry>;
  /** A new install that hasn't left the setup screen yet: it comes back there after a restart, ready or not. */
  settingUp?: boolean;
  /** The plan for changing Koda (lib/starterPlan): its id once added, null when turned down; not there until answered. */
  starterPlan?: string | null;
  /** Web pages moved from the side panel into tabs: they come back after a restart. */
  browserTabs?: BrowserTabEntry[];
  settings: Settings;
  lastPollAt: string | null;
  /** Feedback entries up to this time have been used to improve the comment instructions. */
  feedbackReviewedAt: string | null;
}

export type JobStatus =
  | { kind: "queued"; mode: ReviewMode }
  | { kind: "running"; mode: ReviewMode; step: number; activity: string; startedAt: number }
  | { kind: "failed"; error: string };

/** A browser tab as it's kept: where it was, its page's title, and its place in the tab bar. */
export interface BrowserTabEntry {
  id: string;
  url: string;
  title?: string;
  order: number;
}

/** A story as the app keeps track of it. Its plan lives in its folder, `stories/<id>/`. */
export interface StoryEntry {
  createdAt: string;
  openedAt: string;
  /** Copied from its story.json, for the tab. */
  title?: string;
  ticket?: string;
  /** Has a tab open. */
  open: boolean;
  /** Its place in the tab bar (among plans and browser tabs), as dragged there: they come back in that order. */
  tabOrder?: number;
}
