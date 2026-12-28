import type { PlanFiles } from "./native";

let seq = 0;
/** Per plan, its files as last read, as src-tauri/src/plan_watch.rs keeps them. */
const plans = new Map<string, { began: number; files: Map<string, { text: string | null; seq: number }> }>();

const TOP = ["story.json", "graph.json", "layout.json", "sessions.json", "memory.md"];

/**
 * For tests: `planRead` over a fake `storeRead` that has every file asked for by path, as an open plan's answers:
 * everything at first, then what changed after `since`. A file whose read fails keeps what it said. Statuses are
 * those of the conversations in sessions.json, as a fake disk can't be listed.
 */
export async function planReadWith(
  read: (path: string) => Promise<string | null>,
  id: string,
  since: number | null,
): Promise<PlanFiles> {
  const plan = plans.get(id) ?? { began: ++seq, files: new Map() };
  plans.set(id, plan);
  const now = new Map<string, string | null>();
  const get = (file: string) =>
    read(`stories/${id}/${file}`).then(
      (text) => void now.set(file, text),
      () => {},
    );
  await Promise.all([...new Set([...TOP, ...plan.files.keys()])].map(get));
  const sessions = JSON.parse(now.get("sessions.json") ?? "[]") as { id: string }[];
  await Promise.all(sessions.map((s) => get(`status/${s.id}`)));
  const changed = [...now].filter(([file, text]) => (plan.files.get(file)?.text ?? null) !== text);
  if (changed.length) seq++;
  changed.forEach(([file, text]) => plan.files.set(file, { text, seq }));
  const full = since === null || since < plan.began;
  const files = [...plan.files].filter(([, f]) => (full ? f.text !== null : f.seq > since));
  return { id, seq, full, files: Object.fromEntries(files.map(([file, f]) => [file, f.text])) };
}
