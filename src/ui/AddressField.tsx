import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAssistantOpen } from "../assistant/ui/open";
import { closeAddress, editAddress, openAddress } from "../lib/app";
import { withShortcut } from "../lib/runActions";
import { setRuntime, useStore } from "../lib/store";
import { type AddressAt, addressUrl } from "../lib/webAddress";

/** Focus a field and select what's in it, each time `asked` changes (⌘L again selects it all again). */
function useFocus(asked: number | undefined) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let live = true;
    // From a web page, the keyboard is in that page's webview: bring it here first.
    void getCurrentWebview()
      .setFocus()
      .catch(() => null)
      .then(() => {
        if (!live) return;
        input.current?.focus({ preventScroll: true });
        input.current?.select();
      });
    return () => {
      live = false;
    };
  }, [asked]);
  return input;
}

/**
 * The address of a web page, in the side panel's head or a browser tab's bar. A click or ⌘L edits it: ⏎ goes there in
 * the same view, ⌘⏎ in a new tab; Escape or leaving it puts it back. `label`: shown instead while it isn't edited.
 */
export function Address({ at, url, label }: { at: AddressAt; url: string; label?: string }) {
  const editing = useStore((s) => s.r.address?.at === at);
  useEffect(() => () => closeAddress(at), [at]);
  if (editing) return <AddressInput at={at} url={url} />;
  return (
    <button
      className="panel-url"
      title={`${url}\n${withShortcut("open-location", "Click to edit")}`}
      onClick={() => editAddress(at)}
    >
      {label ?? url.replace(/^https?:\/\//, "")}
    </button>
  );
}

function AddressInput({ at, url }: { at: AddressAt; url: string }) {
  const [text, setText] = useState(url);
  const input = useFocus(useStore((s) => s.r.address?.asked));
  return (
    <input
      ref={input}
      className="panel-url-input"
      aria-label="Address"
      spellCheck={false}
      autoCorrect="off"
      autoCapitalize="off"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => closeAddress(at)}
      onKeyDown={(e) => {
        // Keep the app's shortcuts (on window) from seeing the typing.
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape") closeAddress(at);
        const to = e.key === "Enter" && addressUrl(text);
        if (to) openAddress(to, e.metaKey ? "new-tab" : at);
      }}
    />
  );
}

/** ⌘L with no web page in front, and "New web page": an address field over any screen, in the assistant bar's style. */
export function AddressField() {
  const open = useStore((s) => s.r.address?.at === "field");
  return open ? <OpenAddressField /> : null;
}

function OpenAddressField() {
  const [text, setText] = useState("");
  const input = useFocus(useStore((s) => s.r.address?.asked));
  const before = useRef<Element | null>(null);
  const assistant = useAssistantOpen();

  useLayoutEffect(() => {
    before.current = document.activeElement;
    // Native web views (side panel pages, browser tabs) would cover it.
    setRuntime((r) => ({ ...r, modals: r.modals + 1 }));
    return () => setRuntime((r) => ({ ...r, modals: r.modals - 1 }));
  }, []);

  // ⌘K opens the assistant in the same place.
  useEffect(() => {
    if (assistant) closeAddress("field");
  }, [assistant]);

  const cancel = () => {
    closeAddress("field");
    if (before.current instanceof HTMLElement && before.current.isConnected)
      before.current.focus({ preventScroll: true });
  };

  return createPortal(
    <div className="address-root">
      <div className="address-scrim" onMouseDown={cancel} />
      <section className="address-field" role="dialog" aria-label="Open a web page">
        <input
          ref={input}
          aria-label="Address"
          placeholder="Address, or a Google search"
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // Keep the app's shortcuts (on window) from seeing the typing.
            e.stopPropagation();
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") cancel();
            const to = e.key === "Enter" && addressUrl(text);
            if (to) openAddress(to, e.metaKey ? "new-tab" : "field");
          }}
        />
        <div className="address-foot">
          <span>
            <kbd>⏎</kbd> side panel
          </span>
          <span>
            <kbd>⌘⏎</kbd> new tab
          </span>
          <span>
            <kbd>esc</kbd> close
          </span>
        </div>
      </section>
    </div>,
    document.body,
  );
}
