import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  closePanel,
  moveReviewToTab,
  moveToTab,
  moveWebToTab,
  openPanel,
  openReviewInPanel,
  panelBack,
  panelForward,
} from "../lib/app";
import {
  onPanelHistory,
  onPanelPage,
  panelBounds,
  panelHide,
  panelReload,
  panelShow,
  panelSignedIn,
  panelUrl,
  type Bounds,
  type Site,
} from "../lib/native";
import { panelMoves } from "../lib/panelHistory";
import { tooltip, withShortcut } from "../lib/runActions";
import { jiraSprintUrl } from "../lib/text";
import { setPersisted, toast, useStore, type PanelItem, type Runtime } from "../lib/store";
import { Address } from "./AddressField";
import { DiffView } from "./DiffView";
import { LocalReviewHead, LocalReviewPage } from "./LocalReview";
import { SinceView } from "./Reapproval";
import { NodeHead, NodePage } from "./StoryNode";
import { PlanHead, PlanPage } from "./PlanDetails";
import { ReviewPage } from "./ReviewPage";

const SITES: Site[] = ["github", "jira", "web"];

/**
 * The right-hand panel. It shows one of our own pages (a review, changes) or
 * a web page: GitHub, the Jira board, or any other page opened from a
 * terminal link or an address (⌘L). For a web page, the body is an empty box that the site's
 * native webview is placed over. Jira's webview keeps its place while hidden,
 * so it reopens where it was left; GitHub's and the web one do for the item
 * they last showed.
 */
export function SidePanel() {
  const panel = useStore((s) => s.r.panel);
  const modals = useStore((s) => s.r.modals);
  const width = useStore((s) => s.p.settings.panelWidth);
  const jiraUrl = useStore((s) => jiraSprintUrl(s.p.settings.jiraBoardUrl));
  const back = useStore((s) => panelMoves(s.r).back);
  const forward = useStore((s) => panelMoves(s.r).forward);
  const top = panel.stack.at(-1);
  const web =
    top?.kind === "github"
      ? { site: "github" as const, url: top.url }
      : top?.kind === "web"
        ? { site: "web" as const, url: top.url }
        : top?.kind === "jira" && (top.url ?? jiraUrl)
          ? { site: "jira" as const, url: (top.url ?? jiraUrl)! }
          : null;
  // The item each webview last showed: showing it again (after a dialog, or
  // back from another item) leaves the webview where the user went from it.
  const lastShown = useRef<Partial<Record<Site, PanelItem>>>({});
  // The Jira button reopens Jira where it was left; a ticket link goes to the ticket.
  const keepPlace = top?.kind === "jira" ? !top.url : !!web && lastShown.current[web.site] === top;
  const shown = panel.open && modals === 0 && web ? web.site : null;
  const webUrl = web?.url ?? null;
  const body = useRef<HTMLDivElement>(null);
  const signedIn = useSignedIn(shown === "github");
  // ⌘W closes a browser tab in front before the panel.
  const tabInFront = useStore((s) => s.r.activeTab.startsWith("browser:"));

  const bounds = (): Bounds | null => {
    const el = body.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  };

  useLayoutEffect(() => {
    // Hidden webviews are suspended natively, and unloaded after a while.
    for (const site of SITES) if (site !== shown) void panelHide(site).catch(() => null);
    const b = bounds();
    if (shown && b && webUrl) {
      panelShow(shown, webUrl, b, keepPlace).catch((e) => toast(`Side panel: ${e}`, "error"));
      lastShown.current[shown] = top;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keepPlace goes with webUrl
  }, [shown, webUrl]);

  useEffect(() => {
    if (!shown || !body.current) return;
    const update = () => {
      const b = bounds();
      if (b) void panelBounds(shown, b).catch(() => null);
    };
    const ro = new ResizeObserver(update);
    ro.observe(body.current);
    window.addEventListener("resize", update);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [shown]);

  useEffect(() => {
    if (!panel.open) return;
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
      if (e.key === "Escape" && modals === 0 && !typing) closePanel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panel.open, modals]);

  if (!panel.open || !top) return null;

  const signIn = async () => {
    const current = new URL((await panelUrl("github").catch(() => null)) ?? webUrl ?? "https://github.com/");
    const b = bounds();
    const back = current.pathname + current.search + current.hash;
    if (b) void panelShow("github", `https://github.com/login?return_to=${encodeURIComponent(back)}`, b);
  };

  const startDrag = (e: React.PointerEvent) => {
    const startX = e.clientX;
    const startW = width;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const w = Math.min(Math.max(360, startW + startX - ev.clientX), window.innerWidth - 480);
      setPersisted((s) => ({ ...s, settings: { ...s.settings, panelWidth: Math.round(w) } }));
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };

  return (
    <aside className="side-panel" style={{ width }}>
      <div className="splitter" onPointerDown={startDrag} />
      <div className="panel-head">
        {/* Off rather than gone while there's a forward, so Forward doesn't move under the pointer. */}
        {(back || forward) && (
          <button className="icon" title={tooltip("page-back")} disabled={!back} onClick={panelBack}>
            ←
          </button>
        )}
        {forward && (
          <button className="icon" title={tooltip("page-forward")} onClick={panelForward}>
            →
          </button>
        )}
        {top.kind === "review" && <ReviewHead prKey={top.key} />}
        {top.kind === "code" && <CodeHead prKey={top.key} file={top.file} line={top.line} />}
        {top.kind === "since" && <SinceHead prKey={top.key} of={top.of} />}
        {top.kind === "github" && <GithubHead key={top.url} url={top.url} resumed={keepPlace} />}
        {top.kind === "jira" && <JiraHead key={top.url} url={web?.url ?? null} resumed={keepPlace} />}
        {top.kind === "web" && <WebHead key={top.url} url={top.url} resumed={keepPlace} />}
        {top.kind === "node" && <NodeHead story={top.story} node={top.node} />}
        {top.kind === "plan" && <PlanHead story={top.story} />}
        {top.kind === "local" && <LocalReviewHead target={top.target} />}
        <button
          className="icon"
          title={tabInFront ? "Close the side panel" : withShortcut("close-panel-or-tab", "Close the side panel")}
          onClick={closePanel}
        >
          ×
        </button>
      </div>
      {top.kind === "review" ? (
        <div className="panel-scroll">
          <ReviewPage key={top.key} prKey={top.key} placement="panel" />
        </div>
      ) : top.kind === "node" ? (
        <NodePage key={`${top.story}:${top.node}`} story={top.story} nodeId={top.node} />
      ) : top.kind === "local" ? (
        <div className="panel-scroll">
          <LocalReviewPage key={top.target.worktree} target={top.target} />
        </div>
      ) : top.kind === "plan" ? (
        <div className="panel-scroll">
          <PlanPage key={top.story} story={top.story} />
        </div>
      ) : top.kind === "since" ? (
        <div className="panel-scroll">
          <SinceView prKey={top.key} of={top.of} />
        </div>
      ) : top.kind === "code" ? (
        <div className="panel-scroll">
          <DiffView key={`${top.key}:${top.file}:${top.line}`} prKey={top.key} file={top.file} line={top.line} />
        </div>
      ) : (
        <>
          {top.kind === "jira" && !jiraUrl && (
            <div className="dim small pad">Add your Jira board's URL in Settings to show it here.</div>
          )}
          {top.kind === "github" && signedIn === false && isGithub(top.url) && (
            <div className="panel-signin">
              <span>The panel isn't signed in to GitHub, so private repositories show a 404.</span>
              <button className="primary" onClick={() => void signIn()}>
                Sign in
              </button>
            </div>
          )}
          <div className="panel-body" ref={body}>
            {modals > 0 ? (
              <div className="dim small pad">Hidden while a dialog is open</div>
            ) : (
              // The webview covers this once its page has drawn.
              <div className="panel-loading dim">
                <span className="spinner" /> Loading…
              </div>
            )}
          </div>
        </>
      )}
    </aside>
  );
}

function ReviewHead({ prKey }: { prKey: string }) {
  const pr = useStore((s) => s.p.prs[prKey]);
  return (
    <>
      <span className="panel-url" title={pr?.title}>
        Review · {pr ? `${pr.repo}#${pr.number}` : prKey}
      </span>
      {pr && <button onClick={() => openPanel(pr.url)}>GitHub</button>}
      <button title="Open this review in its own tab" onClick={() => moveReviewToTab(prKey)}>
        Open in tab
      </button>
    </>
  );
}

function SinceHead({ prKey, of }: { prKey: string; of: "approval" | "review" }) {
  const pr = useStore((s) => s.p.prs[prKey]);
  return (
    <>
      <span className="panel-url">
        Since {of === "approval" ? "your approval" : "the review"} · {pr ? `${pr.repo}#${pr.number}` : prKey}
      </span>
      {pr && <button onClick={() => openPanel(`${pr.url}/files`)}>GitHub</button>}
    </>
  );
}

function CodeHead({ prKey, file, line }: { prKey: string; file?: string; line?: number | null }) {
  const pr = useStore((s) => s.p.prs[prKey]);
  const reviewed = useStore((s) => !!s.r.latest[prKey]);
  return (
    <>
      <span className="panel-url" title={pr?.title}>
        Changes · {pr ? `${pr.repo}#${pr.number}` : prKey}
      </span>
      {reviewed && <button onClick={() => openReviewInPanel(prKey)}>Review</button>}
      {pr && <button onClick={() => openPanel(`${pr.url}/files`)}>GitHub</button>}
      <button
        title="Open the changes in their own tab"
        onClick={() => moveToTab({ kind: "code", key: prKey, file, line })}
      >
        Open in tab
      </button>
    </>
  );
}

/**
 * The address of the page a side panel web view is on, as it moves from link to link (sites that move by `pushState`
 * load no page, but their history changes). `resumed`: the web view stays where it was, which may be past `url`.
 */
function useAddress(site: Site, url: string, resumed: boolean) {
  const [current, setCurrent] = useState(url);
  useEffect(() => {
    const read = () =>
      void panelUrl(site).then(
        (u) => u && setCurrent(u),
        () => null,
      );
    const pages = onPanelPage((page) => page.site === site && setCurrent(page.url));
    const moves = onPanelHistory((history) => history.site === site && read());
    if (resumed) read();
    return () => void Promise.all([pages, moves]).then((offs) => offs.forEach((off) => off()));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only where it was when shown
  }, []);
  return current;
}

function GithubHead({ url: opened, resumed }: { url: string; resumed: boolean }) {
  const current = useAddress("github", opened, resumed);
  const url = current.replace(/[?#].*$/, "");
  // The PR this page belongs to, when it has a review, so we can switch to it.
  const reviewed = useStore((s) =>
    Object.values(s.p.prs).find((pr) => {
      const round = s.r.latest[pr.key];
      if (!round) return false;
      const blob = `https://github.com/${pr.owner}/${pr.repo}/blob/${round.meta.sha}/`;
      return url === pr.url || url.startsWith(`${pr.url}/`) || url.startsWith(blob);
    }),
  );
  return (
    <>
      <Address at="panel" url={current} label={current.replace(/^https:\/\/(github\.com\/(?=.))?/, "")} />
      {reviewed && (
        <button title="Show this PR's review" onClick={() => openReviewInPanel(reviewed.key)}>
          Review
        </button>
      )}
      <WebButtons site="github" fallback={opened} />
    </>
  );
}

/** `url` is null without a board in Settings: there's no page then. */
function JiraHead({ url, resumed }: { url: string | null; resumed: boolean }) {
  const current = useAddress("jira", url ?? "", resumed);
  if (!url) return <span className="panel-url">Jira</span>;
  return (
    <>
      <Address at="panel" url={current || url} label="Jira" />
      <WebButtons site="jira" fallback={url} />
    </>
  );
}

function WebHead({ url, resumed }: { url: string; resumed: boolean }) {
  const current = useAddress("web", url, resumed);
  return (
    <>
      <Address at="panel" url={current} />
      <WebButtons site="web" fallback={url} />
    </>
  );
}

/** Reload, move the page into a tab of its own, and open it in the browser. */
function WebButtons({ site, fallback }: { site: Site; fallback: string }) {
  return (
    <>
      <button className="icon" title="Reload" onClick={() => void panelReload(site)}>
        ↻
      </button>
      <button
        title="Move this page into a tab of its own, full width"
        onClick={() => void moveWebToTab(site, fallback)}
      >
        Open in tab
      </button>
      <button
        className="icon"
        title="Open in browser"
        onClick={async () => {
          const current = (await panelUrl(site).catch(() => null)) ?? fallback;
          void openUrl(current);
        }}
      >
        ↗
      </button>
    </>
  );
}

/**
 * Whether the panel's own browser session is signed in to github.com. It is
 * separate from the gh token, so it needs one sign-in, which then persists.
 * Re-checked every few seconds while signed out, to notice the sign-in.
 */
function useSignedIn(visible: boolean) {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  useEffect(() => {
    if (!visible) return;
    let stop = false;
    const check = async () => {
      const v = await panelSignedIn().catch(() => null);
      if (!stop) setSignedIn(v);
    };
    void check();
    const t = setInterval(() => signedIn !== true && void check(), 3000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [visible, signedIn]);
  return signedIn;
}

const isGithub = (url: string) => url.startsWith("https://github.com/");

/** Whether the panel currently shows something about this PR. */
export function panelShowsPr(panel: Runtime["panel"], prKey: string, prUrl: string) {
  const top = panel.stack.at(-1);
  if (!panel.open || !top) return false;
  if (top.kind === "jira" || top.kind === "web" || top.kind === "node" || top.kind === "plan" || top.kind === "local")
    return false;
  return top.kind === "github" ? top.url === prUrl || top.url.startsWith(`${prUrl}/`) : top.key === prKey;
}
