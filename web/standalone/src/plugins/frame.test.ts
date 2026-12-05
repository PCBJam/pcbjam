import { afterEach, describe, expect, it, vi } from 'vitest';
import { fitInSpan, frameView, freeSpan } from './frame';

const setModule = (m: Record<string, unknown>) => { (globalThis as { Module?: unknown }).Module = m; };

describe('plugin frame', () => {
  afterEach(() => {
    delete (globalThis as { Module?: unknown }).Module;
  });

  it('fits an area in the tool\'s internal units', () => {
    const kicadCollabFitViewport = vi.fn();
    setModule({ kicadCollabFitViewport });
    expect(frameView({ x: 10, y: 20, halfW: 5, halfH: 2.5 }, 'eeschema')).toEqual({ framed: { x: 10, y: 20, halfW: 5, halfH: 2.5 }, ids: [], missing: [] });
    expect(kicadCollabFitViewport).toHaveBeenLastCalledWith(1e5, 2e5, 5e4, 2.5e4);
    frameView({ x: 1, y: 2, halfW: 3, halfH: 4 }, 'pcbnew');
    expect(kicadCollabFitViewport).toHaveBeenLastCalledWith(1e6, 2e6, 3e6, 4e6);
  });

  it('frames parts on a sheet by reference; a pin names its part; unknown ones are missing', () => {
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
    const one = frameView({ refs: ['C1.1'] }, 'eeschema');
    expect(one).toEqual({ framed: { x: 102, y: 55, halfW: 25, halfH: 25 }, ids: ['u-c1'], missing: [] });
    const two = frameView({ refs: ['C1', 'Q1.2', 'C1.2', 'R9'] }, 'eeschema');
    expect(two.ids).toEqual(['u-c1', 'u-q1']);
    expect(two.missing).toEqual(['R9']);
    // 100..210 × 50..90 mm, plus the 10 mm margin.
    expect(two.framed).toEqual({ x: 155, y: 70, halfW: 65, halfH: 30 });
    expect(kicadCollabFitViewport).toHaveBeenLastCalledWith(155e4, 70e4, 65e4, 30e4);
  });

  it('moves nothing when no reference is found', () => {
    const kicadCollabFitViewport = vi.fn();
    setModule({ kicadCollabFitViewport, kicadSheetSymbols: () => '[]' });
    expect(frameView({ refs: ['X1'] }, 'eeschema')).toEqual({ framed: null, ids: [], missing: ['X1'] });
    expect(kicadCollabFitViewport).not.toHaveBeenCalled();
  });

  it('refuses without the engine hook or in another tool', () => {
    expect(() => frameView({ x: 0, y: 0, halfW: 1, halfH: 1 }, 'eeschema')).toThrow(/Reload/);
    setModule({ kicadCollabFitViewport: vi.fn() });
    expect(() => frameView({ x: 0, y: 0, halfW: 1, halfH: 1 }, 'gerbview')).toThrow(/cannot move/);
  });

  it('the free span: a panel over the right side leaves the left part; a small or short one, all', () => {
    const canvas = { x: 0, y: 50, width: 1000, height: 600 };
    expect(freeSpan(canvas, [{ x: 650, y: 60, width: 350, height: 560 }])).toEqual({ left: 0, width: 650 });
    expect(freeSpan(canvas, [{ x: 650, y: 60, width: 350, height: 100 }])).toBeNull(); // a short card
    expect(freeSpan(canvas, [{ x: 200, y: 0, width: 750, height: 700 }])).toBeNull(); // too little left
    expect(freeSpan(canvas, [])).toBeNull();
  });

  it('fits the area into the free span: centred there, the canvas shifted to match', () => {
    const canvas = { x: 0, y: 0, width: 1000, height: 600 };
    // 20 × 20 mm into a 500 px wide span on the left: 25 px/mm (height-bound 600/20 = 30).
    const fit = fitInSpan({ x: 100, y: 50, halfW: 10, halfH: 10 }, canvas, { left: 0, width: 500 });
    expect(fit.halfW).toBeCloseTo(20);
    expect(fit.halfH).toBeCloseTo(12);
    // The span's middle (250 px) is 250 px left of the canvas middle: 10 mm.
    expect(fit.x).toBeCloseTo(110);
    expect(fit.y).toBe(50);
  });
});
