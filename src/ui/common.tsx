import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import Markdown, { type ExtraProps } from "react-markdown";
import { knownTicketProjects, openDiff, openInPlan, openLink, openPanel, openTicket } from "../lib/app";
import {
  CONTEXT_FRESH,
  contextLevel,
  formatTokens,
  type PrOwner,
  type SessionState,
  stoppedText,
  ticketUrl,
  wantsMe,
} from "../lib/stories";
import type { ActionId } from "../lib/actions";
import { shortcutOf } from "../lib/runActions";
import { setRuntime, useStore } from "../lib/store";
import { isDismissed } from "../lib/reviewEdits";
import { rehypeTickets, splitTickets } from "../lib/tickets";
import type { CoworkerState, Finding, JobStatus, PrSnapshot, Round, Severity } from "../lib/types";

/** Renders `like this` as code and addresses as links, the rest as text. */
export function WithCode({ text }: { text: string }) {
  return (
    <>
      {text.split(/(`[^`]+`|https:\/\/[^\s`]*[^\s`.,;:)])/).map((part, i) => {
        if (part.startsWith("`") && part.endsWith("`")) return <code key={i}>{part.slice(1, -1)}</code>;
        if (!part.startsWith("https://")) return part;
        return (
          <a
            key={i}
            href={part}
            onClick={(e) => {
              e.preventDefault();
              openLink(part, e.metaKey);
            }}
          >
            {part.slice("https://".length)}
          </a>
        );
      })}
    </>
  );
}

/** An action's shortcut as a key, if it has one. */
export function Shortcut({ of }: { of: ActionId }) {
  const shortcut = shortcutOf(of);
  return shortcut && <kbd>{shortcut}</kbd>;
}

/** The Jira projects whose ticket keys are links (see `ticketProjects`), kept current. */
function useTicketProjects(): string[] {
  const id = useStore((s) => knownTicketProjects(s).join(" "));
  return useMemo(() => (id ? id.split(" ") : []), [id]);
}

/** The rehype plugin that makes ticket keys (PAY-123) links, for Markdown that draws its links with `MdLink`. */
export function useTicketLinks() {
  const projects = useTicketProjects();
  return useMemo(() => rehypeTickets(projects, ticketUrl), [projects]);
}

/** A link in Markdown: opens in the app, and one made from a ticket key opens the ticket. */
export function MdLink({ href, children, node }: ComponentProps<"a"> & ExtraProps) {
  const ticket = node?.properties?.dataTicket;
  return (
    <a
      href={href}
      className={typeof ticket === "string" ? "ticket-link" : undefined}
      title={typeof ticket === "string" ? "Open the ticket (⌘-click: in the browser)" : undefined}
      onClick={(e) => {
        e.preventDefault();
        if (typeof ticket === "string") openTicket(ticket, e.metaKey);
        else if (href) openLink(href, e.metaKey);
      }}
    >
      {children}
    </a>
  );
}

/** Markdown, with its links opening in the app and ticket keys (PAY-123) as links to the ticket. */
export function Md({ children }: { children: string }) {
  const tickets = useTicketLinks();
  const plugins = useMemo(() => [tickets], [tickets]);
  return (
    <div className="md">
      <Markdown rehypePlugins={plugins} components={{ a: MdLink }}>
        {children}
      </Markdown>
    </div>
  );
}

/** Plain text with ticket keys (PAY-123, #PAY-123) as links to the ticket. */
export function Ticketed({ text }: { text: string }) {
  const parts = splitTickets(text, useTicketProjects());
  return parts.map((part, i) => {
    const href = typeof part === "string" ? null : ticketUrl(part.key);
    if (typeof part === "string" || !href) return typeof part === "string" ? part : text.slice(part.start, part.end);
    return (
      <a
        key={i}
        href={href}
        className="ticket-link"
        title="Open the ticket (⌘-click: in the browser)"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          openTicket(part.key, e.metaKey);
        }}
      >
        {text.slice(part.start, part.end)}
      </a>
    );
  });
}

const SEVERITIES: Severity[] = ["high", "medium", "low", "nit"];

export function openFindings(round: Round | undefined): Finding[] {
  if (!round) return [];
  return round.result.findings
    .filter((f) => f.status !== "fixed" && !isDismissed(f))
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
}

export function Pills({ findings }: { findings: Finding[] }) {
  const counts = SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length] as const).filter(
    ([, n]) => n > 0,
  );
  if (!counts.length) return null;
  return (
    <span className="pills">
      {counts.map(([s, n]) => (
        <span key={s} className={`pill sev-${s}`} title={`${n} open ${s} finding${n === 1 ? "" : "s"}`}>
          {n} {s === "nit" && n !== 1 ? "nits" : s}
        </span>
      ))}
    </span>
  );
}

const VERDICT_LABEL = {
  looks_good: "Looks good",
  needs_changes: "Needs changes",
  needs_discussion: "Needs discussion",
};

/** Claude's verdict as a coloured dot and words, quieter than a chip. */
export function Verdict({ round }: { round: Round }) {
  return <span className={`verdict verdict-${round.result.verdict}`}>{VERDICT_LABEL[round.result.verdict]}</span>;
}

/** The review's status. With `quiet`, nothing when there's no review yet: on a card that's the usual case, not news. */
export function StatusChip({ job, round, quiet }: { job?: JobStatus; round?: Round; quiet?: boolean }) {
  if (job?.kind === "queued") return <span className="chip muted">Queued</span>;
  if (job?.kind === "running")
    return (
      <span className="chip running" title={job.activity}>
        <span className="spinner" /> {job.mode === "deep" ? "Deep review" : "Reviewing"} · step {job.step}
      </span>
    );
  if (job?.kind === "failed")
    return (
      <span className="chip failed" title={job.error}>
        Failed
      </span>
    );
  if (round) return <Verdict round={round} />;
  return quiet ? null : <span className="chip muted">Not reviewed</span>;
}

/**
 * A dialog, rendered at the top of the page (a portal into <body>) so no
 * panel or scroll area can clip it. While one is open the native GitHub
 * panel is hidden, or it would cover the dialog. It fits the window: its
 * title and actions stay in view and the body between them scrolls.
 */
export function Modal({
  title,
  children,
  actions,
  onClose,
}: {
  title: string;
  children: ReactNode;
  /** Its buttons, below the body. */
  actions?: ReactNode;
  onClose: () => void;
}) {
  // Callers pass a new function each render; read it through a ref so the
  // open/close bookkeeping below runs once per dialog, not on every render.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    setRuntime((r) => ({ ...r, modals: r.modals + 1 }));
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      setRuntime((r) => ({ ...r, modals: r.modals - 1 }));
    };
  }, []);
  return createPortal(
    <div className="modal-backdrop" onMouseDown={() => close.current()}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h2>{title}</h2>
        <div className="modal-body">{children}</div>
        {actions && <div className="modal-actions">{actions}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function Avatar({ login }: { login: string }) {
  return (
    <img className="avatar" src={`https://avatars.githubusercontent.com/${encodeURIComponent(login)}?s=40`} alt="" />
  );
}

export type ReviewerState = CoworkerState | "pending";

const REVIEWER_TEXT: Record<ReviewerState, string> = {
  approved: "approved",
  changes_requested: "requested changes",
  commented: "commented",
  pending: "is requested and hasn't reviewed yet",
};

const REVIEWER_ICON: Record<ReviewerState, ReactNode> = {
  approved: <path d="M2.5 6.2 4.9 8.5 9.5 3.6" fill="none" stroke="currentColor" strokeWidth="1.8" />,
  changes_requested: <path d="M3 4.5h6M3 7.5h6" fill="none" stroke="currentColor" strokeWidth="1.6" />,
  commented: <path d="M2.5 3h7v4.5H5.5L3.5 9.5V7.5h-1z" fill="currentColor" />,
  pending: null,
};

/** Reviewers as avatars, each with a small badge for their verdict. Names are in the tooltips. */
export function Reviewers({ people }: { people: { login: string; state: ReviewerState }[] }) {
  if (!people.length) return null;
  return (
    <span className="reviewers">
      {people.map((p) => (
        <span key={p.login} className={`reviewer ${p.state}`} title={`${p.login} ${REVIEWER_TEXT[p.state]}`}>
          <Avatar login={p.login} />
          {REVIEWER_ICON[p.state] && (
            <svg className="reviewer-badge" viewBox="0 0 12 12" aria-hidden="true">
              {REVIEWER_ICON[p.state]}
            </svg>
          )}
        </span>
      ))}
    </span>
  );
}

/** Lines changed as a size tag and GitHub-style green and red counts. */
export function DiffStat({ additions, deletions }: { additions: number; deletions: number }) {
  const total = additions + deletions;
  const size = total < 10 ? "XS" : total < 100 ? "S" : total < 500 ? "M" : total < 1000 ? "L" : "XL";
  return (
    <span className="diffstat" title={`${additions} lines added, ${deletions} removed`}>
      <span className={`size size-${size}`}>{size}</span>
      <span className="add">+{additions}</span>
      <span className="del">−{deletions}</span>
    </span>
  );
}

/**
 * A file:line link, to the PR's changes in the app. `extra` adds a GitHub link, e.g. to a thread.
 */
export function CodeLink({
  pr,
  file,
  line,
  extra,
}: {
  pr: PrSnapshot;
  file: string;
  line: number | null;
  /** A second GitHub link to use instead of the file, e.g. a thread. */
  extra?: { label: string; url: string };
}) {
  return (
    <span className="code-link">
      <a
        href="#"
        title={`${file}${line ? `:${line}` : ""}\nShow in the PR's changes`}
        onClick={(e) => {
          e.preventDefault();
          openDiff(pr.key, file, line);
        }}
      >
        {/* The file name says enough; its folder is in the tooltip. */}
        {file.split("/").at(-1)}
        {line ? `:${line}` : ""}
      </a>
      {extra && (
        <a
          href="#"
          className="gh-link"
          title="Open on GitHub in the side panel"
          onClick={(e) => {
            e.preventDefault();
            openPanel(extra.url);
          }}
        >
          {extra.label}
        </a>
      )}
    </span>
  );
}

export interface MenuItem {
  label: string;
  /** A second, dimmer line: what the item will do. */
  detail?: string;
  title?: string;
  /** "ok" for an action that approves, so it stands apart from the rest. */
  tone?: "ok";
  /** Draw a divider above this item. */
  divided?: boolean;
  run: () => void;
}

const MENU_GAP = 4;

/**
 * A box that pops up from `anchor`, drawn above everything (a portal into
 * <body>) so no card or scroll area can cover or clip it. It opens below the
 * anchor, or above when there's no room, lined up with the anchor's left or
 * right edge, and stays left of the side panel. Clicking outside, Escape,
 * scrolling or resizing closes it. Clicks inside don't reach the card.
 */
export function Popover({
  anchor,
  className,
  role = "dialog",
  label,
  align,
  onClose,
  children,
}: {
  /** The button it opens from, or where the pointer was (a right-click). */
  anchor: RefObject<HTMLElement | null> | { x: number; y: number };
  className: string;
  role?: "dialog" | "menu";
  /** Its name, for a screen reader. */
  label?: string;
  align: "left" | "right";
  onClose: () => void;
  children: ReactNode;
}) {
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });

  // Place the menu once it has rendered and its size is known.
  useLayoutEffect(() => {
    const el = "current" in anchor ? anchor.current : null;
    if (!menu.current || ("current" in anchor && !el)) return;
    const b = el
      ? el.getBoundingClientRect()
      : new DOMRect((anchor as { x: number }).x, (anchor as { y: number }).y, 0, 0);
    const m = menu.current.getBoundingClientRect();
    const below = b.bottom + MENU_GAP;
    const top = below + m.height <= window.innerHeight - 8 ? below : Math.max(8, b.top - MENU_GAP - m.height);
    // From the board, stay left of the side panel: it floats over the board, and its native
    // webview would cover the menu. From inside the panel (our own pages), the window is the limit.
    const panel = document.querySelector(".side-panel");
    const right = panel && !(el && panel.contains(el)) ? panel.getBoundingClientRect().left : window.innerWidth;
    const wanted = align === "left" ? b.left : b.right - m.width;
    setPos({ left: Math.max(8, Math.min(wanted, right - m.width - 8)), top });
  }, [anchor, align]);

  useEffect(() => {
    setRuntime((r) => ({ ...r, menus: r.menus + 1 }));
    return () => setRuntime((r) => ({ ...r, menus: r.menus - 1 }));
  }, []);

  useEffect(() => {
    const inside = (t: EventTarget | null) =>
      t instanceof Node && (("current" in anchor && anchor.current?.contains(t)) || menu.current?.contains(t));
    const onDown = (e: PointerEvent) => !inside(e.target) && close.current();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close.current();
      }
    };
    // The menu is placed in the window, so it would drift if the board scrolled.
    const onScroll = (e: Event) => !inside(e.target) && close.current();
    const onResize = () => close.current();
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [anchor]);

  return createPortal(
    // Portals still bubble React events to the card; stop them here.
    <div
      className={className}
      role={role}
      aria-label={label}
      ref={menu}
      style={pos ?? { visibility: "hidden" }}
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  );
}

/** A menu of `items`, in a Popover. */
export function Dropdown({
  anchor,
  items,
  align,
  onClose,
}: {
  anchor: ComponentProps<typeof Popover>["anchor"];
  items: MenuItem[];
  align: "left" | "right";
  onClose: () => void;
}) {
  return (
    <Popover anchor={anchor} className="dropdown" role="menu" align={align} onClose={onClose}>
      {items.map((it, i) => (
        <button
          key={`${i}:${it.label}`}
          role="menuitem"
          title={it.title}
          className={`${it.tone ?? ""} ${it.divided ? "divided" : ""}`}
          onClick={() => {
            onClose();
            it.run();
          }}
        >
          <span className="dropdown-label">{it.label}</span>
          {it.detail && <span className="dropdown-detail">{it.detail}</span>}
        </button>
      ))}
    </Popover>
  );
}

/**
 * A button with a chevron, like GitHub's merge button: the left side runs the
 * main action, the chevron opens a menu of related ones. Clicks don't reach
 * the card underneath.
 */
export function SplitButton({
  label,
  title,
  menuTitle = "More options",
  primary,
  disabled,
  run,
  items,
}: {
  label: string;
  title?: string;
  menuTitle?: string;
  primary?: boolean;
  disabled?: boolean;
  run: () => void;
  items: MenuItem[];
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const cls = primary ? "primary" : "";
  return (
    <div className="split" ref={root} onClick={(e) => e.stopPropagation()}>
      <button className={cls} title={title} disabled={disabled} onClick={run}>
        {label}
      </button>
      <button
        className={`${cls} chevron`}
        title={menuTitle}
        aria-label={menuTitle}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        <Caret />
      </button>
      {open && <Dropdown anchor={root} items={items} align="left" onClose={() => setOpen(false)} />}
    </div>
  );
}

function Caret() {
  return (
    <svg className="caret" viewBox="0 0 8 5" width="8" height="5" aria-hidden="true">
      <path d="M0 0h8L4 5z" fill="currentColor" />
    </svg>
  );
}

/** A button that only opens a menu, with a caret. */
export function MenuButton({ label, title, items }: { label: string; title?: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={button}
        className="menu-button"
        title={title}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(!open);
        }}
      >
        {label} <Caret />
      </button>
      {open && <Dropdown anchor={button} items={items} align="left" onClose={() => setOpen(false)} />}
    </>
  );
}

/**
 * The same items as a card's ⋯ menu, on right-click, at the pointer. Spread
 * `onContextMenu` on the card and render `menu`. Without items, right-click
 * does what it always did.
 */
export function useContextMenu(items: MenuItem[]) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  return {
    onContextMenu: items.length
      ? (e: React.MouseEvent) => {
          e.preventDefault();
          e.stopPropagation();
          setAt({ x: e.clientX, y: e.clientY });
        }
      : undefined,
    menu: at && items.length > 0 && <Dropdown anchor={at} items={items} align="left" onClose={() => setAt(null)} />,
  };
}

/** "Open in plan" for each plan subtask that lists a PR. */
export function planMenuItems(owners: PrOwner[] | undefined, divided = false): MenuItem[] {
  return (owners ?? []).map((o, i) => ({
    label: "Open in plan",
    detail: `${o.plan} › ${o.title}`,
    divided: divided && i === 0,
    run: () => void openInPlan(o.story, o.node),
  }));
}

/** A ⋯ button that opens a menu, lined up with its right edge. Cards show it on hover (see .more in the CSS). */
export function MoreMenu({ items, title = "More actions" }: { items: MenuItem[]; title?: string }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (!items.length) return null;
  return (
    <>
      <button
        ref={button}
        className={`icon more ${open ? "open" : ""}`}
        title={title}
        aria-label={title}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(!open);
        }}
      >
        ⋯
      </button>
      {open && <Dropdown anchor={button} items={items} align="right" onClose={() => setOpen(false)} />}
    </>
  );
}

const CLAUDE_STATUS_TEXT: Record<string, string> = {
  working: "Claude is working",
  waiting: "Claude is waiting for you",
  done: "Claude replied: you haven't seen it yet",
};

/** Claude's state in a word or two, beside its mark. */
export const CLAUDE_STATE: Record<SessionState, string> = {
  ready: "Ready",
  working: "Working",
  waiting: "Needs you",
  done: "Replied",
  error: "Error",
  ended: "Not running",
};

const CLAUDE_STATUS_LABEL: Record<string, string> = {
  waiting: "Needs you",
  done: "New reply",
  error: "Error",
};

/**
 * A plan Claude's status as a small mark: a spinner working, a pulsing amber
 * dot waiting for you, a blue dot for a reply you haven't seen, a red one when
 * an error (`error`, for its tooltip) stopped it. `labeled` adds words for all but the spinner.
 */
export function ClaudeStatus({
  state,
  error,
  labeled,
}: {
  state: SessionState | null;
  error?: string;
  labeled?: boolean;
}) {
  if (state !== "working" && !wantsMe(state)) return null;
  const text = state === "error" ? stoppedText(error) : CLAUDE_STATUS_TEXT[state!];
  const label = labeled ? CLAUDE_STATUS_LABEL[state!] : undefined;
  return (
    <span className={`claude-status ${state} ${label ? "labeled" : ""}`} title={text} aria-label={text}>
      {state === "working" ? <span className="spinner" /> : <span className="claude-status-dot" />}
      {label}
    </span>
  );
}

/** How far along a context bar this many tokens are, in %: 250k is at 62.5. */
export const contextShare = (tokens: number) => Math.min(100, (tokens / (CONTEXT_FRESH * 1.6)) * 100);

/**
 * How much context a conversation uses: a small bar and "142k". Amber once
 * it's long, red once a fresh Claude would usually be cheaper.
 */
export function ContextGauge({
  tokens,
  compact,
  untitled,
}: {
  tokens: number | undefined;
  compact?: boolean;
  /** No tooltip: the button it's in has one. */
  untitled?: boolean;
}) {
  if (!tokens) return null;
  const level = contextLevel(tokens);
  const title =
    `${formatTokens(tokens)} tokens of context: every message re-reads all of it.` +
    (level === "fresh"
      ? " A fresh Claude, which picks up from the memory, would usually be cheaper."
      : level === "long"
        ? " Getting long; a fresh Claude starts small."
        : "");
  return (
    <span className={`context-gauge ${level} ${compact ? "compact" : ""}`} title={untitled ? undefined : title}>
      {!compact && (
        <span className="context-bar">
          <span style={{ width: `${contextShare(tokens)}%` }} />
        </span>
      )}
      {formatTokens(tokens)}
    </span>
  );
}

/** Claude's mascot, for what a Claude does or needs. */
export function ClaudeMascot({ width = 20 }: { width?: number }) {
  return (
    <svg viewBox="0 0 11 8" width={width} height={width * 0.75} shapeRendering="crispEdges" aria-hidden="true">
      <g fill="#d97757">
        <rect x="1" y="0" width="9" height="5" />
        <rect x="0" y="2" width="1" height="2" />
        <rect x="10" y="2" width="1" height="2" />
        <rect x="2" y="5" width="1" height="2" />
        <rect x="4" y="5" width="1" height="2" />
        <rect x="6" y="5" width="1" height="2" />
        <rect x="8" y="5" width="1" height="2" />
      </g>
      <g fill="#1c1c1c">
        <rect x="3" y="1" width="1" height="2" />
        <rect x="7" y="1" width="1" height="2" />
      </g>
    </svg>
  );
}
