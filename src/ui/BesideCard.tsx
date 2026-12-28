import { useNodeId, useStore as useFlowStore } from "@xyflow/react";
import { useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Point } from "../lib/stories";

/**
 * Whether the pointer is on a card, or on what shows beside it: `beside` is then where that goes, the card's top right
 * corner from its node's (a series has several cards in one). `hover` goes on the card's element.
 */
export function useBeside() {
  const [beside, setBeside] = useState<Point | null>(null);
  const onMouseEnter = (e: MouseEvent<HTMLElement>) => {
    const node = e.currentTarget.closest<HTMLElement>(".react-flow__node");
    if (!node) return;
    const card = e.currentTarget.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    const zoom = box.width / node.offsetWidth || 1;
    setBeside({ x: (card.right - box.left) / zoom, y: (card.top - box.top) / zoom });
  };
  return { beside, hover: { onMouseEnter, onMouseLeave: () => setBeside(null) } };
}

/**
 * What shows beside a hovered card, drawn over the whole graph. In the card itself it could go no higher than the card:
 * under one that's selected or lit, and under the arrows, the Planner's pill and the zoom buttons, which are over all
 * the cards. To React it's still in the card, so moving onto it isn't leaving the card.
 */
export function BesideCard({ at, children }: { at: Point; children: ReactNode }) {
  const id = useNodeId();
  const graph = useFlowStore((s) => s.domNode);
  const node = useFlowStore((s) => s.nodeLookup.get(id ?? "")?.internals.positionAbsolute);
  const [x, y, zoom] = useFlowStore((s) => s.transform);
  if (!graph || !node) return null;
  const left = x + (node.x + at.x) * zoom;
  const top = y + (node.y + at.y) * zoom;
  return createPortal(
    <div className="beside-card" style={{ transform: `translate(${left}px, ${top}px) scale(${zoom})` }}>
      {children}
    </div>,
    graph,
  );
}
