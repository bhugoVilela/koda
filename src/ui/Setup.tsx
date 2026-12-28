import { useEffect, useState } from "react";
import icon from "../../src-tauri/icons/128x128.png";
import { activateTab, checkSetup, runSetupCommand } from "../lib/app";
import { codeFolders } from "../lib/native";
import { SUGGESTED_CODE_FOLDER, type Problem, type SetupStep } from "../lib/setup";
import { BOARD_TAB, setPersisted, setRuntime, toast, useStore } from "../lib/store";
import { WithCode } from "./common";
import { StarterQuestion } from "./StarterPlan";

const ICON = { ok: "✓", warn: "!", todo: "", wait: "" } as const;
const ICON_NAME = { ok: "Ready", warn: "Worth doing", todo: "To do", wait: "Waits for another step" } as const;

function StepIcon({ status }: { status: SetupStep["status"] }) {
  return (
    <span className={`setup-icon ${status}`} role="img" aria-label={ICON_NAME[status]}>
      {ICON[status]}
    </span>
  );
}

/** A command, to copy or to run in Koda's terminal. */
function Command({ command }: { command: string }) {
  const copy = () =>
    navigator.clipboard.writeText(command).then(
      () => toast("Copied"),
      () => toast("Couldn't copy: select the command instead", "error"),
    );
  return (
    <div className="setup-command">
      <code>{command}</code>
      <button onClick={() => void copy()}>Copy</button>
      <button className="primary" onClick={() => void runSetupCommand(command)}>
        Run in Koda's terminal
      </button>
    </div>
  );
}

function ProblemRow({ problem: p }: { problem: Problem }) {
  return (
    <>
      <div>
        <WithCode text={p.text} />
      </div>
      {p.command && <Command command={p.command} />}
      {p.otherwise && (
        <div className="small dim">
          <WithCode text={p.otherwise} />
        </div>
      )}
      {p.choose === "folder" && <CodeFolderPicker />}
    </>
  );
}

const Steps = ({ title, steps }: { title: string; steps: SetupStep[] }) =>
  steps.length > 0 && (
    <>
      <div className="setup-section">{title}</div>
      <div className="setup-box">
        {steps.map((s) =>
          s.status === "ok" ? (
            <div key={s.id} className="setup-step ok">
              <StepIcon status="ok" />
              <div>
                <strong>{s.title}</strong> <span className="dim">{s.detail}</span>
              </div>
            </div>
          ) : (
            <div key={s.id} className="setup-step">
              <StepIcon status={s.status} />
              <div className="setup-body">
                <div>
                  <h3>{s.title}</h3>
                  <span className="dim">{s.why}</span>
                </div>
                {s.status === "wait" && <div>{s.detail}</div>}
                {s.problems.map((p) => (
                  <ProblemRow key={p.text} problem={p} />
                ))}
              </div>
            </div>
          ),
        )}
      </div>
    </>
  );

/** The setup steps: what blocks, what's worth doing, and what's ready. `ready` takes the first's place when nothing blocks. `offer` comes right after what blocks, so before `ready`. */
export function SetupSteps({ ready, offer }: { ready?: React.ReactNode; offer?: React.ReactNode }) {
  const steps = useStore((s) => s.r.setup) ?? [];
  const todo = steps.filter((s) => s.status === "todo");
  return (
    <div className="setup-steps">
      <Steps title={`To do, ${todo.length} left`} steps={todo} />
      {offer}
      {!todo.length && ready}
      <Steps
        title="Worth doing, doesn't block"
        steps={steps.filter((s) => s.status === "warn" || s.status === "wait")}
      />
      <Steps title="Ready" steps={steps.filter((s) => s.status === "ok")} />
    </div>
  );
}

/** Shown instead of the Board and My PRs while something required is missing, then to say Koda is ready (`setupShows`). */
export function SetupScreen() {
  const checking = useStore((s) => s.r.checking);
  // Not when a set up Koda is blocked for a while: it's in Settings then.
  const isNew = useStore((s) => s.r.settingUp);
  const enter = () => {
    setRuntime((r) => ({ ...r, settingUp: false }));
    setPersisted((p) => ({ ...p, settingUp: undefined }));
    activateTab(BOARD_TAB);
  };
  return (
    <div className="page setup-page">
      <div className="setup-hero">
        <img src={icon} alt="" />
        <div>
          <h1>Set up Koda</h1>
          <p className="dim">It runs on this Mac with your own GitHub and Claude logins. There is no server.</p>
        </div>
      </div>
      <SetupSteps
        offer={isNew && <StarterQuestion />}
        ready={
          <div className="setup-ready" role="status">
            <StepIcon status="ok" />
            <div>
              <strong>Koda is ready.</strong> <span className="dim">Everything it needs is here.</span>
            </div>
            <button className="primary" onClick={enter}>
              Open the Board
            </button>
          </div>
        }
      />
      <p className="small dim">
        Koda checks again by itself when a command finishes or you come back to this window.{" "}
        <button className="link" disabled={checking} onClick={() => void checkSetup()}>
          {checking ? "Checking…" : "Check now"}
        </button>
      </p>
    </div>
  );
}

/**
 * A new install's Code folder: where Koda looks for clones and clones new ones. Offers the folders that have some.
 */
function CodeFolderPicker() {
  const [found, setFound] = useState<{ path: string; repos: number }[]>([]);
  const [folder, setFolder] = useState(SUGGESTED_CODE_FOLDER);
  useEffect(() => {
    codeFolders()
      .then(setFound)
      .catch(() => null);
  }, []);
  const chosen = folder.trim().replace(/(.)\/+$/, "$1");
  const use = (path: string) => {
    setPersisted((s) => ({ ...s, settings: { ...s.settings, codeFolder: path } }));
    void checkSetup();
  };
  return (
    <>
      {found.length > 0 && (
        <div className="setup-folders">
          {found.slice(0, 4).map((f) => (
            <button key={f.path} onClick={() => use(f.path)}>
              <strong>{f.path}</strong>{" "}
              <span className="dim">
                {f.repos} {f.repos === 1 ? "repository" : "repositories"}
              </span>
            </button>
          ))}
        </div>
      )}
      <form
        className="clone-folder"
        onSubmit={(e) => {
          e.preventDefault();
          if (chosen) use(chosen);
        }}
      >
        <input
          value={folder}
          onChange={(e) => setFolder(e.target.value)}
          aria-label={found.length ? "Another folder" : "Code folder"}
          spellCheck={false}
        />
        <button type="submit" disabled={!chosen}>
          Use this folder
        </button>
      </form>
    </>
  );
}
