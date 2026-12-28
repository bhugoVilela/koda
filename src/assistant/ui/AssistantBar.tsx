/**
 * The assistant's bar: ⌘K over any screen, a Spotlight-like input that grows
 * down into the conversation. It renders only the conversation model
 * (model.ts) and drives the one `Assistant` (pipe.ts); see README.md in the
 * folder above.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { setRuntime, useStore } from "../../lib/store";
import { listenFileDrops } from "../../ui/fileDrop";
import type { Assistant } from "../assistant";
import { emptyConversation, pending, type Conversation, type ImageAttachment } from "../model";
import { runAction, tooltip, withShortcut } from "../../lib/runActions";
import { Shortcut } from "../../ui/common";
import { appAssistant, chooseModel, nativeFiles } from "../pipe";
import type { Answer } from "../protocol";
import {
  markUnread,
  setAssistantOpen,
  takeFreshRequest,
  useAssistantOpen,
  useAssistantUnread,
  useFreshRequests,
} from "./open";
import { useDraftAttachments } from "./attach";
import { DraftChips, ImageView } from "./Attachments";
import { currentModel, findCommand, isChosen, matchCommands, matchModels, parseSlash } from "./commands";
import { editWith, shellKey } from "./keys";
import { answerNow, answerWith, questionKey, reopen, startDraft, toggle, type QuestionDraft } from "./questions";
import { SlashMenu, type Menu } from "./SlashMenu";
import { ExchangeView, Mascot, type Asking } from "./Thread";
import { exchanges, hasNews, quietLine, SUGGESTIONS } from "./view";
import "./bar.css";

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** How long closing takes (bar.css), before the bar is hidden. */
const CLOSE_MS = 160;
/** The input grows with its lines up to this many, then scrolls inside. */
const INPUT_LINES = 8;
const INPUT_LINE_PX = 24;
/** The thread's fade when starting fresh. */
const FRESH_MS = 200;

/**
 * The app's assistant and its conversation. It's opened when the app starts:
 * that only reads the kept session's transcript (Claude starts with the first
 * message), and the bar then opens on the conversation, not on an empty state
 * that the history replaces a moment later.
 */
function useConversation() {
  const [assistant, setAssistant] = useState<Assistant | null>(null);
  const [conversation, setConversation] = useState<Conversation>(() => emptyConversation());
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (assistant) return;
    let live = true;
    appAssistant()
      .then((a) => {
        if (!live) return;
        setAssistant(a);
        setConversation(a.conversation);
      })
      .catch((e) => live && setError(`Couldn't open the assistant: ${e instanceof Error ? e.message : String(e)}`));
    return () => {
      live = false;
    };
  }, [assistant]);
  useEffect(() => {
    if (!assistant) return;
    let before = assistant.conversation;
    return assistant.subscribe((next) => {
      // A reply or a plan's message while the bar is closed: a dot on the mascot.
      if (hasNews(before, next)) markUnread();
      before = next;
      setConversation(next);
    });
  }, [assistant]);
  return { assistant, conversation, error };
}

/**
 * The panel's height follows its content on a spring, driven every frame, so
 * a new line never restarts an animation; until it reaches its maximum the
 * thread doesn't scroll, so what's shown stays put and the panel unrolls to
 * reveal more. Past it, the thread follows the bottom unless the user scrolled
 * up. (A CSS height transition fights the scrolling and makes content jump.)
 *
 * The part on top (the input, the `/` menu) unrolls on the same spring: when
 * the input gains a line, what's under it slides down with the panel's edge.
 */
function usePanelMotion(open: boolean, working: boolean) {
  const panel = useRef<HTMLElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const foot = useRef<HTMLDivElement>(null);
  const m = useRef({
    cur: 0,
    target: 0,
    top: 0,
    topTarget: 0,
    full: false,
    loop: 0,
    last: 0,
    stick: true,
    following: 0,
  });
  const [jump, setJump] = useState(false);
  const workingRef = useRef(working);
  workingRef.current = working;

  const atBottom = () => {
    const s = scroller.current;
    return !s || s.scrollHeight - s.scrollTop - s.clientHeight < 24;
  };
  const updateJump = useCallback(() => setJump(!m.current.stick && workingRef.current), []);

  const follow = useCallback(() => {
    const s = m.current;
    // While the panel still grows, content stays put: following starts when it's full size.
    if (!s.full || s.following || s.loop) return;
    const step = () => {
      const el = scroller.current;
      if (!el) return void (s.following = 0);
      const target = el.scrollHeight - el.clientHeight;
      const d = target - el.scrollTop;
      if (!s.stick || Math.abs(d) < 0.5) {
        if (s.stick) el.scrollTop = target;
        s.following = 0;
        return;
      }
      el.scrollTop += reducedMotion() ? d : Math.max(1, d * 0.22);
      s.following = requestAnimationFrame(step);
    };
    s.following = requestAnimationFrame(step);
  }, []);

  const fit = useCallback(
    (instant = false) => {
      const s = m.current;
      const p = panel.current;
      if (!p || !top.current || !composer.current || !content.current) return;
      const show = () => {
        const el = scroller.current;
        const before = el?.clientHeight ?? 0;
        p.style.height = `${s.cur.toFixed(2)}px`;
        if (top.current) top.current.style.height = `${s.top.toFixed(2)}px`;
        // The input took room from a full thread: its last lines stay in view.
        const lost = el ? before - el.clientHeight : 0;
        if (el && s.full && s.stick && lost > 0) el.scrollTop += lost;
      };
      const max = Math.round(window.innerHeight * 0.84 - 60);
      // The thread's padding (14 + 6), the divider, and the footer.
      s.topTarget = composer.current.offsetHeight;
      const natural = s.topTarget + content.current.offsetHeight + 20 + 1 + (foot.current?.offsetHeight ?? 0);
      s.target = Math.min(max, natural);
      s.full = natural > max;
      if (!s.full && scroller.current) scroller.current.scrollTop = 0;
      if (instant || !open || reducedMotion() || !s.cur) {
        cancelAnimationFrame(s.loop);
        s.loop = 0;
        s.cur = s.target;
        s.top = s.topTarget;
        show();
        if (s.full && s.stick) follow();
        return;
      }
      if (s.loop) return;
      s.last = performance.now();
      const spring = (now: number) => {
        const dt = Math.min(48, now - s.last);
        s.last = now;
        // About 63% of the gap closes every 70ms: critically damped, no overshoot.
        const k = 1 - Math.exp(-dt / 70);
        const d = s.target - s.cur;
        const dTop = s.topTarget - s.top;
        if (Math.abs(d) < 0.5 && Math.abs(dTop) < 0.5) {
          s.cur = s.target;
          s.top = s.topTarget;
          show();
          s.loop = 0;
          if (s.full && s.stick) follow();
          return;
        }
        s.cur += d * k;
        s.top += dTop * k;
        show();
        if (!s.full && scroller.current) scroller.current.scrollTop = 0;
        s.loop = requestAnimationFrame(spring);
      };
      s.loop = requestAnimationFrame(spring);
    },
    [open, follow],
  );

  useEffect(() => {
    const observer = new ResizeObserver(() => {
      fit();
      if (m.current.stick) follow();
    });
    if (content.current) observer.observe(content.current);
    if (composer.current) observer.observe(composer.current);
    const onResize = () => fit(true);
    window.addEventListener("resize", onResize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, [fit, follow]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = () =>
      requestAnimationFrame(() => {
        m.current.stick = atBottom();
        updateJump();
      });
    const onScroll = () => {
      if (m.current.following || m.current.loop) return;
      m.current.stick = atBottom();
      updateJump();
    };
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("scroll", onScroll);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("scroll", onScroll);
    };
  }, [updateJump]);

  useEffect(updateJump, [working, updateJump]);

  /** Back to the bottom, following it. */
  const toLatest = useCallback(() => {
    m.current.stick = true;
    updateJump();
    follow();
  }, [follow, updateJump]);

  /** On opening: the right height at once, at the bottom. */
  const settle = useCallback(() => {
    m.current.stick = true;
    fit(true);
    if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
    updateJump();
  }, [fit, updateJump]);

  /** Stop following, keeping what's on screen where it is while earlier content is added above. */
  const keepPlace = useCallback(() => {
    m.current.stick = false;
    const el = scroller.current;
    const before = el ? el.scrollHeight - el.scrollTop : 0;
    return () => {
      fit();
      if (el) el.scrollTop = el.scrollHeight - before;
    };
  }, [fit]);

  return { panel, top, composer, scroller, content, foot, jump, toLatest, settle, keepPlace };
}

export function AssistantBar() {
  const open = useAssistantOpen();
  const freshRequests = useFreshRequests();
  const [closing, setClosing] = useState(false);
  const { assistant, conversation: kept, error } = useConversation();
  // Starting fresh: the thread fades out, or, when the bar opens for it, the old conversation never shows.
  const [clearing, setClearing] = useState<"fade" | "now" | null>(null);
  const conversation = useMemo(
    () => (clearing === "now" ? emptyConversation(null, kept.claude) : kept),
    [clearing, kept],
  );
  const all = useMemo(() => exchanges(conversation.items), [conversation.items]);
  const working = conversation.status === "working";
  const waiting = pending(conversation);
  // What ⏎ and the input answer: the one that waits first.
  const first = waiting[0];
  const asked = first?.kind === "question" ? first : null;
  const [questionDraft, setQuestionDraft] = useState<QuestionDraft | null>(null);
  const question = asked ? (questionDraft?.id === asked.id ? questionDraft : startDraft(asked)) : null;
  const motion = usePanelMotion(open, working);
  const input = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState("");
  // Opening shows the last exchange: those before it fold behind "Show N earlier".
  const [foldBefore, setFoldBefore] = useState(0);
  // Exchanges there when the bar opened; later ones animate in.
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  const restoreFocus = useRef<Element | null>(null);
  const loaded = useRef(false);
  const attachments = useDraftAttachments();
  const root = useRef<HTMLDivElement>(null);
  const [dropping, setDropping] = useState(false);
  const [viewing, setViewing] = useState<ImageAttachment | null>(null);
  const chosenModel = useStore((s) => s.p.settings.assistantModel);

  // The `/` menu: Claude Code's commands that make sense here, and the models after `/model `.
  const slash = parseSlash(draft);
  /** The draft the menu was dismissed for (esc): it stays closed until the draft changes. */
  const [menuOff, setMenuOff] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const models = conversation.claude.models;
  const menu = useMemo((): Menu | null => {
    if (!slash || menuOff === draft) return null;
    const available = conversation.claude.commands;
    const exact = findCommand(slash.name, available);
    if (slash.spaced) {
      if (exact?.kind === "model") return { mode: "models", items: matchModels(slash.args, models) };
      return exact ? { mode: "commands", items: [exact] } : { mode: "none", name: slash.name };
    }
    const items = matchCommands(slash.name, available);
    return items.length ? { mode: "commands", items } : { mode: "none", name: slash.name };
    // slash is derived from draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, menuOff, conversation.claude, models]);
  const menuKey = menu ? `${menu.mode}:${menu.mode === "none" ? menu.name : menu.items.length}` : "";
  useEffect(() => {
    // A new list: the model chosen now, or the first.
    if (menu?.mode === "models")
      setSelected(
        Math.max(
          0,
          menu.items.findIndex((m) => isChosen(m, chosenModel)),
        ),
      );
    else setSelected(0);
    // Only when the list changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuKey]);
  const menuOpen = useRef(false);
  menuOpen.current = !!menu;

  // Opening and closing.
  useLayoutEffect(() => {
    if (open) {
      restoreFocus.current = document.activeElement;
      setClosing(false);
      setFoldBefore(Math.max(0, all.length - 1));
      setSeen(new Set(all.map((e) => e.id)));
      // Native web views (side panel pages, browser tabs) would cover the bar.
      setRuntime((r) => ({ ...r, modals: r.modals + 1 }));
      return () => setRuntime((r) => ({ ...r, modals: r.modals - 1 }));
    }
    // all is read at the moment it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // The conversation loads after the first open: fold it then.
  useLayoutEffect(() => {
    if (!assistant || loaded.current) return;
    loaded.current = true;
    const ex = exchanges(assistant.conversation.items);
    setFoldBefore(Math.max(0, ex.length - 1));
    setSeen(new Set(ex.map((e) => e.id)));
  }, [assistant]);

  useLayoutEffect(() => {
    if (!open) return;
    motion.settle();
    const raf = requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(raf);
    // On open, and once the conversation is there.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, assistant]);

  const close = useCallback(() => {
    if (!open) return;
    setClosing(true);
    setAssistantOpen(false);
    const back = restoreFocus.current;
    if (back instanceof HTMLElement && back.isConnected) back.focus({ preventScroll: true });
    else input.current?.blur();
  }, [open]);

  useEffect(() => {
    if (!closing) return;
    const t = setTimeout(() => setClosing(false), CLOSE_MS + 40);
    return () => clearTimeout(t);
  }, [closing]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      // An image looked at full size goes first, then the `/` menu.
      if (viewing) setViewing(null);
      else if (menuOpen.current) setMenuOff(input.current?.value ?? null);
      else close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, close, viewing]);

  useEffect(() => {
    if (!open) setViewing(null);
  }, [open]);

  // Files dropped anywhere while the bar is open are attached (its scrim covers the window).
  const { addPaths, addImages } = attachments;
  useEffect(() => {
    const el = root.current;
    if (!open || !el) return;
    const stop = listenFileDrops(el, setDropping, (paths) => {
      void addPaths(paths);
      input.current?.focus({ preventScroll: true });
    });
    return () => {
      stop();
      setDropping(false);
    };
  }, [open, addPaths]);

  /** `how`: fade the thread out first, or (it isn't on screen yet) show the new conversation at once. */
  const startFresh = useCallback(
    async (how: "fade" | "now" = "fade") => {
      if (!assistant || clearing) return;
      const reset = () => {
        setFoldBefore(0);
        setSeen(new Set());
        setDraft("");
        attachments.clear();
      };
      setClearing(how);
      try {
        if (how === "now") {
          // Before the wait: what's typed from here is for the new conversation.
          reset();
          await assistant.startFresh();
        } else {
          await new Promise((r) => setTimeout(r, reducedMotion() ? 0 : FRESH_MS));
          await assistant.startFresh();
          reset();
        }
      } finally {
        setClearing(null);
      }
      input.current?.focus({ preventScroll: true });
    },
    // attachments.clear is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [assistant, clearing],
  );

  // ⌘⇧K. Asked before the conversation has loaded, it waits for it. Before the
  // paint, and after the effects that open the bar, whose fold it replaces.
  const onScreen = useRef(false);
  useLayoutEffect(() => {
    if (assistant && takeFreshRequest()) void startFresh(onScreen.current ? "fade" : "now");
    onScreen.current = open && !!assistant;
    // Only a new request starts fresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [freshRequests, open, assistant]);

  // The height it opened with was the old conversation's.
  useLayoutEffect(() => {
    if (clearing === "now") motion.settle();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clearing]);

  const answer = useCallback(
    (id: string, a: Answer) => {
      void assistant?.answer(id, a);
      input.current?.focus({ preventScroll: true });
    },
    [assistant],
  );

  /** Answer the card's current question; its last one sends them all. */
  const answerCurrent = (text: string | null) => {
    if (!assistant || !asked || !question || !text) return;
    const { draft: next, done } = answerWith(question, text);
    setQuestionDraft(next);
    if (done) void assistant.answerQuestion(asked.id, done);
    input.current?.focus({ preventScroll: true });
  };
  const asking: Asking = {
    draft: question,
    actions: {
      onPick: (i) => answerCurrent(asked?.questions[question?.at ?? 0].options[i]?.label ?? null),
      onToggle: (i) => question && setQuestionDraft(toggle(question, i)),
      onConfirm: () => asked && question && answerCurrent(answerNow(question, asked)),
      onReopen: (i) => question && setQuestionDraft(reopen(question, i)),
      onSkip: () => {
        if (asked) void assistant?.answerQuestion(asked.id, null);
        input.current?.focus({ preventScroll: true });
      },
    },
  };

  const attached = attachments.drafts.length > 0;
  const canSend = (text: string) => !!assistant && !clearing && (!!text.trim() || attached) && !attachments.loading;

  /** `typed`: the user's own words, not a suggestion they clicked. */
  const send = (text: string, typed = true) => {
    if (!assistant || !canSend(text)) return;
    // What's typed answers a question. An answer is only text: with something attached, it goes as a message.
    if (asked && question && !attached) {
      setDraft("");
      motion.toLatest();
      return answerCurrent(answerNow(question, asked, text));
    }
    // Typing instead of answering says no to what's asked, and tells Claude why.
    if (waiting.length) {
      for (const p of waiting)
        void (p.kind === "question" ? assistant.answerQuestion(p.id, null) : assistant.answer(p.id, "deny"));
    } else if (working) return;
    const files = attachments.ready;
    setDraft("");
    attachments.clear();
    motion.toLatest();
    void assistant.send(text, files, { typed });
  };

  /** Run the menu's item at `index`: a command, or a model to switch to. */
  const pick = (index: number) => {
    if (!menu || menu.mode === "none" || !assistant) return;
    if (menu.mode === "models") {
      const m = menu.items[index];
      if (!m) return;
      setDraft("");
      void chooseModel(m.value);
      return;
    }
    const c = menu.items[index];
    if (!c) return;
    const args = slash && findCommand(slash.name, conversation.claude.commands) === c ? slash.args : "";
    if (c.kind === "model") {
      const match = args ? matchModels(args, models) : [];
      if (args && match.length === 1) {
        setDraft("");
        void chooseModel(match[0].value);
      } else setDraft(`/model ${args}`);
      return;
    }
    if (c.kind === "fresh") {
      setDraft("");
      void startFresh();
      return;
    }
    // Claude Code's own commands run between turns.
    if (working || clearing) return;
    setDraft("");
    motion.toLatest();
    void assistant.command(c.name, args);
  };

  /**
   * Ctrl-L, as in a terminal: the thread folds behind "Show N earlier", the
   * conversation stays. The exchange in progress stays in view, so a prompt
   * that ⏎ would allow is never out of sight.
   */
  const clearView = () => {
    const n = working || waiting.length ? all.length - 1 : all.length;
    if (n <= foldBefore) return;
    setFoldBefore(n);
    // Unfolded later, they're not new.
    setSeen((before) => new Set([...before, ...all.slice(0, n).map((x) => x.id)]));
    motion.toLatest();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const shell = e.nativeEvent.isComposing ? null : shellKey(e);
    if (shell) {
      e.preventDefault();
      if (shell === "clear") return clearView();
      editWith(shell, e.currentTarget);
      return;
    }
    if (menu && menu.mode !== "none" && !e.nativeEvent.isComposing) {
      const n = menu.items.length;
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n) {
        e.preventDefault();
        setSelected((i) => (i + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
        return;
      }
      if (e.key === "Tab" && menu.mode === "commands" && n) {
        e.preventDefault();
        const c = menu.items[selected];
        setDraft(c.kind === "model" ? "/model " : `/${c.name}${c.hint ? " " : ""}`);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        pick(selected);
        return;
      }
    }
    if (asked && question && !draft && !e.nativeEvent.isComposing) {
      const next = questionKey(question, asked, e);
      if (next) {
        e.preventDefault();
        setQuestionDraft(next);
        return;
      }
    }
    // Backspace at the start of the box takes off the last attachment.
    if (e.key === "Backspace" && attached) {
      const el = e.currentTarget;
      if (el.selectionStart === 0 && el.selectionEnd === 0) {
        e.preventDefault();
        attachments.remove(attachments.drafts[attachments.drafts.length - 1].id);
      }
      return;
    }
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (first && !draft.trim() && !attached) {
      if (asked && question) return answerCurrent(answerNow(question, asked));
      return answer(first.id, "allow");
    }
    send(draft);
  };

  /**
   * Files copied in Finder are attached by their paths, read natively (the
   * page gets only their names); an image with no file (a screenshot) as an
   * image. Text pastes as text, also when an app puts a picture of it beside
   * it (a spreadsheet's cells).
   */
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const data = e.clipboardData;
    const files = Array.from(data.files);
    if (!files.length && !data.types.includes("Files")) return;
    e.preventDefault();
    const text = data.getData("text/plain");
    const el = e.currentTarget;
    void (async () => {
      const paths = await nativeFiles.clipboard().catch(() => [] as string[]);
      if (paths.length) return addPaths(paths);
      if (text) {
        el.focus({ preventScroll: true });
        // As typed: the box's undo keeps it.
        document.execCommand("insertText", false, text);
        return;
      }
      addImages(files);
    })();
  };

  // The box wraps and grows with what's typed or pasted; past its last line it scrolls.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    const atEnd = el.selectionEnd === el.value.length;
    const scrolled = el.scrollTop;
    el.style.height = "auto";
    el.style.height = `${Math.max(INPUT_LINE_PX, Math.min(INPUT_LINES * INPUT_LINE_PX, el.scrollHeight))}px`;
    // Measuring loses its place: back to it, or to the end when that's where the caret is.
    el.scrollTop = atEnd ? el.scrollHeight : scrolled;
  }, [draft]);

  const shown = foldBefore > 0 ? all.slice(foldBefore) : all;
  const placeholder = asked
    ? "↑↓ and ⏎ to pick, or type your own answer"
    : first
      ? "⏎ to allow, or type to say something else"
      : working
        ? "Claude is working…"
        : "Ask, or tell Koda what to do…";
  const quiet = quietLine(conversation);
  const model = currentModel(conversation, chosenModel);

  /** The footer's model: opens the model list in the menu. */
  const openModels = () => {
    setMenuOff(null);
    setDraft("/model ");
    input.current?.focus({ preventScroll: true });
  };

  const unfold = () => {
    const after = motion.keepPlace();
    setFoldBefore(0);
    requestAnimationFrame(after);
  };

  return createPortal(
    <div className={`asst-root${open ? " open" : ""}${closing ? " closing" : ""}`} ref={root}>
      <div className="asst-scrim" onMouseDown={close} />
      <section
        className={`asst-bar${working ? " working" : ""}${dropping ? " dropping" : ""}`}
        ref={motion.panel}
        role="dialog"
        aria-label="Koda assistant"
        aria-hidden={!open}
      >
        <div className="asst-top" ref={motion.top}>
          <div className="asst-top-in" ref={motion.composer}>
            <div className="asst-composer">
              <Mascot width={20} />
              <div className="asst-field">
                <DraftChips drafts={attachments.drafts} notice={attachments.notice} onRemove={attachments.remove} />
                <textarea
                  ref={input}
                  rows={1}
                  value={draft}
                  placeholder={dropping ? "Drop to attach" : placeholder}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={onKeyDown}
                  onPaste={onPaste}
                  spellCheck={false}
                />
              </div>
              {working && !draft.trim() && !attached ? (
                <button className="asst-send stop" title="Stop" onClick={() => void assistant?.interrupt()}>
                  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                    <rect width="10" height="10" rx="2" fill="currentColor" />
                  </svg>
                </button>
              ) : (
                <button
                  className="asst-send"
                  title="Send (⏎)"
                  disabled={menu && menu.mode !== "none" ? false : !canSend(draft) || (working && !waiting.length)}
                  onClick={() => (menu && menu.mode !== "none" ? pick(selected) : send(draft))}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
                  </svg>
                </button>
              )}
            </div>
            {menu && (
              <SlashMenu
                menu={menu}
                selected={selected}
                busy={working}
                chosenModel={chosenModel}
                onPick={pick}
                onHover={setSelected}
              />
            )}
          </div>
        </div>
        <div className="asst-divider" />
        <div className="asst-thread-wrap">
          <div className="asst-thread" ref={motion.scroller}>
            <div className={`asst-content${clearing === "fade" ? " fading" : ""}`} ref={motion.content}>
              {foldBefore > 0 && (
                <button className="asst-ghost asst-earlier" onClick={unfold}>
                  Show {foldBefore} earlier exchange{foldBefore > 1 ? "s" : ""}
                </button>
              )}
              {shown.map((ex) => (
                <ExchangeView
                  key={ex.id}
                  exchange={ex}
                  live={!seen.has(ex.id)}
                  models={models}
                  onAnswer={answer}
                  question={asking}
                  onView={setViewing}
                />
              ))}
              {quiet && <div className="asst-thinking">{quiet}</div>}
              {error && <div className="asst-error">{error}</div>}
              {assistant && !all.length && (
                <div className="asst-empty">
                  <div className="hello">
                    What can I do? I can act for you, look things up across your plans, and message planners.
                  </div>
                  <div className="suggest">
                    {SUGGESTIONS.map((s) => (
                      <button key={s} onClick={() => send(s, false)}>
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
          <button className={`asst-jump${motion.jump ? " show" : ""}`} onClick={motion.toLatest}>
            ↓ Latest
          </button>
        </div>
        <div className="asst-foot" ref={motion.foot}>
          <span>
            <kbd>⏎</kbd> send
          </span>
          <span>
            <kbd>⇧⏎</kbd> new line
          </span>
          <span>
            <kbd>esc</kbd> close
          </span>
          <span>
            <kbd>/</kbd> commands
          </span>
          <span className="grow" />
          <button
            className="asst-ghost asst-model"
            title={`The model${model.isDefault ? ", Claude Code's default" : ""}: /model to change it`}
            onClick={openModels}
          >
            {model.name}
            <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
              <path d="M1.5 3 4 5.5 6.5 3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
          </button>
          <button className="asst-ghost" title={tooltip("assistant-start-fresh")} onClick={() => void startFresh()}>
            Start fresh <Shortcut of="assistant-start-fresh" />
          </button>
        </div>
      </section>
      {viewing && <ImageView image={viewing} onClose={() => setViewing(null)} />}
    </div>,
    document.body,
  );
}

/** The title bar's way in: the mascot and its shortcut. */
export function AssistantButton() {
  const open = useAssistantOpen();
  const unread = useAssistantUnread();
  return (
    <button
      className={`bar-button asst-button${open ? " on" : ""}`}
      title={
        unread
          ? withShortcut("toggle-assistant", "Something new came while the assistant was closed")
          : tooltip("toggle-assistant")
      }
      aria-label={unread ? "Assistant, something new" : "Assistant"}
      aria-pressed={open}
      onClick={() => runAction("toggle-assistant")}
    >
      <span className="asst-button-mascot">
        <Mascot width={16} />
        {unread && <span className="asst-dot" />}
      </span>
      <Shortcut of="toggle-assistant" />
    </button>
  );
}
