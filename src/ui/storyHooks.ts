import { useEffect, useMemo } from "react";
import { prOwners, recordPlanPrs, refreshPlanGraphs, refreshStoryPrs, type Graph, type PrOwner } from "../lib/stories";
import { watchPlan } from "../lib/planWatch";
import { useStore } from "../lib/store";
import type { PrSnapshot } from "../lib/types";

/** Follow a plan's files while this shows; its journal too when this shows that. */
export function useStoryWatch(id: string, withJournal = false) {
  useEffect(() => watchPlan(id, withJournal), [id, withJournal]);
}

/** Every PR the app follows, mine and the ones I review, by key. */
export function usePrSnapshots(): Record<string, PrSnapshot> {
  const mine = useStore((s) => s.p.myPrs);
  const reviewing = useStore((s) => s.p.prs);
  return useMemo(() => ({ ...reviewing, ...mine }), [mine, reviewing]);
}

/** Stories' PRs the app doesn't otherwise follow, by key. */
export const usePrStates = () => useStore((s) => s.r.storyPrs);

/**
 * Keep the state of the graph's PRs current: looked up when the graph
 * changes, and open ones again at the polling interval.
 */
export function useStoryPrs(graph: Graph | undefined) {
  const minutes = useStore((s) => s.p.settings.pollMinutes);
  useEffect(() => {
    if (!graph) return;
    const maxAge = Math.max(1, minutes) * 60_000;
    void refreshStoryPrs(graph, maxAge);
    const t = setInterval(() => void refreshStoryPrs(graph, maxAge), 30_000);
    return () => clearInterval(t);
  }, [graph, minutes]);
}

/** Open plans' files (and so their Claudes' statuses) are followed while their tabs aren't shown too. */
export function useOpenPlansWatch(ids: string[]) {
  const key = ids.join(" ");
  useEffect(() => {
    const stop = (key ? key.split(" ") : []).map((id) => watchPlan(id));
    return () => stop.forEach((s) => s());
  }, [key]);
}

/**
 * The plans' subtasks that list each PR, by key in lower case: from open
 * plans as loaded, and the others' graph.json, read again after each GitHub
 * check. Empty with Plans turned off.
 */
export function usePrOwners(): Record<string, PrOwner[]> {
  const on = useStore((s) => s.p.settings.plansTab);
  const stories = useStore((s) => s.p.stories);
  const files = useStore((s) => s.r.storyFiles);
  const closed = useStore((s) => s.r.planGraphs);
  const checked = useStore((s) => s.p.lastPollAt);
  useEffect(() => {
    if (on) void refreshPlanGraphs();
  }, [on, stories, checked]);
  return useMemo(() => {
    if (!on) return {};
    const plans = Object.entries(stories)
      .sort((a, b) => b[1].openedAt.localeCompare(a[1].openedAt))
      .map(([id, e]) => ({
        id,
        title: e.title ?? "Untitled plan",
        graph: (e.open ? files[id]?.graph : undefined) ?? closed[id],
      }))
      .filter((p): p is { id: string; title: string; graph: Graph } => !!p.graph);
    return prOwners(plans);
  }, [on, stories, files, closed]);
}

/**
 * After each GitHub check, every plan's journal gets its PRs' states: open
 * plans' as loaded, the others' graph.json. The journal records only what
 * changed (approved, changes requested, merged…), once.
 */
export function usePlanPrJournal(on: boolean) {
  const stories = useStore((s) => s.p.stories);
  const files = useStore((s) => s.r.storyFiles);
  const closed = useStore((s) => s.r.planGraphs);
  const followed = useStore((s) => s.p.prs);
  const mine = useStore((s) => s.p.myPrs);
  const states = useStore((s) => s.r.storyPrs);
  const checked = useStore((s) => s.p.lastPollAt);
  useEffect(() => {
    if (on) void refreshPlanGraphs();
  }, [on, stories, checked]);
  useEffect(() => {
    if (!on) return;
    const plans = Object.entries(stories)
      .map(([id, e]) => ({ id, graph: (e.open ? files[id]?.graph : undefined) ?? closed[id] }))
      .filter((p): p is { id: string; graph: Graph } => !!p.graph);
    void recordPlanPrs(plans);
  }, [on, stories, files, closed, followed, mine, states, checked]);
}
