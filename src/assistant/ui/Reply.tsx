/**
 * Claude's reply as markdown. While it streams, words are revealed at an even
 * pace (Claude Code sends text in bursts), each fading in, with an amber caret
 * after the last one.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { MdLink, useTicketLinks } from "../../ui/common";

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

const NO_SPLIT = new Set(["code", "pre"]);

/**
 * Splits text into one span per word (with its trailing space), so React keeps
 * the words already shown and only new ones mount and fade in; and puts the
 * caret after the last one. The caret is an `i`, so it doesn't shift the
 * spans' keys (react-markdown keys elements by tag and position).
 */
export function rehypeStreaming(caret: boolean) {
  return () => (tree: HastNode) => {
    const walk = (node: HastNode) => {
      if (!node.children || (node.type === "element" && NO_SPLIT.has(node.tagName ?? ""))) return;
      node.children = node.children.flatMap((child): HastNode[] => {
        // Whitespace between blocks (and list items) stays text.
        if (child.type !== "text" || !child.value?.trim()) {
          walk(child);
          return [child];
        }
        return (child.value.match(/\s*\S+\s*|\s+/g) ?? []).map((w) => ({
          type: "element",
          tagName: "span",
          properties: { className: ["w"] },
          children: [{ type: "text", value: w }],
        }));
      });
    };
    walk(tree);
    if (!caret) return;
    // The caret goes inside the last block that holds text.
    let host: HastNode = tree;
    for (;;) {
      const last = [...(host.children ?? [])].reverse().find((c) => c.type === "element");
      if (!last || last.tagName === "span" || NO_SPLIT.has(last.tagName ?? "")) break;
      host = last;
    }
    host.children = [
      ...(host.children ?? []),
      { type: "element", tagName: "i", properties: { className: ["caret"] }, children: [] },
    ];
  };
}

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/**
 * How much of `text` to show: all of it for a finished reply; while streaming,
 * a frontier that moves forward word by word, faster the further behind it is.
 */
function useReveal(text: string, streaming: boolean): number {
  // A reply that was already finished when first shown appears whole.
  const animate = useRef(streaming);
  const [shown, setShown] = useState(() => (streaming ? 0 : text.length));
  const target = useRef(text.length);
  const done = useRef(!streaming);
  const latest = useRef(text);
  latest.current = text;
  // The frontier stops at a word's end while more may come.
  target.current = streaming ? Math.max(0, text.search(/\S*$/)) : text.length;
  done.current = !streaming;

  useEffect(() => {
    if (!animate.current) return;
    if (reducedMotion()) {
      setShown(target.current);
      return;
    }
    let raf = 0;
    let last = performance.now();
    let at = 0;
    const frame = (now: number) => {
      const dt = Math.min(64, now - last);
      last = now;
      const behind = target.current - at;
      if (behind > 0) {
        // About 60 characters a second, or catch up within ~0.4s when far behind.
        at = Math.min(target.current, at + Math.max(0.06 * dt, (behind * dt) / 400));
        const end = latest.current.indexOf(" ", Math.floor(at));
        setShown(Math.min(target.current, end < 0 ? target.current : end + 1));
      } else if (done.current) return stopWatching();
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    // A hidden window gets no frames: then what has arrived shows at once.
    const watch = setInterval(() => {
      if (performance.now() - last < 250) return;
      at = target.current;
      setShown(at);
      if (done.current) stopWatching();
    }, 250);
    const stopWatching = () => clearInterval(watch);
    return () => {
      cancelAnimationFrame(raf);
      stopWatching();
    };
    // The loop runs once per reply, reading the text through refs.
  }, []);

  return animate.current ? shown : text.length;
}

/** Tables, strikethrough and task lists, as Claude writes them (and Claude Code's `/context`). */
const GFM = [remarkGfm];

export function Reply({ text, streaming }: { text: string; streaming: boolean }) {
  const shown = useReveal(text, streaming);
  const revealing = streaming || shown < text.length;
  const tickets = useTicketLinks();
  // Tickets first: streaming splits the text into words.
  const plugins = useMemo(() => (revealing ? [tickets, rehypeStreaming(true)] : [tickets]), [revealing, tickets]);
  return (
    <div className={`asst-reply${revealing ? " streaming" : ""}`}>
      <Markdown remarkPlugins={GFM} rehypePlugins={plugins} components={{ a: MdLink }}>
        {revealing ? text.slice(0, shown) : text}
      </Markdown>
      {revealing && !text.slice(0, shown).trim() && <i className="caret" />}
    </div>
  );
}
