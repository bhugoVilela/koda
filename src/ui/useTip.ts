import { useCallback, useEffect, useRef, useState } from "react";

/** The tooltip stays this long after the pointer leaves, so it can be reached. */
export const TIP_LINGERS = 160;

/** Which chip's tooltip shows, at the graph's edge. It keeps its key while it fades. */
export function useTip() {
  const [tip, setTip] = useState<{ key: string; shown: boolean } | null>(null);
  const lingering = useRef<number | undefined>(undefined);
  const show = useCallback((key: string) => {
    clearTimeout(lingering.current);
    setTip({ key, shown: true });
  }, []);
  const hide = useCallback((after = 0) => {
    clearTimeout(lingering.current);
    const now = () => setTip((t) => t && { ...t, shown: false });
    if (after) lingering.current = window.setTimeout(now, after);
    else now();
  }, []);
  useEffect(() => () => clearTimeout(lingering.current), []);
  return { tip, show, hide };
}
