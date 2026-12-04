import { describe, expect, it } from "vitest";
import { createDockRoomDriver, parseDockRoomAnswer, wxRectToRoot } from "./dock-room";

const box = (x: number, width: number) => ({ x, y: 53, width, height: 800 });
const ok = (left: number, right: number) =>
  JSON.stringify({ ok: true, left: left ? box(0, left) : null, right: right ? box(1400 - right, right) : null });

/** A driver whose animation frames run when the test says so. */
function harness(call: (left: number, right: number) => unknown) {
  const frames: Array<() => void> = [];
  const calls: Array<[number, number]> = [];
  const rects: unknown[] = [];
  const fails: string[] = [];
  const driver = createDockRoomDriver({
    call: (left, right) => {
      calls.push([left, right]);
      return call(left, right);
    },
    onRects: (r) => rects.push(r),
    onFail: (why) => fails.push(why),
    nextFrame: (cb) => void frames.push(cb),
  });
  const frame = () => frames.splice(0).forEach((cb) => cb());
  return { driver, calls, rects, fails, frame };
}

describe("parseDockRoomAnswer", () => {
  it("reads the engine's JSON and an event's object", () => {
    expect(parseDockRoomAnswer(ok(360, 0))).toEqual({ ok: true, left: box(0, 360), right: null });
    expect(parseDockRoomAnswer({ left: null, right: box(1040, 360) })).toEqual({ ok: false, left: null, right: box(1040, 360) });
    expect(parseDockRoomAnswer('{"ok":false}')).toEqual({ ok: false, left: null, right: null });
  });

  it("answers null for what is not an answer, and drops a box that is not one", () => {
    expect(parseDockRoomAnswer("not json")).toBeNull();
    expect(parseDockRoomAnswer(undefined)).toBeNull();
    expect(parseDockRoomAnswer(true)).toBeNull();
    expect(parseDockRoomAnswer({ ok: true, left: { x: 0, y: 0, width: "360" }, right: null })).toEqual({ ok: true, left: null, right: null });
  });
});

describe("wxRectToRoot", () => {
  it("moves a box from the main window's corner to the shell's root", () => {
    // no maintenance bar: both start at the window's corner
    expect(wxRectToRoot(box(1040, 360), { x: 0, y: 0 }, { x: 0, y: 0 })).toEqual(box(1040, 360));
    // the bar is up: the root and the main window both start 40 px down, the box stays
    expect(wxRectToRoot(box(1040, 360), { x: 0, y: 40 }, { x: 0, y: 40 })).toEqual(box(1040, 360));
    // a main window that does not start at the root's corner
    expect(wxRectToRoot(box(0, 360), { x: 10, y: 60 }, { x: 0, y: 40 })).toEqual({ x: 10, y: 73, width: 360, height: 800 });
    expect(wxRectToRoot(null, { x: 0, y: 0 }, { x: 0, y: 0 })).toBeNull();
  });
});

describe("createDockRoomDriver", () => {
  it("sends the widths at once and hands the boxes on", () => {
    const h = harness(ok);
    h.driver.request(0, 360);
    expect(h.calls).toEqual([[0, 360]]);
    expect(h.rects).toEqual([{ left: null, right: box(1040, 360) }]);
    expect(h.fails).toEqual([]);
  });

  it("does not ask again for the widths the editor already has", () => {
    const h = harness(ok);
    h.driver.request(0, 360);
    h.frame();
    h.driver.request(0, 360);
    expect(h.calls).toEqual([[0, 360]]);
  });

  it("sends at most one request per animation frame, and the latest widths win", () => {
    const h = harness(ok);
    h.driver.request(0, 300);
    h.driver.request(0, 310);
    h.driver.request(0, 320);
    expect(h.calls).toEqual([[0, 300]]);
    h.frame();
    expect(h.calls).toEqual([[0, 300], [0, 320]]);
    h.frame();
    expect(h.calls).toHaveLength(2);
  });

  it("waits for an answer that is a promise before it sends the next widths", async () => {
    let resolve!: (v: string) => void;
    const h = harness((left, right) =>
      left === 0 && right === 360 ? new Promise<string>((r) => (resolve = r)) : ok(left, right),
    );
    h.driver.request(0, 360);
    h.frame();
    // the panel floats again while the editor is still busy with the file
    h.driver.request(0, 0);
    h.frame();
    expect(h.calls).toEqual([[0, 360]]);
    resolve(ok(0, 360));
    await Promise.resolve();
    await Promise.resolve();
    expect(h.calls).toEqual([[0, 360], [0, 0]]);
    expect(h.rects.at(-1)).toEqual({ left: null, right: null });
    expect(h.fails).toEqual([]);
  });

  it("gives up when the editor does not confirm: clears the placeholders and says why", () => {
    const h = harness((left, right) => (left || right ? '{"ok":false}' : ok(0, 0)));
    h.driver.request(360, 0);
    expect(h.calls).toEqual([[360, 0], [0, 0]]);
    expect(h.fails).toHaveLength(1);
    h.frame();
    h.driver.request(300, 0);
    expect(h.calls).toHaveLength(2);
  });

  it("gives up when the call throws or is rejected", async () => {
    const thrown = harness((left) => {
      if (left) throw new Error("boom");
      return ok(0, 0);
    });
    thrown.driver.request(360, 0);
    expect(thrown.fails).toEqual(["Error: boom"]);

    const rejected = harness((left) => (left ? Promise.reject(new Error("gone")) : ok(0, 0)));
    rejected.driver.request(360, 0);
    await Promise.resolve();
    await Promise.resolve();
    expect(rejected.fails).toEqual(["Error: gone"]);
  });

  it("sends nothing after it was stopped", () => {
    const h = harness(ok);
    h.driver.stop();
    h.driver.request(360, 0);
    expect(h.calls).toEqual([]);
  });
});
