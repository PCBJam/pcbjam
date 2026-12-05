import { afterEach, describe, expect, it, vi } from 'vitest';
import { fitInSpan, frameView, freeSpan, planRefs, sheetToEnter } from './frame';

const setModule = (m: Record<string, unknown>) => { (globalThis as { Module?: unknown }).Module = m; };

describe('plugin frame', () => {
  afterEach(() => {
    delete (globalThis as { Module?: unknown }).Module;
  });

  it('fits an area in the tool\'s internal units', async () => {
    const kicadCollabFitViewport = vi.fn();
    setModule({ kicadCollabFitViewport });
    expect(await frameView({ x: 10, y: 20, halfW: 5, halfH: 2.5 }, 'eeschema')).toEqual({ framed: { x: 10, y: 20, halfW: 5, halfH: 2.5 }, ids: [], missing: [] });
    expect(kicadCollabFitViewport).toHaveBeenLastCalledWith(1e5, 2e5, 5e4, 2.5e4);
    await frameView({ x: 1, y: 2, halfW: 3, halfH: 4 }, 'pcbnew');
    expect(kicadCollabFitViewport).toHaveBeenLastCalledWith(1e6, 2e6, 3e6, 4e6);
  });

  it('frames parts on a sheet by reference; a pin names its part; unknown ones are missing', async () => {
    const kicadCollabFitViewport = vi.fn();
    const boxes: Record<string, unknown> = {
      'u-c1': { x: 100e4, y: 50e4, w: 4e4, h: 10e4 },
      'u-q1': { x: 200e4, y: 80e4, w: 10e4, h: 10e4 },
    };
    setModule({
      kicadCollabFitViewport,
      kicadSheetSymbols: () => JSON.stringify([
        { uuid: 'u-c1', libId: 'Device:C', ref: 'C1' },
        { uuid: 'u-q1', libId: 'Device:Q', ref: 'Q1' },
      ]),
      kicadItemBBox: (id: string) => JSON.stringify(boxes[id]),
    });
    const one = await frameView({ refs: ['C1.1'] }, 'eeschema');
    expect(one).toEqual({ framed: { x: 102, y: 55, halfW: 25, halfH: 25 }, ids: ['u-c1'], missing: [] });
    const two = await frameView({ refs: ['C1', 'Q1.2', 'C1.2', 'R9'] }, 'eeschema');
    expect(two.ids).toEqual(['u-c1', 'u-q1']);
    expect(two.missing).toEqual(['R9']);
    // 100..210 × 50..90 mm, plus the 10 mm margin.
    expect(two.framed).toEqual({ x: 155, y: 70, halfW: 65, halfH: 30 });
    expect(kicadCollabFitViewport).toHaveBeenLastCalledWith(155e4, 70e4, 65e4, 30e4);
  });

  it('moves nothing when no reference is found', async () => {
    const kicadCollabFitViewport = vi.fn();
    setModule({ kicadCollabFitViewport, kicadSheetSymbols: () => '[]' });
    expect(await frameView({ refs: ['X1'] }, 'eeschema')).toEqual({ framed: null, ids: [], missing: ['X1'] });
    expect(kicadCollabFitViewport).not.toHaveBeenCalled();
  });

  it('refuses without the engine hook or in another tool', async () => {
    await expect(frameView({ x: 0, y: 0, halfW: 1, halfH: 1 }, 'eeschema')).rejects.toThrow(/Reload/);
    setModule({ kicadCollabFitViewport: vi.fn() });
    await expect(frameView({ x: 0, y: 0, halfW: 1, halfH: 1 }, 'gerbview')).rejects.toThrow(/cannot move/);
  });

  it('the free span: a panel over the right side leaves the left part; a small or short one, all', async () => {
    const canvas = { x: 0, y: 50, width: 1000, height: 600 };
    expect(freeSpan(canvas, [{ x: 650, y: 60, width: 350, height: 560 }])).toEqual({ left: 0, width: 650 });
    expect(freeSpan(canvas, [{ x: 650, y: 60, width: 350, height: 100 }])).toBeNull(); // a short card
    expect(freeSpan(canvas, [{ x: 200, y: 0, width: 750, height: 700 }])).toBeNull(); // too little left
    expect(freeSpan(canvas, [])).toBeNull();
  });

  it('fits the area into the free span: centred there, the canvas shifted to match', async () => {
    const canvas = { x: 0, y: 0, width: 1000, height: 600 };
    // 20 × 20 mm into a 500 px wide span on the left: 25 px/mm (height-bound 600/20 = 30).
    const fit = fitInSpan({ x: 100, y: 50, halfW: 10, halfH: 10 }, canvas, { left: 0, width: 500 });
    expect(fit.halfW).toBeCloseTo(20);
    expect(fit.halfH).toBeCloseTo(12);
    // The span's middle (250 px) is 250 px left of the canvas middle: 10 mm.
    expect(fit.x).toBeCloseTo(110);
    expect(fit.y).toBe(50);
  });

  it('the sheet to enter: none when it is on screen, the first instance otherwise', () => {
    const state = {
      current: '/root',
      sheets: [
        { path: '/root', parent: '', name: 'root', file: '/p/amp.kicad_sch', page: '1', depth: 0 },
        { path: '/root/a', parent: '/root', name: 'ch A', file: '/p/sub/channel.kicad_sch', page: '2', depth: 1 },
        { path: '/root/b', parent: '/root', name: 'ch B', file: '/p/sub/channel.kicad_sch', page: '3', depth: 1 },
      ],
    };
    expect(sheetToEnter(state, 'amp.kicad_sch')).toBeNull();
    expect(sheetToEnter(state, 'sub/channel.kicad_sch')).toBe('/root/a');
    expect(sheetToEnter({ ...state, current: '/root/b' }, 'sub/channel.kicad_sch')).toBeNull();
    expect(sheetToEnter({ ...state, current: '/root/b' }, 'amp.kicad_sch')).toBe('/root');
    expect(() => sheetToEnter(state, 'other.kicad_sch')).toThrow(/not a sheet/);
  });

  it('goes to the sheet, then frames there', async () => {
    let current = '/root';
    const order: string[] = [];
    setModule({
      kicadCollabFitViewport: vi.fn(() => order.push('fit:' + current)),
      kicadSheetsGetTree: () => JSON.stringify({ current, sheets: [
        { path: '/root', parent: '', name: 'root', file: '/p/amp.kicad_sch', page: '1', depth: 0 },
        { path: '/root/a', parent: '/root', name: 'ch A', file: '/p/sub/channel.kicad_sch', page: '2', depth: 1 },
      ] }),
      kicadSheetsEnter: async (path: string) => { order.push('enter:' + path); current = path; return true; },
    });
    const r = await frameView({ x: 1, y: 2, halfW: 3, halfH: 4, file: 'sub/channel.kicad_sch' }, 'eeschema');
    expect(r.sheet).toBe('/root/a');
    expect(order).toEqual(['enter:/root/a', 'fit:/root/a']);
    // On the sheet already: no switch.
    expect((await frameView({ x: 1, y: 2, halfW: 3, halfH: 4, file: 'sub/channel.kicad_sch' }, 'eeschema')).sheet).toBeUndefined();
    await expect(frameView({ x: 1, y: 2, halfW: 3, halfH: 4, file: 'nope.kicad_sch' }, 'eeschema')).rejects.toThrow(/not a sheet/);
  });

  const rows = [
    { ref: 'R1', uuid: 'u-r1', path: '/root', file: '/p/amp.kicad_sch' },
    { ref: 'R20', uuid: 'u-r', path: '/root/a', file: '/p/sub/channel.kicad_sch' },
    { ref: 'R120', uuid: 'u-r', path: '/root/b', file: '/p/sub/channel.kicad_sch' },
    { ref: 'U1', uuid: 'u-u1a', path: '/root/a', file: '/p/sub/channel.kicad_sch' },
    { ref: 'U1', uuid: 'u-u1b', path: '/root/a', file: '/p/sub/channel.kicad_sch' },
  ];

  it('plans references in the hierarchy: the sheet on screen first, else the first one found', () => {
    expect(planRefs(rows, ['R1.2'], '/root')).toEqual({ sheet: '/root', ids: ['u-r1'], missing: [] });
    // A repeated sheet's copy by its own reference.
    expect(planRefs(rows, ['R120'], '/root')).toEqual({ sheet: '/root/b', ids: ['u-r'], missing: [] });
    // Both units of U1; U1A (a unit) finds U1; R1 is on another sheet, R7 nowhere.
    expect(planRefs(rows, ['U1A', 'R1', 'R7'], '/root/a')).toEqual({ sheet: '/root/a', ids: ['u-u1a', 'u-u1b'], missing: ['R1', 'R7'] });
    expect(planRefs(rows, ['R7'], '/root')).toEqual({ sheet: null, ids: [], missing: ['R7'] });
  });

  it('frames a reference on another sheet: goes there first', async () => {
    let current = '/root';
    const order: string[] = [];
    setModule({
      kicadCollabFitViewport: vi.fn(() => order.push('fit:' + current)),
      kicadSheetsGetTree: () => JSON.stringify({ current, sheets: [
        { path: '/root', parent: '', name: 'root', file: '/p/amp.kicad_sch', page: '1', depth: 0 },
        { path: '/root/a', parent: '/root', name: 'ch A', file: '/p/sub/channel.kicad_sch', page: '2', depth: 1 },
        { path: '/root/b', parent: '/root', name: 'ch B', file: '/p/sub/channel.kicad_sch', page: '3', depth: 1 },
      ] }),
      kicadSheetsEnter: async (path: string) => { order.push('enter:' + path); current = path; return true; },
      kicadSheetsRefs: () => JSON.stringify(rows),
      kicadItemBBox: () => JSON.stringify({ x: 100e4, y: 50e4, w: 4e4, h: 10e4 }),
    });
    const r = await frameView({ refs: ['R120.1'] }, 'eeschema');
    expect(r).toMatchObject({ ids: ['u-r'], missing: [], sheet: '/root/b' });
    expect(order).toEqual(['enter:/root/b', 'fit:/root/b']);
  });
});
