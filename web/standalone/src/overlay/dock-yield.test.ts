import { describe, expect, it } from "vitest";
import { clipPathFor, holesIn, intersect, subtract, type Box } from "./dock-yield";

const surface: Box = { x: 1000, y: 100, width: 400, height: 700 };
const area = (boxes: Box[]) => boxes.reduce((sum, b) => sum + b.width * b.height, 0);
const overlap = (boxes: Box[]) => boxes.some((a, i) => boxes.some((b, j) => i < j && intersect(a, b)));

describe("dock-yield geometry", () => {
  it("leaves a surface whole when no window covers it", () => {
    expect(clipPathFor(surface, [])).toBe("");
    expect(clipPathFor(surface, [{ x: 100, y: 100, width: 500, height: 300 }])).toBe("");
    // touching edges is not covering
    expect(clipPathFor(surface, [{ x: 600, y: 100, width: 400, height: 300 }])).toBe("");
  });

  it("cuts out the part one window covers, in the surface's own px", () => {
    // a dialog that reaches 150 px into the side, from 200 px below its top
    const dialog = { x: 700, y: 300, width: 450, height: 250 };
    expect(holesIn(surface, [dialog])).toEqual([{ x: 0, y: 200, width: 150, height: 250 }]);
    expect(clipPathFor(surface, [dialog])).toBe('path(evenodd, "M0 0H400V700H0ZM0 200H150V450H0Z")');
  });

  it("cuts a window that lies wholly inside the surface", () => {
    expect(holesIn(surface, [{ x: 1100, y: 200, width: 100, height: 50 }])).toEqual([{ x: 100, y: 100, width: 100, height: 50 }]);
  });

  it("two windows over the same spot: the holes do not overlap, so the spot stays cut out", () => {
    const dialog = { x: 700, y: 300, width: 450, height: 250 };
    // a drop-down of that dialog, partly over it and partly over the bare panel
    const popup = { x: 1100, y: 500, width: 200, height: 150 };
    const holes = holesIn(surface, [dialog, popup]);
    expect(overlap(holes)).toBe(false);
    // dialog part 150 x 250, pop-up part 200 x 150, shared 50 x 50
    expect(area(holes)).toBe(150 * 250 + 200 * 150 - 50 * 50);
  });

  it("the same window twice cuts once", () => {
    const w = { x: 900, y: 0, width: 300, height: 300 };
    expect(area(holesIn(surface, [w, w]))).toBe(200 * 200);
  });

  it("subtract keeps what the hole does not cover", () => {
    const b = { x: 0, y: 0, width: 100, height: 100 };
    expect(subtract(b, { x: 200, y: 200, width: 10, height: 10 })).toEqual([b]);
    expect(subtract(b, b)).toEqual([]);
    const rest = subtract(b, { x: 40, y: 40, width: 20, height: 20 });
    expect(rest).toHaveLength(4);
    expect(overlap(rest)).toBe(false);
    expect(area(rest)).toBe(100 * 100 - 20 * 20);
  });
});
