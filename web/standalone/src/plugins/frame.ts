import { parseItemBBox } from '@/overlay/targets/resolve';
import { parseSheetSymbols } from '@/overlay/tours/declarative';
import { readBoardStatus } from '@/overlay/board-status';
import { glCanvasRect, type CssRect } from '@/wasm/canvas-coords';
import { parseSheetsState, type SheetsState } from '@/components/SheetPanel';

/**
 * Move the person's view for a plugin (`editor.frame`): to an area in mm, or around parts named
 * by reference (`C1`; a pin's `C1.1` frames its part). On a schematic a reference is looked up in
 * the whole hierarchy (`kicadSheetsRefs`): the editor goes to the sheet instance that has it (an
 * annotated hierarchy has each reference once; a repeated sheet's copies have their own). With
 * `file` (a sheet's project path) it goes to that sheet first, for an area, or for references
 * on that sheet only. The area is fitted into the canvas
 * (contain) by the wasm hook `kicadCollabFitViewport`, the same fit follow-user uses, into the
 * part of the canvas no floating panel covers (the AI chat's panel sits over the canvas). On a
 * sheet it is the sheet on screen. Nothing in the document changes, and a follow of a collaborator
 * ends, as with any local pan.
 */

type FrameModule = {
  kicadCollabFitViewport(cx: number, cy: number, halfW: number, halfH: number): void;
  kicadItemBBox?(uuid: string): unknown;
  kicadSheetSymbols?(): unknown;
  kicadSheetsGetTree?(): string;
  kicadSheetsEnter?(path: string): boolean | Promise<boolean>;
  kicadSheetsRefs?(): string;
};

/** Internal units per mm: eeschema's schIUScale, pcbnew's pcbIUScale. */
const IU_PER_MM: Record<string, number> = { eeschema: 1e4, pcbnew: 1e6 };
/** Space around framed parts, and the smallest half-extent, in mm: a part never fills the canvas. */
const MARGIN_MM: Record<string, number> = { eeschema: 10, pcbnew: 3 };
const MIN_HALF_MM: Record<string, number> = { eeschema: 25, pcbnew: 6 };

export type FrameArea = { x: number; y: number; halfW: number; halfH: number };
export type FrameRequest = Partial<FrameArea> & { refs?: string[]; file?: string };
export type FrameResult = { framed: FrameArea | null; ids: string[]; missing: string[]; sheet?: string };

const frameModule = (): FrameModule | null => {
  const mod = (globalThis as { Module?: Partial<FrameModule> }).Module;
  return typeof mod?.kicadCollabFitViewport === 'function' ? (mod as FrameModule) : null;
};

/** A pin's `C1.1` names its part; `C1` itself. */
const partOf = (ref: string) => ref.replace(/\.[^.]+$/, '');

/** A placed symbol of the hierarchy: its reference in one sheet instance (`path`), and that sheet's file. */
export type RefRow = { ref: string; uuid: string; path: string; file: string };

export function parseRefRows(raw: unknown): RefRow[] | null {
  if (typeof raw !== 'string') return null;
  try {
    const rows = JSON.parse(raw) as unknown;
    if (!Array.isArray(rows)) return null;
    return rows.filter((r): r is RefRow => !!r && typeof r.ref === 'string' && typeof r.uuid === 'string' && typeof r.path === 'string' && typeof r.file === 'string');
  } catch {
    return null;
  }
}

/** Every reference of the open schematic's hierarchy; null where the engine cannot list them. */
export function hierarchyRefs(): RefRow[] | null {
  const mod = (globalThis as { Module?: Partial<FrameModule> }).Module;
  return typeof mod?.kicadSheetsRefs === 'function' ? parseRefRows(mod.kicadSheetsRefs()) : null;
}

/**
 * Where to frame references in the hierarchy: the sheet on screen when one of them is there, else
 * the sheet instance of the first one found; the symbols of the asked parts on that sheet, and the
 * references not framed (unknown, or on another sheet). `U1A` (a unit) finds `U1`.
 */
export function planRefs(rows: RefRow[], refs: string[], current: string): { sheet: string | null; ids: string[]; missing: string[] } {
  const rowsOf = (token: string) => {
    const part = partOf(token);
    const hit = rows.filter((r) => r.ref === part);
    return hit.length || !/[A-Z]$/.test(part) ? hit : rows.filter((r) => r.ref === part.slice(0, -1));
  };
  const found = refs.map((token) => ({ token, rows: rowsOf(token) }));
  const sheet = found.some((f) => f.rows.some((r) => r.path === current))
    ? current
    : (found.find((f) => f.rows.length)?.rows[0]?.path ?? null);
  const ids: string[] = [], missing: string[] = [];
  for (const f of found) {
    const here = f.rows.filter((r) => r.path === sheet);
    if (!here.length) missing.push(f.token);
    for (const r of here) if (!ids.includes(r.uuid)) ids.push(r.uuid);
  }
  return { sheet, ids, missing };
}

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

/** Does a sheet's MEMFS path name this project file (`sub/amp.kicad_sch`)? */
const sameFile = (memfs: string, file: string) => memfs === file || memfs.endsWith('/' + file.replace(/^\/+/, ''));

/**
 * The sheet instance to show for `file`: null when one of its instances is on screen already;
 * the first instance in the hierarchy otherwise. Throws when the hierarchy has no such sheet.
 */
export function sheetToEnter(state: SheetsState, file: string): string | null {
  const current = state.sheets.find((s) => s.path === state.current);
  if (current && sameFile(current.file, file)) return null;
  const target = state.sheets.find((s) => sameFile(s.file, file));
  if (!target) throw new Error(`${file} is not a sheet of this schematic`);
  return target.path;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sheetsState(mod: FrameModule): SheetsState {
  if (!mod.kicadSheetsGetTree || !mod.kicadSheetsEnter) throw new Error('This editor build cannot change sheets. Reload PCBJam.');
  const state = parseSheetsState(mod.kicadSheetsGetTree() || 'null');
  if (!state) throw new Error('The editor is not ready');
  return state;
}

/** Go to `file`'s sheet when another one is on screen; the sheet path entered, or undefined. */
async function showSheet(mod: FrameModule, file: string): Promise<string | undefined> {
  const path = sheetToEnter(sheetsState(mod), file);
  if (path === null) return undefined;
  return enterSheet(mod, path);
}

/** Enter a sheet instance and wait until the hierarchy says it is current. */
async function enterSheet(mod: FrameModule, path: string): Promise<string> {
  if ((await mod.kicadSheetsEnter!(path)) === false) throw new Error('The editor could not change the sheet');
  // The switch lands once the hierarchy says this sheet is current.
  for (let i = 0; i < 60; i++) {
    if (parseSheetsState(mod.kicadSheetsGetTree!() || 'null')?.current === path) return path;
    await pause(50);
  }
  throw new Error('The editor could not change the sheet');
}

export async function frameView(request: FrameRequest, tool: string): Promise<FrameResult> {
  const perMm = IU_PER_MM[tool];
  if (!perMm) throw new Error('This editor cannot move its view');
  const mod = frameModule();
  if (!mod) throw new Error('This editor build cannot move its view. Reload PCBJam.');
  let sheet = tool === 'eeschema' && request.file ? await showSheet(mod, request.file) : undefined;
  let area: FrameArea | null;
  const ids: string[] = [], missing: string[] = [];
  // The whole hierarchy, unless `file` named the sheet (older engines: the sheet on screen).
  const rows = request.refs?.length && tool === 'eeschema' && !request.file ? hierarchyRefs() : null;
  if (request.refs?.length && rows) {
    const current = sheetsState(mod).current;
    const plan = planRefs(rows, request.refs, current);
    if (plan.sheet && plan.sheet !== current) sheet = await enterSheet(mod, plan.sheet);
    ids.push(...plan.ids);
    missing.push(...plan.missing);
    area = areaAround(mod, ids, tool, perMm);
  } else if (request.refs?.length) {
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
  return { framed: area, ids, missing, ...(sheet ? { sheet } : {}) };
}
