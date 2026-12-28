/** Finding a plan or a subtask by what someone calls it, read from the plans' folders: closed plans too. */
import { storeList, storeRead } from "./native";
import { parseGraph, parseStoryFile, storyPath } from "./stories";

export interface Named {
  id: string;
  title: string;
  ticket?: string;
}

/**
 * The one meant by `text`: by its id, its ticket or its whole title, or else a part of its title. Throws when there's
 * none, or when it could be several, naming them.
 */
export function pick(text: string, items: readonly Named[], what: string): Named {
  const wanted = text.trim().toLowerCase();
  if (!wanted) throw new Error(`Say which ${what}.`);
  const exact = items.find((i) => i.id === text.trim());
  if (exact) return exact;
  const whole = items.filter((i) => i.title.toLowerCase() === wanted || i.ticket?.toLowerCase() === wanted);
  const found = whole.length ? whole : items.filter((i) => i.title.toLowerCase().includes(wanted));
  if (found.length === 1) return found[0];
  if (!found.length) throw new Error(`Koda has no ${what} "${text.trim()}".`);
  const names = found.slice(0, 8).map((i) => `${i.title} (${i.id})`);
  throw new Error(`"${text.trim()}" could be ${found.length} ${what}s, so give its id: ${names.join(", ")}.`);
}

export async function findPlan(text: string): Promise<Named> {
  const ids = (await storeList("stories")).filter((id) => /^[a-z0-9]{1,32}$/.test(id));
  const plans = await Promise.all(
    ids.map(async (id): Promise<Named[]> => {
      const file = await storeRead(storyPath(id, "story.json")).catch(() => null);
      if (!file) return [];
      const { title, ticket } = parseStoryFile(file);
      return [{ id, title: title ?? ticket ?? "Untitled plan", ticket }];
    }),
  );
  return pick(text, plans.flat(), "plan");
}

export async function findSubtask(plan: string, text: string): Promise<Named> {
  const graph = parseGraph((await storeRead(storyPath(plan, "graph.json"))) ?? "");
  if (!graph.ok) throw new Error(graph.error);
  return pick(text, graph.value.nodes, "subtask");
}
