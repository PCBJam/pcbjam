import * as React from "react";
import { Button, cn } from "@pcbjam/ui";
import { requestDockRoom } from "./dock-room";
import { refreshDockYield, startDockYield } from "./dock-yield";
import { DOCK_SPACER_Z, DOCK_TABS_H, panelDock, usePanelDock, type DockSide } from "./panel-dock";

/**
 * The docked sides' own chrome (overlay-system 0008): the backdrop under the docked panels
 * (DockBackdrops), the tab strip when two or more share a side, and the inner edge that
 * resizes the side (DockSides). The panels place themselves (useDockedStyle). All of it takes
 * its place from the side's box (panelDock.box), which the editor decides in spacer mode
 * (overlay-system 0009).
 *
 * In spacer mode every docked surface has the same z-index, below wx's dialogs, so the order
 * in the page decides who is on top: the backdrops are rendered before the panels, the tab
 * strips and the edges after them.
 */
const sides = ["left", "right"] as const;

/** In spacer mode the stack is the page's order (see above); in inset mode the 0008 layers. */
const layer = (insetClass: string): { className: string; style: React.CSSProperties } =>
  panelDock.mode() === "spacer" ? { className: "", style: { zIndex: DOCK_SPACER_Z } } : { className: insetClass, style: {} };

export function DockBackdrops() {
  usePanelDock();
  return (
    <>
      {sides.map((side) => {
        const box = panelDock.box(side);
        if (!box) return null;
        const z = layer("z-30");
        return (
          <div
            key={side}
            aria-hidden="true"
            data-dock-surface=""
            data-testid={`dock-backdrop-${side}`}
            className={cn(
              "absolute bg-white dark:bg-neutral-950",
              z.className,
              side === "left" ? "border-r" : "border-l",
              "border-black/10 dark:border-white/15",
            )}
            style={{ left: box.x, top: box.y, width: box.width, height: box.height, ...z.style }}
          />
        );
      })}
    </>
  );
}

export function DockSides() {
  const dock = usePanelDock();
  // Spacer mode: a wx dialog or pop-up that lies over a docked side gets the clicks there.
  React.useEffect(() => (dock.mode === "spacer" ? startDockYield() : undefined), [dock.mode]);
  React.useEffect(() => {
    if (dock.mode === "spacer") refreshDockYield();
  });
  return (
    <>
      {sides.map((side) => (panelDock.box(side) ? <Side key={side} side={side} /> : null))}
    </>
  );
}

function Side({ side }: { side: DockSide }) {
  const width = panelDock.width(side);
  const box = panelDock.box(side)!;
  const spacer = panelDock.mode() === "spacer";
  const { ids, active, titles } = panelDock.tabs(side);
  const drag = React.useRef<{ x: number; width: number } | null>(null);
  // Spacer mode: the edge lies inside the side (its 6 px next to the editor), so it is never
  // over a control of KiCad's. Inset mode: on the border, half over the editor, as in 0008.
  const edgeLeft = spacer
    ? side === "left" ? box.x + box.width - 6 : box.x
    : side === "left" ? box.x + box.width - 3 : box.x - 3;
  const tabsZ = layer("z-40");
  const edgeZ = layer("z-[41]");
  return (
    <>
      {ids.length > 1 && (
        <div
          role="tablist"
          aria-label={`Panels docked ${side}`}
          data-dock-surface=""
          data-testid={`dock-tabs-${side}`}
          className={cn(
            "absolute flex items-end gap-0.5 overflow-x-auto border-b border-black/10 bg-neutral-100 px-1 dark:border-white/15 dark:bg-neutral-900",
            tabsZ.className,
          )}
          style={{ left: box.x, top: box.y, width: box.width, height: DOCK_TABS_H, ...tabsZ.style }}
        >
          {ids.map((id) => (
            <Button
              key={id}
              type="button"
              variant="plain"
              size="xs"
              role="tab"
              aria-selected={id === active}
              data-testid="dock-tab"
              className={cn(
                "h-7 max-w-40 shrink-0 truncate rounded-t-md px-3 text-xs",
                id === active
                  ? "bg-white font-semibold text-neutral-900 dark:bg-neutral-950 dark:text-white"
                  : "text-neutral-500 hover:bg-black/5 dark:text-white/60 dark:hover:bg-white/10",
              )}
              onClick={() => panelDock.activate(side, id)}
            >
              {titles[id] ?? "Panel"}
            </Button>
          ))}
        </div>
      )}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize the ${side} side`}
        aria-valuenow={width}
        tabIndex={0}
        data-dock-surface=""
        data-testid={`dock-edge-${side}`}
        className={cn(
          "absolute w-1.5 cursor-col-resize hover:bg-sky-500/40 focus-visible:bg-sky-500/60 focus-visible:outline-none",
          edgeZ.className,
        )}
        style={{ left: edgeLeft, top: box.y, height: box.height, touchAction: "none", ...edgeZ.style }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, width };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          const dx = e.clientX - d.x;
          panelDock.setWidth(side, d.width + (side === "left" ? dx : -dx));
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          const step = (e.shiftKey ? 50 : 10) * (e.key === "ArrowRight" ? 1 : -1);
          panelDock.setWidth(side, width + (side === "left" ? step : -step));
        }}
      />
    </>
  );
}

/**
 * The room the docked sides take (`left`, `right`), and how much of it the editor's box
 * gives up (`inset`).
 *
 * Inset mode: the box is narrowed by the widths, and whenever they change a window 'resize'
 * makes wx size its main window to the box again (wx.js's __wxViewportSize).
 * Spacer mode: the box keeps the whole window (inset 0) and the editor is told the widths; it
 * lays its own window out again, so no 'resize' is sent.
 */
export function useDockedRoom(): { left: number; right: number; inset: { left: number; right: number } } {
  const { mode } = usePanelDock();
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    const onResize = () => setTick((t) => t + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const left = panelDock.width("left");
  const right = panelDock.width("right");
  const first = React.useRef(true);
  React.useEffect(() => {
    if (mode !== "inset") return;
    if (first.current) {
      first.current = false;
      if (!left && !right) return;
    }
    // After this render has resized the box; one per frame while a side is dragged.
    const raf = requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
    return () => cancelAnimationFrame(raf);
  }, [left, right, mode]);
  // A layout effect: the editor mostly answers at once, and the panel then gets its box in
  // the same frame it docks in (until then it is not shown, see dockedStyle).
  React.useLayoutEffect(() => {
    if (mode === "spacer") requestDockRoom(left, right);
  }, [left, right, mode]);
  return { left, right, inset: mode === "inset" ? { left, right } : { left: 0, right: 0 } };
}
