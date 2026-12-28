import { useState } from "react";
import { checkSetup } from "../lib/app";
import { claudeNotice } from "../lib/claudeCode";
import { setupShows } from "../lib/setup";
import { BOARD_TAB, MINE_TAB, useStore } from "../lib/store";
import { WithCode } from "./common";

/**
 * A strip under the title bar, on every tab, while Claude Code is missing or
 * older than Koda needs. It stays until that's fixed, or hidden for this run.
 * The setup screen says it itself.
 */
export function ClaudeNotice() {
  const notice = claudeNotice(useStore((s) => s.r.claudeCode));
  const checking = useStore((s) => s.r.checking);
  const [hidden, setHidden] = useState<string | null>(null);
  const saidBelow = useStore((s) => setupShows(s.r) && (s.r.activeTab === BOARD_TAB || s.r.activeTab === MINE_TAB));
  if (!notice || saidBelow || hidden === notice.title) return null;
  return (
    <div className="claude-notice" role="alert">
      <div>
        <strong>{notice.title}.</strong> <WithCode text={notice.text} />
      </div>
      <button disabled={checking} onClick={() => void checkSetup()}>
        {checking ? "Checking…" : "Check again"}
      </button>
      <button
        className="icon"
        title="Hide until Koda starts again"
        aria-label="Hide"
        onClick={() => setHidden(notice.title)}
      >
        ×
      </button>
    </div>
  );
}
