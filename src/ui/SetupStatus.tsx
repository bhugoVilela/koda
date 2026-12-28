import { useEffect, useState } from "react";
import { checkSetup } from "../lib/app";
import { blocking } from "../lib/setup";
import { useStore } from "../lib/store";
import { SetupSteps } from "./Setup";

/** How the setup steps stand: ok, something worth doing (warn), or something missing (bad). */
export function useSetupHealth() {
  const steps = useStore((s) => s.r.setup);
  // One that waits is done after another that's counted.
  const problems = (steps ?? []).filter((s) => s.status === "todo" || s.status === "warn").length;
  return { checked: steps !== null, problems, level: blocking(steps) ? "bad" : problems ? "warn" : "ok" } as const;
}

/** One line for the setup steps: all ready, or how many to look at with the steps open, as on the setup screen. */
export function SetupStatus() {
  const checking = useStore((s) => s.r.checking);
  const { checked, problems, level } = useSetupHealth();
  const [open, setOpen] = useState(problems > 0);
  useEffect(() => {
    if (problems) setOpen(true);
  }, [problems]);
  return (
    <div className={`setup-status ${open ? "open" : ""}`}>
      <div className="setup-line">
        <span className={`status-dot ${level}`} />
        <span>
          {!checked
            ? "Checking your setup…"
            : problems
              ? `${problems} thing${problems === 1 ? "" : "s"} to fix in your setup`
              : "Ready: GitHub, Claude Code and your code are set up"}
        </span>
        <button className="link small" onClick={() => setOpen(!open)}>
          {open ? "Hide details" : "Details"}
        </button>
        <span className="spacer" />
        <button disabled={checking} onClick={() => void checkSetup()}>
          {checking ? "Checking…" : "Check again"}
        </button>
      </div>
      {open && <SetupSteps />}
    </div>
  );
}
