import { createContext, isValidElement, useContext, useState } from "react";
import { matchesFilter, pageOf, placeAnchor, type SettingsSection } from "../lib/settingsList";

/**
 * What's typed in Settings' search, the names of the page and block it's read
 * in, which find everything in them, and how to go to a place. Null inside
 * something shown or hidden as a whole.
 */
export const SettingsFilter = createContext<{
  query: string;
  section: string;
  go?: (place: SettingsSection) => void;
} | null>({ query: "", section: "" });

/** Whether something is being searched for: Settings shows what matches, from every page. */
export const useSearching = () => !!useContext(SettingsFilter)?.query.trim();

/** Whether the search finds something with these words; null when what's around it decides. */
export function useFound(): (...words: (string | null | undefined)[]) => boolean | null {
  const filter = useContext(SettingsFilter);
  return (...words) => filter && matchesFilter(filter.query, [filter.section, ...words]);
}

/**
 * What an element filtered by `found` needs. It's hidden rather than taken
 * out, so text being typed is still saved. `found` is what the CSS looks for,
 * to leave out pages and blocks with nothing to show.
 */
export const foundProps = (found: boolean | null, className = "") => ({
  hidden: found === false,
  className: `${className} ${found ? "found" : ""}`.trim(),
});

/** A card of settings on a page, with a name when the page has several, found with everything in it. */
export function Block({
  title,
  place,
  className = "",
  children,
}: {
  title?: string;
  /** What `open-settings` finds here. */
  place?: SettingsSection;
  className?: string;
  children: React.ReactNode;
}) {
  const filter = useContext(SettingsFilter);
  return (
    <div id={place && placeAnchor(place)} className="settings-block">
      {title && <h2>{title}</h2>}
      <div className={`settings-card ${className}`.trim()}>
        <SettingsFilter value={filter && { ...filter, section: `${filter.section} ${title ?? ""}` }}>
          {children}
        </SettingsFilter>
      </div>
    </div>
  );
}

/** What's too big for the search's results: a line there that goes to it. It stays mounted meanwhile. */
export function OnItsPage({
  title,
  help,
  words,
  place,
  children,
}: {
  title: string;
  help?: string;
  words: string;
  place: SettingsSection;
  children: React.ReactNode;
}) {
  const go = useContext(SettingsFilter)?.go;
  const searching = useSearching();
  const found = useFound()(title, help, words);
  return (
    <>
      {searching && (
        <div {...foundProps(found, "setting")}>
          <div className="setting-text">
            <div className="setting-title">{title}</div>
            <div className="setting-help">{help ?? `In ${pageOf(place).title}`}</div>
          </div>
          <div className="setting-control">
            <button aria-label={`Go to ${title}`} onClick={() => go?.(place)}>
              Go there
            </button>
          </div>
        </div>
      )}
      <div {...foundProps(!searching, "settings-whole")}>
        <SettingsFilter value={null}>{children}</SettingsFilter>
      </div>
    </>
  );
}

/** The text in what's rendered, to filter by. */
function textOf(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  if (isValidElement<{ children?: React.ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

/** One setting: its name and a line of help, with the control beside them (or below, when wide). */
export function Row({
  title,
  help,
  more,
  wide,
  path,
  children,
}: {
  title: string;
  help?: React.ReactNode;
  /** The rest of a long help, shown on demand. */
  more?: string;
  wide?: boolean;
  /** A field for a path or an address: wide, and beside the name when there's room. */
  path?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const found = useFound()(title, textOf(help), more);
  return (
    <div {...foundProps(found, `setting ${path ? "wide path" : wide ? "wide" : ""}`)}>
      <div className="setting-text">
        <div className="setting-title">{title}</div>
        {help && (
          <div className="setting-help">
            {help}
            {more && (
              <>
                {open && ` ${more}`}{" "}
                <button
                  className="setting-more"
                  aria-expanded={open}
                  aria-label={`${open ? "Less" : "More"} about ${title}`}
                  onClick={() => setOpen(!open)}
                >
                  {open ? "Less" : "More"}
                </button>
              </>
            )}
          </div>
        )}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  );
}
