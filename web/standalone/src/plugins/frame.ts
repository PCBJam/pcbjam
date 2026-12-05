import { parseItemBBox } from '@/overlay/targets/resolve';
import { parseSheetSymbols } from '@/overlay/tours/declarative';
import { readBoardStatus } from '@/overlay/board-status';
import { glCanvasRect, type CssRect } from '@/wasm/canvas-coords';

/**
 * Move the person's view for a plugin (`editor.frame`): to an area in mm, or around parts named
 * by reference (`C1`; a pin's `C1.1` frames its part). The area is fitted into the canvas
 * (contain) by the wasm hook `kicadCollabFitViewport`, the same fit follow-user uses, into the
 * part of the canvas no floating panel covers (the AI chat's panel sits over the canvas). On a
 * sheet it is the sheet on screen. Nothing in the document changes, and a follow of a collaborator
 * ends, as with any local pan.
 */

type FrameModule = {
  kicadCollabFitViewport(cx: number, cy: number, halfW: number, halfH: number): void;
  kicadItemBBox?(uuid: string): unknown;
  kicadSheetSymbols?(): unknown;
};

/** Internal units per mm: eeschema's schIUScale, pcbnew's pcbIUScale. */
const IU_PER_MM: Record<string, number> = { eeschema: 1e4, pcbnew: 1e6 };
/** Space around framed parts, and the smallest half-extent, in mm: a part never fills the canvas. */
const MARGIN_MM: Record<string, number> = { eeschema: 10, pcbnew: 3 };
const MIN_HALF_MM: Record<string, number> = { eeschema: 25, pcbnew: 6 };

export type FrameArea = { x: number; y: number; halfW: number; halfH: number };
export type FrameRequest = Partial<FrameArea> & { refs?: string[] };
export type FrameResult = { framed: FrameArea | null; ids: string[]; missing: string[] };

const frameModule = (): FrameModule | null => {
  const mod = (globalThis as { Module?: Partial<FrameModule> }).Module;
  return typeof mod?.kicadCollabFitViewport === 'function' ? (mod as FrameModule) : null;
};

/** A pin's `C1.1` names its part; `C1` itself. */
const partOf = (ref: string) => ref.replace(/\.[^.]+$/, '');

/** Reference → item uuid on the shown sheet or the open board. */
function refIndex(mod: FrameModule, tool: string): Map<string, string> {
  const map = new Map<string, string>();
  if (tool === 'eeschema') {
    for (const s of parseSheetSymbols(mod.kicadSheetSymbols?.()) ?? []) if (s.ref) map.set(s.ref, s.uuid);
  } else {
    for (const f of readBoardStatus()?.footprints ?? []) if (f.ref) map.set(f.ref, f.uuid);
  }
  return map;
}

/** The area around these parts (world IU boxes → mm), with the tool's margin. */
function areaAround(mod: FrameModule, uuids: string[], tool: string, perMm: number): FrameArea | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const id of uuids) {
    const b = parseItemBBox(mod.kicadItemBBox?.(id));
    if (!b) continue;
    x0 = Math.min(x0, b.x, b.x + b.w);
    y0 = Math.min(y0, b.y, b.y + b.h);
    x1 = Math.max(x1, b.x, b.x + b.w);
    y1 = Math.max(y1, b.y, b.y + b.h);
  }
  if (!Number.isFinite(x0)) return null;
  const margin = MARGIN_MM[tool] ?? 5, min = MIN_HALF_MM[tool] ?? 5;
  const round = (mm: number) => Math.round(mm * 1000) / 1000;
  return {
    x: round((x0 + x1) / 2 / perMm),
    y: round((y0 + y1) / 2 / perMm),
    halfW: round(Math.max(min, (x1 - x0) / 2 / perMm + margin)),
    halfH: round(Math.max(min, (y1 - y0) / 2 / perMm + margin)),
  };
}

/**
 * The widest stretch of the canvas, left to right, that no floating panel (`data-overlay-obstacle`)
 * covers; a panel counts when it covers most of the canvas's height. Null: the whole canvas is
 * free, or what is left is too narrow to be worth it.
 */
export function freeSpan(canvas: CssRect, obstacles: CssRect[]): { left: number; width: number } | null {
  let spans = [{ left: canvas.x, right: canvas.x + canvas.width }];
  for (const o of obstacles) {
    const top = Math.max(o.y, canvas.y), bottom = Math.min(o.y + o.height, canvas.y + canvas.height);
    if (bottom - top < canvas.height / 2) continue;
    spans = spans.flatMap((s) => [
      { left: s.left, right: Math.min(s.right, o.x) },
      { left: Math.max(s.left, o.x + o.width), right: s.right },
    ]).filter((s) => s.right - s.left > 0);
  }
  const best = spans.sort((a, b) => (b.right - b.left) - (a.right - a.left))[0];
  if (!best || best.right - best.left >= canvas.width - 1 || best.right - best.left < canvas.width * 0.35) return null;
  return { left: best.left, width: best.right - best.left };
}

/**
 * The rect to fit on the whole canvas so `area` fits (contain) into the free span: the scale
 * that fits it there, then the whole canvas at that scale, shifted so the area sits in the span.
 */
export function fitInSpan(area: FrameArea, canvas: CssRect, span: { left: number; width: number }): FrameArea {
  const scale = Math.min(span.width / (2 * area.halfW), canvas.height / (2 * area.halfH)); // css px per mm
  const spanMid = span.left + span.width / 2 - canvas.x, canvasMid = canvas.width / 2;
  return { x: area.x + (canvasMid - spanMid) / scale, y: area.y, halfW: canvas.width / 2 / scale, halfH: canvas.height / 2 / scale };
}

function fitArea(area: FrameArea): FrameArea {
  if (typeof document === 'undefined') return area;
  const canvas = glCanvasRect();
  if (!canvas) return area;
  const obstacles = Array.from(document.querySelectorAll('[data-overlay-obstacle]')).map((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  const span = freeSpan(canvas, obstacles);
  return span ? fitInSpan(area, canvas, span) : area;
}

export function frameView(request: FrameRequest, tool: string): FrameResult {
  const perMm = IU_PER_MM[tool];
  if (!perMm) throw new Error('This editor cannot move its view');
  const mod = frameModule();
  if (!mod) throw new Error('This editor build cannot move its view. Reload PCBJam.');
  let area: FrameArea | null;
  const ids: string[] = [], missing: string[] = [];
  if (request.refs?.length) {
    const index = refIndex(mod, tool);
    for (const ref of request.refs) {
      const id = index.get(partOf(ref));
      if (id) { if (!ids.includes(id)) ids.push(id); } else missing.push(ref);
    }
    area = areaAround(mod, ids, tool, perMm);
  } else {
    const { x, y, halfW, halfH } = request;
    if (x === undefined || y === undefined || halfW === undefined || halfH === undefined) throw new Error('Give an area or references');
    area = { x, y, halfW, halfH };
  }
  if (area) {
    const fit = fitArea(area);
    mod.kicadCollabFitViewport(fit.x * perMm, fit.y * perMm, fit.halfW * perMm, fit.halfH * perMm);
  }
  return { framed: area, ids, missing };
}
