import { useCallback, useEffect, useRef, useState } from "react";
import { checkSetup } from "../lib/app";
import {
  kodaBuildInfo,
  kodaInstall,
  kodaInstallStatus,
  kodaUninstall,
  kodaUpdateBuild,
  kodaUpdateCancel,
  kodaUpdateInstall,
  kodaUpdateState,
  onKodaUpdate,
  type KodaBuildInfo,
  type KodaInstallStatus,
  type KodaUpdateJob,
  type UpdateSource,
} from "../lib/native";
import { openFile } from "../lib/app";
import { jiraSprintUrl, shortSha, timeAgo } from "../lib/text";
import { CLAUDE_CODE, olderThan, refreshClaudeCode, versionIn } from "../lib/claudeCode";
import { checkForUpdates, whatRestartStops, type LocalCheck, type NewCommit, type UpdateCheck } from "../lib/updates";
import {
  pendingFeedback,
  proposeCommentInstructions,
  readFeedback,
  type FeedbackEntry,
  type Proposal,
} from "../lib/feedback";
import { DEFAULT_SETTINGS, getState, setPersisted, setRuntime, toast, useStore } from "../lib/store";
import { Modal } from "./common";
import { openTab } from "../lib/views";
import type { GivenRole } from "../lib/givenContext";
import { assistantInstructionsChanged } from "../assistant/pipe";
import { COMPACTION_LIMIT, type CompactionKey, compactionText, editedCompaction, overLimit } from "../lib/compaction";
import { Shortcuts } from "./Shortcuts";
import { Storage } from "./Storage";
import { Block, foundProps, OnItsPage, Row, SettingsFilter, useFound, useSearching } from "./SettingRow";
import { SetupStatus, useSetupHealth } from "./SetupStatus";
import { StarterRow } from "./StarterPlan";
import {
  EFFORTS,
  POLL_MINUTES,
  REVIEWS_AT_ONCE,
  saveSetting,
  pageOf,
  placeAnchor,
  SETTINGS_PAGES,
  STOP_IDLE_HOURS,
  type SettingsPage,
  type SettingsPageId,
  type SettingsSection,
} from "../lib/settingsList";
import { FULL_ACCESS_KEY, type ModelChoice, type Settings as S } from "../lib/types";

const MODELS = [
  { id: "sonnet", name: "Sonnet" },
  { id: "opus", name: "Opus" },
  { id: "haiku", name: "Haiku" },
];

const PAGE_ICONS: Record<SettingsPageId, React.ReactNode> = {
  general: (
    <>
      <path d="M2 4.5h6M12 4.5h2M2 11.5h2M8 11.5h6" />
      <circle cx="10" cy="4.5" r="1.8" />
      <circle cx="6" cy="11.5" r="1.8" />
    </>
  ),
  shortcuts: (
    <>
      <rect x="1.5" y="4" width="13" height="8.5" rx="1.5" />
      <path d="M4 7h.01M6.7 7h.01M9.3 7h.01M12 7h.01M5 10h6" />
    </>
  ),
  reviews: (
    <>
      <path d="M2 3h12v8H7l-3 2.5V11H2z" />
      <path d="m5.8 7 1.6 1.6L10.5 5.5" />
    </>
  ),
  instructions: (
    <>
      <path d="M3 2h7l3 3v9H3z" />
      <path d="M5.5 7h5M5.5 9.5h5M5.5 12h3" />
    </>
  ),
  storage: <path d="M1.5 4h4.2l1.5 1.7h7.3V13h-13z" />,
  about: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.3V11M8 5h.01" />
    </>
  ),
};

/** The page and the instructions looked at last, to come back to: leaving Settings' tab unmounts it. */
const last: { page: SettingsPageId; instructions: InstructionsKey } = {
  page: "general",
  instructions: "plannerInstructions",
};

/**
 * Settings, a page at a time, and a search that shows what matches from every
 * page. The pages are all mounted, with the others hidden, so text being typed
 * is still saved. They save as you change them, like macOS System Settings: no
 * Save or Cancel, so nothing is lost by switching tabs. Typing saves after a
 * pause or when you leave the field.
 */
export function Settings({ section }: { section?: SettingsSection }) {
  const settings = useStore((s) => s.p.settings);
  const [savedAt, setSavedAt] = useState(0);
  const save = <K extends keyof S>(key: K, value: S[K]) => {
    saveSetting(key, value);
    setSavedAt(Date.now());
  };

  const [query, setQuery] = useState("");
  const searching = !!query.trim();
  const [page, setPage] = useState<SettingsPageId>(() => (section ? pageOf(section).id : last.page));
  const wrap = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const scrollTo = useScrollToPlace(wrap, body);
  const go = (to: SettingsSection) => {
    last.page = pageOf(to).id;
    setPage(last.page);
    setQuery("");
    scrollTo(to);
  };
  const search = (words: string) => {
    setQuery(words);
    wrap.current?.closest(".main")?.scrollTo({ top: 0 });
  };
  const setup = useSetupHealth();
  // Asked for a place: go to it once, so coming back to the tab doesn't again.
  useEffect(() => {
    if (!section) return;
    go(section);
    setRuntime((r) => ({ ...r, tabs: r.tabs.map((t) => (t.kind === "settings" ? { kind: "settings" } : t)) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- go is new each render
  }, [section]);

  const reset = () => {
    const before = getState().p.settings;
    setPersisted((s) => ({
      ...s,
      settings: {
        ...DEFAULT_SETTINGS,
        // Your own words and choices stay.
        extraInstructions: s.settings.extraInstructions,
        commentInstructions: s.settings.commentInstructions,
        plannerInstructions: s.settings.plannerInstructions,
        taskInstructions: s.settings.taskInstructions,
        plannerCompaction: s.settings.plannerCompaction,
        taskCompaction: s.settings.taskCompaction,
        assistantInstructions: s.settings.assistantInstructions,
        assistantModel: s.settings.assistantModel,
        jiraBoardUrl: s.settings.jiraBoardUrl,
        panelWidth: s.settings.panelWidth,
        planDrawerWidth: s.settings.planDrawerWidth,
        shortcuts: s.settings.shortcuts,
      },
    }));
    setSavedAt(Date.now());
    toast("Settings reset to defaults", "info", {
      label: "Undo",
      run: () => setPersisted((s) => ({ ...s, settings: before })),
    });
  };

  const pageProps = (id: SettingsPageId) => ({ id, query, shown: id === page, go });
  return (
    <div className="settings-wrap" ref={wrap}>
      <div className={`settings ${searching ? "searching" : ""}`}>
        <div className="settings-side">
          <nav aria-label="Settings pages">
            <input
              type="search"
              className="settings-search"
              placeholder="Search settings"
              aria-label="Search settings"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              value={query}
              onChange={(e) => search(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Escape" || !query) return;
                e.preventDefault();
                search("");
              }}
            />
            {SETTINGS_PAGES.map(({ id, title, places }) => {
              const current = !searching && id === page;
              return (
                <button
                  key={id}
                  className={current ? "current" : ""}
                  aria-current={current ? "page" : undefined}
                  onClick={() => go(places[0])}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    {PAGE_ICONS[id]}
                  </svg>
                  {title}
                  {id === "about" && setup.checked && (
                    <span
                      className={`status-dot ${setup.level}`}
                      role="img"
                      aria-label={setup.problems ? "Needs attention" : "Ready"}
                      title={setup.problems ? "Needs attention" : "Ready"}
                    />
                  )}
                </button>
              );
            })}
            <Saved at={savedAt} />
          </nav>
        </div>
        <div className="settings-pane" ref={body}>
          {searching && <h1>Results for “{query.trim()}”</h1>}
          <Page {...pageProps("general")}>
            <Block place="general">
              <Row title="Check GitHub every">
                <select value={settings.pollMinutes} onChange={(e) => save("pollMinutes", Number(e.target.value))}>
                  {POLL_MINUTES.map((n) => (
                    <option key={n} value={n}>
                      {n} minute{n === 1 ? "" : "s"}
                    </option>
                  ))}
                </select>
              </Row>
              <Row
                title="Stop idle Claudes after"
                help="Frees their memory. Opening one, or a message to it, resumes its conversation."
                more="Never one that's working, waiting for you, running a command or in front of you. A done subtask's Claude stops a few minutes after its last turn, whatever you choose here."
              >
                <select value={settings.stopIdleHours} onChange={(e) => save("stopIdleHours", Number(e.target.value))}>
                  {STOP_IDLE_HOURS.map((n) => (
                    <option key={n} value={n}>
                      {n} hour{n === 1 ? "" : "s"}
                    </option>
                  ))}
                  <option value={0}>Never</option>
                </select>
              </Row>
            </Block>
            <Block title="Tabs" place="tabs">
              <Row
                title="My PRs"
                help="A tab for your open PRs, by repo and stack, where Claude Code can address the comments waiting on you."
              >
                <input
                  type="checkbox"
                  className="switch"
                  checked={settings.myPrsTab}
                  onChange={(e) => save("myPrsTab", e.target.checked)}
                />
              </Row>
              <Row
                title="Plans"
                help="A tab per piece of work, planned with Claude as a graph of subtasks it keeps up to date. The + after the tabs starts one."
              >
                <input
                  type="checkbox"
                  className="switch"
                  checked={settings.plansTab}
                  onChange={(e) => save("plansTab", e.target.checked)}
                />
              </Row>
              {settings.plansTab && <KodaCli />}
            </Block>
            <Block title="Jira" place="jira">
              <Row
                title="Jira board"
                help="Copy your team's board address from Jira. The Jira button, left of Board, opens its current sprint."
                path
              >
                <TextSetting
                  label="Jira board"
                  value={settings.jiraBoardUrl}
                  placeholder="https://your-team.atlassian.net/jira/software/c/projects/KEY/boards/12"
                  onSave={(v) => save("jiraBoardUrl", v.trim())}
                />
                {settings.jiraBoardUrl.trim() && !jiraSprintUrl(settings.jiraBoardUrl) && (
                  <div className="error small">This needs to be an https:// address.</div>
                )}
              </Row>
            </Block>
            <ResetToDefaults onReset={reset} />
          </Page>
          <Page {...pageProps("shortcuts")}>
            <Shortcuts onSave={(v) => save("shortcuts", v)} />
          </Page>
          <Page {...pageProps("reviews")}>
            <Block place="reviews">
              <Row title="Quick review" help="Used by the Review button and automatic follow-ups.">
                <ModelPicker value={settings.quick} onChange={(v) => save("quick", v)} />
              </Row>
              <Row title="Deep review">
                <ModelPicker value={settings.deep} onChange={(v) => save("deep", v)} />
              </Row>
              <Row title="Reviews at once" help="More at once finish sooner, and use your Claude plan faster.">
                <select value={settings.concurrency} onChange={(e) => save("concurrency", Number(e.target.value))}>
                  {REVIEWS_AT_ONCE.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </Row>
              <Row
                title="Follow up automatically"
                help="When the author pushes code, answers your comments or asks for your review again, run a quick review of what's new once they've been quiet for five minutes. The card says what became of your comments, and suggests Approve when each one led to a code change and no colleague's comment is waiting on the author. You always click it yourself."
              >
                <input
                  type="checkbox"
                  className="switch"
                  checked={settings.autoFollowUp}
                  onChange={(e) => save("autoFollowUp", e.target.checked)}
                />
              </Row>
            </Block>
          </Page>
          <Page {...pageProps("instructions")}>
            <Block place="instructions" className="instructions">
              <Instructions settings={settings} save={save} onSaved={() => setSavedAt(Date.now())} />
            </Block>
          </Page>
          <Page {...pageProps("storage")}>
            <Block title="Folders" place="folders">
              <Row
                title="Code folder"
                help={
                  <>
                    Where your clones are. Koda finds a repository here up to two folders deep (
                    <code>~/code/company/repo</code> counts), by its GitHub address, and clones new ones here. The
                    folder is created if it doesn’t exist. Claudes never work in these clones directly: each makes its
                    own worktree in its own folder, inside Koda’s data.
                  </>
                }
                path
              >
                <TextSetting
                  label="Code folder"
                  value={settings.codeFolder}
                  onSave={(v) => save("codeFolder", v.trim())}
                  onDone={() => void checkSetup()}
                />
              </Row>
            </Block>
            <Storage />
          </Page>
          <Page {...pageProps("about")}>
            <Block title="Setup" place="setup">
              <OnItsPage
                title="Setup checks"
                words="gh git GitHub Claude Code ready your code folder clones trust sign in"
                place="setup"
              >
                <SetupStatus />
              </OnItsPage>
              <StarterRow />
            </Block>
            <Block title="Updates" place="updates">
              <OnItsPage
                title="Version and updates"
                words="build commit master check for updates restart"
                place="updates"
              >
                <Updates />
              </OnItsPage>
              <ClaudeCodeVersion />
            </Block>
          </Page>
          <p className="settings-nothing dim">Nothing matches.</p>
        </div>
      </div>
    </div>
  );
}

/** A page: its name, what it's about and its blocks. In the search's results, its name goes to it. */
function Page({
  id,
  query,
  shown,
  go,
  children,
}: {
  id: SettingsPageId;
  query: string;
  shown: boolean;
  go: (place: SettingsSection) => void;
  children: React.ReactNode;
}) {
  const page: SettingsPage = SETTINGS_PAGES.find((p) => p.id === id)!;
  const searching = !!query.trim();
  return (
    <section className="settings-page" aria-label={page.title} hidden={!searching && !shown}>
      {searching ? (
        <h2>
          <button className="link" onClick={() => go(page.places[0])}>
            {page.title}
          </button>
        </h2>
      ) : (
        <header>
          <h1>{page.title}</h1>
          <p>{page.intro}</p>
        </header>
      )}
      <div className="settings-blocks">
        <SettingsFilter value={{ query, section: page.title, go }}>{children}</SettingsFilter>
      </div>
    </section>
  );
}

function ResetToDefaults({ onReset }: { onReset: () => void }) {
  const found = useFound()("Reset to defaults");
  return (
    <div {...foundProps(found, "settings-foot")}>
      <button onClick={onReset}>Reset to defaults</button>
      <span className="small dim">Keeps your instructions, shortcuts, apps and Jira board.</span>
    </div>
  );
}

type InstructionsKey =
  "plannerInstructions" | "taskInstructions" | "assistantInstructions" | "extraInstructions" | "commentInstructions";

/** The user's own instructions: whose, what they're added to, and an example. */
const INSTRUCTIONS: {
  key: InstructionsKey;
  name: string;
  title: string;
  help: string;
  role?: GivenRole;
  placeholder: string;
  /** The text below it: what the summary of its conversation keeps. */
  compaction?: CompactionKey;
}[] = [
  {
    key: "plannerInstructions",
    name: "Planner",
    title: "Planner instructions",
    help: "Added to what Koda gives a plan's Claude, at every start or resume. Koda's own instructions stay as they are.",
    role: "planner",
    placeholder: "For example: grill me one question at a time before writing a subtask's plan.",
    compaction: "plannerCompaction",
  },
  {
    key: "taskInstructions",
    name: "Task Claudes",
    title: "Task Claude instructions",
    help: "Added to what Koda gives a subtask's task Claude, at every start or resume. Koda's own instructions stay as they are.",
    role: "task",
    placeholder: "For example: write the tests first, and run them after every change.",
    compaction: "taskCompaction",
  },
  {
    key: "assistantInstructions",
    name: "Assistant",
    title: "Assistant instructions",
    help: "Added to what Koda gives its assistant, from its next message. Koda's own instructions stay as they are.",
    role: "assistant",
    placeholder: "For example: answer in one short paragraph, and link every PR you mention.",
  },
  {
    key: "extraInstructions",
    name: "Reviewer",
    title: "Reviewer instructions",
    help: "What to look for. Added to every review.",
    role: "reviewer",
    placeholder: "For example: we use Zod at API boundaries; flag any untyped request body.",
  },
  {
    key: "commentInstructions",
    name: "Comments",
    title: "Comment instructions",
    help: "How to write the comments Claude drafts: tone, length, format.",
    placeholder: "For example: short, friendly, one point per comment, suggest code where it helps.",
  },
];

const lineCount = (text: string) => {
  const n = text.trim() ? text.trim().split("\n").length : 0;
  return n ? plural(n, "line") : "None yet";
};

const REVIEW_KINDS = [
  { mode: "quick", title: "Full access for quick reviews", help: "Automatic follow-ups too." },
  { mode: "deep", title: "Full access for deep reviews", help: "" },
] as const;
const ACCESS_HELP = "Off, it can only read. On, it works like any other Claude: it can run tests and change files.";

/** What the search finds them by. */
const ACCESS_WORDS = [ACCESS_HELP, ...REVIEW_KINDS.map((k) => k.title), "permissions"].join(" ");

/** Whether each kind of review only reads or runs like any other Claude, with a warning once one does. */
function ReviewAccess({ settings, onSaved }: { settings: S; onSaved: () => void }) {
  return (
    <div className="review-access">
      {REVIEW_KINDS.map(({ mode, title, help }) => (
        <label key={mode} className="setting">
          <span className="setting-text">
            <span className="setting-title">{title}</span>
            <span className="setting-help">{`${ACCESS_HELP} ${help}`.trim()}</span>
          </span>
          <input
            type="checkbox"
            className="switch"
            checked={settings[FULL_ACCESS_KEY[mode]]}
            onChange={(e) => {
              saveSetting(FULL_ACCESS_KEY[mode], e.target.checked);
              onSaved();
            }}
          />
        </label>
      ))}
      {REVIEW_KINDS.some(({ mode }) => settings[FULL_ACCESS_KEY[mode]]) && (
        <p className="review-access-warning" role="status">
          With full access, a review runs commands on this Mac without asking you, which can include the PR&rsquo;s own
          code. A malicious PR could read your files and tokens, or change anything you can. Use it only if you trust
          the people whose PRs you review.
        </p>
      )}
    </div>
  );
}

const COMPACTION_TITLE = "When its conversation is compacted";
const COMPACTION_HELP =
  "What Claude Code's summary should keep. This is Koda's own text, yours to change, and it's used from the next compaction, in Claudes already running too. Leave it empty for Claude Code's own summary.";

/** Koda's text on what the summary of a role's conversation keeps, to edit or bring back. */
function CompactionText({
  name,
  setting,
  settings,
  onSaved,
}: {
  name: string;
  setting: CompactionKey;
  settings: S;
  onSaved: () => void;
}) {
  const text = compactionText(setting, settings);
  const over = overLimit(text);
  const set = (value: string | null) => {
    saveSetting(setting, value);
    onSaved();
  };
  return (
    <div className="compaction-text">
      <div className="compaction-head">
        <span className="setting-title">{COMPACTION_TITLE}</span>
        {settings[setting] !== null && (
          <button aria-label={`Reset to default: ${name}, ${COMPACTION_TITLE}`} onClick={() => set(null)}>
            Reset to default
          </button>
        )}
      </div>
      <div className="setting-help">{COMPACTION_HELP}</div>
      <TextSetting
        multiline
        rows={5}
        label={`${name}: ${COMPACTION_TITLE}`}
        value={text}
        placeholder="Empty: Claude Code's own summary."
        onSave={(v) => set(editedCompaction(setting, v))}
      />
      {over > 0 && (
        <p className="compaction-over" role="status">
          {plural(over, "character")} too long: Claude Code reads the first {COMPACTION_LIMIT.toLocaleString("en-US")}{" "}
          and leaves out the rest.
        </p>
      )}
    </div>
  );
}

/** One large editor, for the instructions picked beside it. The search shows each that matches, all still mounted. */
function Instructions({
  settings,
  save,
  onSaved,
}: {
  settings: S;
  save: (key: InstructionsKey, value: string) => void;
  onSaved: () => void;
}) {
  const [picked, setPicked] = useState(last.instructions);
  const searching = useSearching();
  const found = useFound();
  return (
    <>
      <div className="instructions-list" role="group" aria-label="Whose instructions" hidden={searching}>
        {INSTRUCTIONS.map(({ key, name }) => (
          <button
            key={key}
            className={key === picked ? "current" : ""}
            aria-pressed={key === picked}
            onClick={() => {
              last.instructions = key;
              setPicked(key);
            }}
          >
            {name}
            <small>{lineCount(settings[key])}</small>
          </button>
        ))}
      </div>
      {INSTRUCTIONS.map(({ key, name, title, help, role, placeholder, compaction }) => (
        <div
          key={key}
          {...foundProps(
            searching
              ? found(
                  title,
                  help,
                  key === "extraInstructions" ? ACCESS_WORDS : undefined,
                  compaction && `${COMPACTION_TITLE} ${COMPACTION_HELP} Reset to default`,
                )
              : key === picked,
            "setting wide instructions-edit",
          )}
        >
          <div className="setting-text">
            <div className="setting-title">{title}</div>
            <div className="setting-help">
              {help} {role && <SeeGiven role={role} />}
            </div>
          </div>
          <div className="setting-control">
            <TextSetting
              multiline
              rows={5}
              label={title}
              value={settings[key]}
              placeholder={placeholder}
              onSave={(v) => {
                save(key, v);
                if (key === "assistantInstructions") void assistantInstructionsChanged();
              }}
            />
            {compaction && <CompactionText name={name} setting={compaction} settings={settings} onSaved={onSaved} />}
            {key === "extraInstructions" && <ReviewAccess settings={settings} onSaved={onSaved} />}
            {key === "commentInstructions" && <CommentFeedback current={settings[key]} onAccept={onSaved} />}
          </div>
        </div>
      ))}
    </>
  );
}

/**
 * Scrolls to a place on its page: the page's top for its first, and for the
 * others where they start. It's kept there until you scroll yourself, while
 * what's above it is still filling in.
 */
function useScrollToPlace(inside: React.RefObject<HTMLElement | null>, body: React.RefObject<HTMLElement | null>) {
  const kept = useRef<SettingsSection | null>(null);
  // Set to scroll there once the page it's on is the one shown.
  const [going, setGoing] = useState<{ to: SettingsSection } | null>(null);
  const bring = useCallback(
    (place: SettingsSection) => {
      if (pageOf(place).places[0] === place) inside.current?.closest(".main")?.scrollTo({ top: 0 });
      else document.getElementById(placeAnchor(place))?.scrollIntoView({ block: "start" });
    },
    [inside],
  );
  useEffect(() => {
    if (going) bring(going.to);
  }, [going, bring]);
  useEffect(() => {
    const scroller = inside.current?.closest(".main");
    if (!scroller || !body.current) return;
    const byHand = () => {
      kept.current = null;
    };
    const inputs = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    inputs.forEach((e) => scroller.addEventListener(e, byHand, { passive: true }));
    const size = new ResizeObserver(() => {
      if (kept.current) bring(kept.current);
    });
    size.observe(body.current);
    return () => {
      inputs.forEach((e) => scroller.removeEventListener(e, byHand));
      size.disconnect();
    };
  }, [inside, body, bring]);
  return (place: SettingsSection) => {
    kept.current = place;
    setGoing({ to: place });
  };
}

/** "Saved", for a moment after each change. */
function Saved({ at }: { at: number }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!at) return;
    setShown(true);
    const t = setTimeout(() => setShown(false), 1500);
    return () => clearTimeout(t);
  }, [at]);
  return <span className={`saved-note ${shown ? "shown" : ""}`}>✓ Saved</span>;
}

/** Opens the read-only tab with everything Koda gives one of its Claudes. */
function SeeGiven({ role }: { role: GivenRole }) {
  return (
    <button className="link small" onClick={() => openTab({ kind: "given", role })}>
      See what Koda gives it
    </button>
  );
}

/**
 * A text setting that saves after a pause in typing and when you leave it.
 * While you're typing, a change from elsewhere doesn't overwrite your text.
 */
function TextSetting({
  value,
  onSave,
  onDone,
  multiline,
  rows,
  label,
  placeholder,
}: {
  value: string;
  onSave: (v: string) => void;
  onDone?: () => void;
  multiline?: boolean;
  rows?: number;
  label: string;
  placeholder?: string;
}) {
  const [text, setText] = useState(value);
  const focused = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!focused.current) setText(value);
  }, [value]);
  const change = (v: string) => {
    setText(v);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => onSave(v), 600);
  };
  const props = {
    value: text,
    "aria-label": label,
    placeholder,
    onFocus: () => (focused.current = true),
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => change(e.target.value),
    onBlur: () => {
      focused.current = false;
      clearTimeout(timer.current);
      if (text !== value) onSave(text);
      onDone?.();
    },
  };
  return multiline ? <textarea rows={rows} {...props} /> : <input {...props} />;
}

/** Model and effort for a kind of review. "Other…" takes any model name or id. */
function ModelPicker({ value, onChange }: { value: ModelChoice; onChange: (v: ModelChoice) => void }) {
  const known = MODELS.some((m) => m.id === value.model);
  const [other, setOther] = useState(!known);
  return (
    <div className="model-picker">
      <select
        value={other ? "other" : value.model}
        onChange={(e) => {
          if (e.target.value === "other") return setOther(true);
          setOther(false);
          onChange({ ...value, model: e.target.value });
        }}
      >
        {MODELS.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
        <option value="other">Other…</option>
      </select>
      {other && (
        <TextSetting
          label="Model name or id"
          value={known ? "" : value.model}
          placeholder="Model name or id"
          onSave={(m) => m.trim() && onChange({ ...value, model: m.trim() })}
        />
      )}
      <Effort value={value.effort} onChange={(effort) => onChange({ ...value, effort })} />
    </div>
  );
}

/** Claude Code's version, beside Koda's: read again when Settings opens, as it updates on its own. */
function ClaudeCodeVersion() {
  const claude = useStore((s) => s.r.claudeCode);
  useEffect(() => {
    const before = getState().r.claudeCode;
    void refreshClaudeCode().then((now) => {
      // The setup checks would still say what they found before.
      if (before && JSON.stringify(before) !== JSON.stringify(now)) void checkSetup();
    });
  }, []);
  return (
    <Row
      title="Claude Code"
      help={`Koda needs ${CLAUDE_CODE.min} or newer, and was last tested with ${CLAUDE_CODE.tested}.`}
    >
      {!claude ? (
        <span className="dim">Checking…</span>
      ) : claude.state === "found" ? (
        <span className={olderThan(claude.line, CLAUDE_CODE.min) ? "error" : ""}>
          {versionIn(claude.line) ?? claude.line}
        </span>
      ) : (
        <span className="error" title={claude.error}>
          {claude.state === "missing" ? "Not found" : "Doesn’t run"}
        </span>
      )}
    </Row>
  );
}

/** The `koda` command and its Claude skill, so Claudes outside Koda can make and update plans too. */
function KodaCli() {
  const [s, setS] = useState<KodaInstallStatus | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    kodaInstallStatus()
      .then(setS)
      .catch(() => setS(null));
  }, []);
  const act = async (fn: () => Promise<KodaInstallStatus>, done: string) => {
    setBusy(true);
    try {
      setS(await fn());
      toast(done);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setBusy(false);
    }
  };
  const tilde = (p: string) => p.replace(/^\/Users\/[^/]+/, "~");
  const installed = !!s?.linked && !!s.skillVersion;
  const binDir = s ? tilde(s.link.replace(/\/[^/]+$/, "")) : "";
  return (
    <Row
      title="Plans from any Claude"
      help={
        <>
          {installed && s ? (
            <>
              <code>{s.name}</code> is in {binDir}, and the skill in {tilde(s.skill.replace(/\/SKILL\.md$/, ""))}. Ask
              any Claude, here or in VS Code, to &ldquo;make a Koda plan for this&rdquo;.
            </>
          ) : (
            <>
              The <code>{s?.name ?? "koda"}</code> command, and a skill that teaches Claude to use it: any Claude, in
              Koda or in VS Code and your terminal, can then create and update plans.
            </>
          )}
          {s?.blocked && <div className="error">{s.blocked}</div>}
          {s && !s.linked && s.otherKoda && (
            <div className="error">
              You&rsquo;re running Koda from {tilde(s.running)}, but <code>{s.name}</code> runs the one in{" "}
              {tilde(s.otherKoda)}. Quit this one and open that one, or update below: an update installs Koda in
              /Applications.
            </div>
          )}
          {s && !s.linked && s.linkOther && !s.otherKoda && (
            <div className="error">
              {tilde(s.link)} is already there ({tilde(s.linkOther)}). Move it away to install.
            </div>
          )}
          {installed && s && !s.onPath && (
            <div className="error">
              {binDir} isn&rsquo;t on your PATH, so Claude won&rsquo;t find <code>{s.name}</code>. Add{" "}
              <code>export PATH=&quot;$HOME/.local/bin:$PATH&quot;</code> to your shell profile.
            </div>
          )}
        </>
      }
    >
      {installed ? (
        <button disabled={busy} onClick={() => void act(kodaUninstall, "Removed the koda command and skill")}>
          Remove
        </button>
      ) : (
        <button
          disabled={busy || !s || !!s.blocked}
          onClick={() => void act(kodaInstall, "Installed: any Claude can now use koda")}
        >
          {busy ? "Installing…" : "Install"}
        </button>
      )}
    </Row>
  );
}

/**
 * Which commit Koda is built from, and whether master has moved on: origin's,
 * or the clone's local master with commits not pushed yet. Koda updates by
 * building one of them again, in the background. It checks when this shows,
 * not in the background.
 */
function Updates() {
  const [info, setInfo] = useState<KodaBuildInfo | null>(null);
  const [check, setCheck] = useState<UpdateCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const job = useUpdateJob();
  const runCheck = useCallback(async (built: KodaBuildInfo) => {
    setChecking(true);
    setError(null);
    try {
      setCheck(await checkForUpdates(built));
    } catch (e) {
      setCheck(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  }, []);
  useEffect(() => {
    kodaBuildInfo()
      .then((built) => {
        setInfo(built);
        // Koda Dev runs from the clone: checking is up to you.
        if (!built.dev && built.commit) void runCheck(built);
      })
      .catch(() => setInfo(null));
  }, [runCheck]);
  if (!info) return null;
  const tilde = (p: string) => p.replace(/^\/Users\/[^/]+/, "~");
  const built = info.commit ? (
    <>
      Built from <code title={info.commit}>{shortSha(info.commit)}</code>
      {info.subject && <> &ldquo;{info.subject}&rdquo;</>}
      {info.committedAt && <>, committed {timeAgo(new Date(info.committedAt * 1000).toISOString())}</>}
      {info.changes && <>, with changes that weren&rsquo;t committed</>}
      {info.clone && <>, in {tilde(info.clone)}</>}.
    </>
  ) : (
    <>Koda wasn&rsquo;t built in a git clone, so it can&rsquo;t tell which version it is.</>
  );
  const origin = check?.origin;
  const local = check?.local ?? null;
  // Two masters to tell apart only when the local one has something to say.
  const master = local ? "origin/master" : "master";
  const unpushed = local?.kind === "ahead" ? (local.unpushed ?? 0) : 0;
  return (
    <>
      <Row
        title="Version"
        help={
          <>
            {built}
            {info.runningFrom && info.installsTo && (
              <div>
                This Koda runs from {tilde(info.runningFrom)}. Updating installs it as {tilde(info.installsTo)} instead,
                and{" "}
                {/\/bundle\/macos\/[^/]+$/.test(info.runningFrom)
                  ? "deletes this build"
                  : "moves this copy to the Trash"}
                , so there&rsquo;s one Koda.
              </div>
            )}
            {info.dev && (
              <div>
                Koda Dev runs from your clone, so it doesn&rsquo;t update itself: <code>npm run app:dev</code> builds
                what&rsquo;s there.
              </div>
            )}
          </>
        }
      >
        {info.commit && (
          <button disabled={checking} onClick={() => void runCheck(info)}>
            {checking ? "Checking…" : "Check for updates"}
          </button>
        )}
      </Row>
      {(origin || error) && (
        <div className="setting wide update-result">
          {error ? (
            <div className="error">{error}</div>
          ) : origin?.kind === "failed" ? (
            <div className="error">{origin.error}</div>
          ) : origin?.kind === "current" ? (
            <div className="setting-help">
              Up to date with {master}.{origin.ahead && <> Koda also has commits that aren&rsquo;t on {master} yet.</>}
            </div>
          ) : (
            origin && (
              <>
                <NewCommits title={`on ${master}`} commits={origin.commits} total={origin.total}>
                  {origin.offMaster && (
                    <div>
                      Koda was built from a commit that isn&rsquo;t on {master}; updating builds {master} without it.
                    </div>
                  )}
                  {unpushed > 0 && (
                    <div>
                      It doesn&rsquo;t have the {plural(unpushed, "commit")} on your local master that aren&rsquo;t
                      pushed yet.
                    </div>
                  )}
                </NewCommits>
                <BuildOffer job={job} from="origin" commit={origin.latest} label="Update">
                  Builds {master} in the background: a few minutes the first time, a minute or two after that.
                </BuildOffer>
              </>
            )
          )}
        </div>
      )}
      {local && info.clone && <LocalMaster local={local} clone={tilde(info.clone)} job={job} />}
      {job && job.state !== "idle" && <UpdateJob job={job} dev={info.dev} />}
    </>
  );
}

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** What a master has that Koda doesn't. */
function NewCommits({
  title,
  commits,
  total,
  children,
}: {
  /** Where they are: "on master". */
  title: React.ReactNode;
  commits: NewCommit[];
  total: number;
  /** Notes under the list. */
  children?: React.ReactNode;
}) {
  const more = total - commits.length;
  return (
    <div className="setting-help">
      <div className="setting-title">
        {plural(total, "new commit")} {title}
      </div>
      <ul className="update-commits">
        {commits.map((c) => (
          <li key={c.sha}>
            <code>{shortSha(c.sha)}</code>
            <span className="update-subject">{c.subject}</span>
            <span className="dim">{timeAgo(new Date(c.at * 1000).toISOString())}</span>
          </li>
        ))}
      </ul>
      {more > 0 && <div>and {more} more.</div>}
      {children}
    </div>
  );
}

/**
 * Build `commit` from a master, unless an update is building or that commit
 * is built already. `children` says what it does.
 */
function BuildOffer({
  job,
  from,
  commit,
  label,
  children,
}: {
  job: KodaUpdateJob | null;
  from: UpdateSource;
  commit: string;
  label: string;
  children: React.ReactNode;
}) {
  if (job?.state === "building" || (job?.state === "built" && job.commit === commit)) return null;
  const build = () =>
    void kodaUpdateBuild(from, commit).catch((e: unknown) =>
      toast(e instanceof Error ? e.message : String(e), "error"),
    );
  return (
    <div className="update-actions">
      <button className="primary" onClick={build}>
        {job?.state === "failed" && job.from === from ? "Try again" : label}
      </button>
      <span className="small dim">{children}</span>
    </div>
  );
}

/**
 * The clone's local master, when it has commits origin/master doesn't: built
 * only when it has all of Koda's commits too, so an update never goes back.
 */
function LocalMaster({ local, clone, job }: { local: LocalCheck; clone: string; job: KodaUpdateJob | null }) {
  return (
    <div className="setting wide update-result">
      {local.kind === "ahead" ? (
        <>
          <NewCommits
            title={
              <>
                on your local master
                {local.unpushed !== null && local.unpushed < local.total && <>, {local.unpushed} not pushed</>}
              </>
            }
            commits={local.commits}
            total={local.total}
          >
            {local.notPulled > 0 && (
              <div>
                It doesn&rsquo;t have {plural(local.notPulled, "commit")} on origin/master; building it leaves them out.
                Pull them into your local master to build both.
              </div>
            )}
          </NewCommits>
          <BuildOffer job={job} from="local" commit={local.latest} label="Update from local master">
            Builds what&rsquo;s committed on master in {clone}; your checkout and uncommitted changes aren&rsquo;t
            touched.
          </BuildOffer>
        </>
      ) : (
        <div className="setting-help">
          {local.kind === "behind" ? (
            <>
              Your local master in {clone} is {plural(local.behind, "commit")} behind this Koda: nothing new to build
              from it.
            </>
          ) : local.kind === "diverged" ? (
            <>
              Your local master in {clone} has {plural(local.ahead, "commit")} this Koda doesn&rsquo;t, but not{" "}
              {plural(local.behind, "commit")} it was built from, so building it would drop them. Rebase it onto
              origin/master, then check again.
            </>
          ) : (
            <>
              Your local master in {clone} has commits that aren&rsquo;t on origin/master, but the clone doesn&rsquo;t
              have the commit Koda was built from, so Koda can&rsquo;t tell whether building it would go back.
            </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Swap in the built app and restart. Restarting stops the Claudes running in
 * Koda and reviews in progress: say which first.
 */
function RestartToUpdate() {
  const [stops, setStops] = useState<string[] | null>(null);
  const [restarting, setRestarting] = useState(false);
  const install = () => {
    setStops(null);
    setRestarting(true);
    kodaUpdateInstall().catch((e: unknown) => {
      setRestarting(false);
      toast(e instanceof Error ? e.message : String(e), "error");
    });
  };
  const ask = async () => {
    const list = await whatRestartStops();
    if (list.length) setStops(list);
    else install();
  };
  return (
    <>
      <button className="primary" disabled={restarting} onClick={() => void ask()}>
        {restarting ? "Restarting…" : "Restart to update"}
      </button>
      {stops && (
        <Modal
          title="Restart Koda to update?"
          onClose={() => setStops(null)}
          actions={
            <>
              <button onClick={() => setStops(null)}>Not now</button>
              <button className="primary" onClick={install}>
                Restart
              </button>
            </>
          }
        >
          <p>Restarting stops what&rsquo;s running in Koda. You can resume Claude conversations afterwards.</p>
          <ul className="update-stops">
            {stops.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        </Modal>
      )}
    </>
  );
}

/** The update being built, or the last one, kept fresh from the app's events. */
function useUpdateJob() {
  const [job, setJob] = useState<KodaUpdateJob | null>(null);
  useEffect(() => {
    let live = true;
    const off = onKodaUpdate((j) => live && setJob(j));
    void kodaUpdateState()
      .then((j) => live && setJob(j))
      .catch(() => null);
    return () => {
      live = false;
      void off.then((f) => f());
    };
  }, []);
  // While it builds, the elapsed time ticks.
  const [, tick] = useState(0);
  useEffect(() => {
    if (job?.state !== "building") return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [job?.state]);
  return job;
}

const elapsed = (from: number, to = Date.now() / 1000) => {
  const s = Math.max(0, Math.round(to - from));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
};

function UpdateJob({ job, dev }: { job: KodaUpdateJob; dev: boolean }) {
  const sha = job.commit ? <code title={job.commit}>{shortSha(job.commit)}</code> : null;
  const openLog = job.log && (
    <button className="link small" onClick={() => void openFile(job.log!)}>
      Open the log
    </button>
  );
  return (
    <div className="setting wide update-job">
      {job.state === "building" ? (
        <>
          <div className="update-job-head">
            <span className="spinner" />
            <span>
              {job.phase ?? "Building"}
              {sha && <> {sha}</>}
              {job.startedAt && <span className="dim"> · {elapsed(job.startedAt)}</span>}
            </span>
            <span className="spacer" />
            <button onClick={() => void kodaUpdateCancel()}>Cancel</button>
          </div>
          {job.lines.length > 0 && <pre className="update-log">{job.lines.join("\n")}</pre>}
        </>
      ) : job.state === "built" ? (
        <div className="update-actions">
          <span className="setting-help">
            Built {sha}
            {job.subject && <> &ldquo;{job.subject}&rdquo;</>}
            {job.startedAt && job.finishedAt && <> in {elapsed(job.startedAt, job.finishedAt)}</>}
            {dev ? <>. Koda Dev doesn&rsquo;t install updates.</> : <>, ready to install.</>}
          </span>
          {!dev && (
            <>
              <span className="spacer" />
              <RestartToUpdate />
            </>
          )}
        </div>
      ) : job.state === "cancelled" ? (
        <div className="setting-help">Cancelled the update. {openLog}</div>
      ) : (
        <>
          <div className="error">
            {job.error ?? "The update didn't build."} {openLog}
          </div>
          {job.lines.length > 0 && <pre className="update-log">{job.lines.join("\n")}</pre>}
        </>
      )}
    </div>
  );
}

function Effort({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      {EFFORTS.map((v) => (
        <option key={v}>{v}</option>
      ))}
    </select>
  );
}

/**
 * Explains the feedback loop, counts posted comments not yet learned from,
 * and proposes new comment instructions from them.
 */
function CommentFeedback({ current, onAccept }: { current: string; onAccept: (text: string) => void }) {
  const reviewedAt = useStore((s) => s.p.feedbackReviewedAt);
  const deep = useStore((s) => s.p.settings.deep);
  const [entries, setEntries] = useState<FeedbackEntry[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [proposal, setProposal] = useState<Proposal | null>(null);

  useEffect(() => {
    readFeedback()
      .then(setEntries)
      .catch(() => setEntries([]));
  }, []);

  const pending = entries ? pendingFeedback(entries, reviewedAt) : [];
  const edited = pending.filter((e) => e.suggested.trim() !== e.submitted.trim()).length;

  const improve = async () => {
    setBusy(true);
    try {
      setProposal(await proposeCommentInstructions(pending, current, deep));
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const accept = (text: string, through: string) => {
    onAccept(text);
    // Saved straight away, so the count resets even if the form isn't saved.
    setPersisted((s) => ({
      ...s,
      feedbackReviewedAt: through,
      settings: { ...s.settings, commentInstructions: text },
    }));
    setProposal(null);
    toast("Comment instructions updated");
  };

  return (
    <div className="feedback-box">
      <div className="feedback-row small">
        <span>
          {entries === null
            ? "Reading feedback…"
            : `${pending.length} comment${pending.length === 1 ? "" : "s"} on hold${edited ? `, ${edited} edited before posting` : ""}`}
        </span>
        <span className="dim">·</span>
        <button className="link small" disabled={busy || !pending.length} onClick={() => void improve()}>
          {busy ? "Improving…" : "Improve from feedback"}
        </button>
      </div>
      <div className="setting-help">
        Compares the comments you posted with the ones Claude suggested, and proposes new instructions for you to
        accept.
      </div>
      {proposal && (
        <ProposalDialog
          proposal={proposal}
          current={current}
          onAccept={(text) => accept(text, proposal.through)}
          onClose={() => setProposal(null)}
        />
      )}
    </div>
  );
}

function ProposalDialog({
  proposal,
  current,
  onAccept,
  onClose,
}: {
  proposal: Proposal;
  current: string;
  onAccept: (text: string) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState(proposal.instructions);
  return (
    <Modal
      title="Proposed comment instructions"
      onClose={onClose}
      actions={
        <>
          <button onClick={onClose}>Discard</button>
          <button className="primary" onClick={() => onAccept(text)}>
            Use these instructions
          </button>
        </>
      }
    >
      {proposal.changes.length > 0 && (
        <>
          <div className="small dim">What changed</div>
          <ul className="small">
            {proposal.changes.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </>
      )}
      <textarea rows={12} value={text} onChange={(e) => setText(e.target.value)} />
      {current.trim() && (
        <details>
          <summary>Current instructions</summary>
          <pre className="small pre-wrap">{current}</pre>
        </details>
      )}
    </Modal>
  );
}
