import { panelDock } from "./panel-dock";

/**
 * Docked surfaces give way to wx's own windows (overlay-system 0009, A5).
 *
 * In spacer mode the editor's main window is as wide as the browser window, so a dialog
 * centered on it often reaches over a docked side. wx's dialogs, tool windows and pop-ups
 * live in `#window-container`, which is above the docked surfaces in the page's stack, so they
 * show on top. Showing is not enough: a wx window takes no pointer events itself (only its
 * DOM controls do). A click on a part that wx draws, such as a list row or most of a dialog,
 * falls through to the main canvas, where wx finds the window under the pointer. A docked
 * panel, or a plugin's iframe, lying in between would take that click.
 *
 * So every docked surface gets a `clip-path` that leaves out the boxes those windows cover.
 * The part that is cut out is not painted and takes no click; the rest of the panel works as
 * before. The boxes are read again whenever `#window-container` changes (a window opens,
 * moves, is resized or closes), at most once per animation frame.
 */

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

const right = (b: Box) => b.x + b.width;
const bottom = (b: Box) => b.y + b.height;

/** The part both boxes cover, or null. */
export function intersect(a: Box, b: Box): Box | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(right(a), right(b)) - x;
  const height = Math.min(bottom(a), bottom(b)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/** `box` without the part `hole` covers: up to four boxes that do not overlap. */
export function subtract(box: Box, hole: Box): Box[] {
  const cut = intersect(box, hole);
  if (!cut) return [box];
  const out: Box[] = [];
  if (cut.y > box.y) out.push({ x: box.x, y: box.y, width: box.width, height: cut.y - box.y });
  if (bottom(cut) < bottom(box)) out.push({ x: box.x, y: bottom(cut), width: box.width, height: bottom(box) - bottom(cut) });
  if (cut.x > box.x) out.push({ x: box.x, y: cut.y, width: cut.x - box.x, height: cut.height });
  if (right(cut) < right(box)) out.push({ x: right(cut), y: cut.y, width: right(box) - right(cut), height: cut.height });
  return out;
}

/**
 * What `windows` cover of `surface`, in the surface's own px, as boxes that do not overlap
 * each other (two windows over the same spot must not cancel out in an even-odd path).
 */
export function holesIn(surface: Box, windows: Box[]): Box[] {
  const holes: Box[] = [];
  for (const w of windows) {
    const cut = intersect(surface, w);
    if (!cut) continue;
    let pieces: Box[] = [{ x: cut.x - surface.x, y: cut.y - surface.y, width: cut.width, height: cut.height }];
    for (const h of holes) pieces = pieces.flatMap((p) => subtract(p, h));
    holes.push(...pieces);
  }
  return holes;
}

const n = (v: number) => String(Math.round(v * 100) / 100);

/** The surface's `clip-path`, or "" when no window covers any of it. */
export function clipPathFor(surface: Box, windows: Box[]): string {
  const holes = holesIn(surface, windows);
  if (!holes.length) return "";
  const outer = `M0 0H${n(surface.width)}V${n(surface.height)}H0Z`;
  const inner = holes.map((h) => `M${n(h.x)} ${n(h.y)}H${n(h.x + h.width)}V${n(h.y + h.height)}H${n(h.x)}Z`).join("");
  return `path(evenodd, "${outer}${inner}")`;
}

const boxOf = (r: DOMRect): Box => ({ x: r.left, y: r.top, width: r.width, height: r.height });

/** wx's windows on screen: dialogs, secondary frames, pop-ups and their drawing surfaces. */
function wxWindows(): Box[] {
  const container = document.getElementById("window-container");
  const out: Box[] = [];
  if (!container) return out;
  for (const el of Array.from(container.children) as HTMLElement[]) {
    // The main drawing area's own surface also lives here; it lies beside the docked sides.
    if (el.style.display === "none") continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) out.push(boxOf(r));
  }
  return out;
}

/** The docked sides' chrome and the panels docked to them. */
function dockSurfaces(): HTMLElement[] {
  const out = Array.from(document.querySelectorAll<HTMLElement>("[data-dock-surface]"));
  for (const el of Array.from(document.querySelectorAll<HTMLElement>("[data-snap-panel]"))) {
    const id = el.getAttribute("data-snap-panel");
    if (id && panelDock.sideOf(id)) out.push(el);
  }
  return out;
}

/** What each element's clip was set to (the browser rewrites the string it hands back). */
const applied = new Map<HTMLElement, string>();
let scheduled = false;
let running = false;

function pass() {
  scheduled = false;
  if (!running) return;
  const windows = wxWindows();
  const surfaces = dockSurfaces();
  const seen = new Set(surfaces);
  for (const el of Array.from(applied.keys())) {
    if (seen.has(el)) continue;
    // Floats again, or is gone: a floating panel is above wx's windows and keeps its whole box.
    el.style.clipPath = "";
    applied.delete(el);
  }
  for (const el of surfaces) {
    const r = el.getBoundingClientRect();
    const path = r.width > 0 && r.height > 0 ? clipPathFor(boxOf(r), windows) : "";
    if ((applied.get(el) ?? "") === path) continue;
    el.style.clipPath = path;
    if (path) applied.set(el, path);
    else applied.delete(el);
  }
}

/** Look again on the next animation frame: a docked surface moved, or a tab came to the front. */
export function refreshDockYield() {
  if (!running || scheduled) return;
  scheduled = true;
  requestAnimationFrame(pass);
}

/** Start watching wx's windows; returns the stop, which gives every surface its whole box back. */
export function startDockYield(): () => void {
  running = true;
  const container = document.getElementById("window-container");
  const observer = new MutationObserver(refreshDockYield);
  if (container) {
    // wx places and hides a window through its element's style, and adds and removes the
    // elements: both on the container's children and, for a window's inner surface, below.
    observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "class"] });
  }
  window.addEventListener("resize", refreshDockYield);
  refreshDockYield();
  return () => {
    running = false;
    observer.disconnect();
    window.removeEventListener("resize", refreshDockYield);
    for (const el of applied.keys()) el.style.clipPath = "";
    applied.clear();
  };
}
