import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDockRoomDriver,
  parseDockRoomAnswer,
  requestDockRoom,
  settleDockRoom,
  stopDockRoom,
  wxRectToRoot,
} from "./dock-room";
import { panelDock } from "./panel-dock";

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

  it("reports a failure only once the editor has taken the placeholders away", async () => {
    let cleared!: (v: string) => void;
    const h = harness((left, right) =>
      left || right ? '{"ok":false}' : new Promise<string>((r) => (cleared = r)),
    );
    h.driver.request(360, 0);
    expect(h.calls).toEqual([[360, 0], [0, 0]]);
    // the placeholder is still in the editor's layout: narrowing now would take the room twice
    expect(h.fails).toEqual([]);
    cleared(ok(0, 0));
    await Promise.resolve();
    await Promise.resolve();
    expect(h.fails).toHaveLength(1);
  });

  it("reports the failure when the clearing is rejected, or takes too long", async () => {
    const rejected = harness((left, right) => (left || right ? '{"ok":false}' : Promise.reject(new Error("gone"))));
    rejected.driver.request(360, 0);
    await Promise.resolve();
    await Promise.resolve();
    expect(rejected.fails).toHaveLength(1);

    vi.useFakeTimers();
    try {
      const silent = harness((left, right) => (left || right ? '{"ok":false}' : new Promise<string>(() => {})));
      silent.driver.request(360, 0);
      expect(silent.fails).toEqual([]);
      vi.advanceTimersByTime(3000);
      expect(silent.fails).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports nothing when it was stopped while the placeholders were being taken away", async () => {
    let cleared!: (v: string) => void;
    const h = harness((left, right) =>
      left || right ? '{"ok":false}' : new Promise<string>((r) => (cleared = r)),
    );
    h.driver.request(360, 0);
    h.driver.stop();
    cleared(ok(0, 0));
    await Promise.resolve();
    await Promise.resolve();
    expect(h.fails).toEqual([]);
  });
});

describe("settleDockRoom", () => {
  /** An editor whose answers come when the test says so. */
  function editor() {
    const calls: Array<[number, number]> = [];
    const pending: Array<(v: string) => void> = [];
    const mod = {
      kicadSetDockRoom(left: number, right: number) {
        calls.push([left, right]);
        return new Promise<string>((resolve) => pending.push(resolve));
      },
    };
    /** Answers the oldest call that is still open. */
    const answer = (raw: string) => pending.shift()!(raw);
    return { mod, calls, answer };
  }

  /** The window's "pcbjam:dock-rects" listeners, counted. */
  let listeners: number;

  beforeEach(() => {
    listeners = 0;
    vi.stubGlobal("window", {
      addEventListener: () => void listeners++,
      removeEventListener: () => void listeners--,
      dispatchEvent: () => true,
    });
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => (cb(), 0));
    // the boxes are not looked at here: no canvas, nothing stored
    vi.stubGlobal("document", { getElementById: () => null, querySelector: () => null });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("puts the dock in spacer mode for an editor that confirms, and back when it goes", async () => {
    const a = editor();
    const owner = {};
    const settled = settleDockRoom(a.mod, owner);
    a.answer(ok(0, 0));
    expect(await settled).toBe(true);
    expect(panelDock.mode()).toBe("spacer");
    expect(listeners).toBe(1);

    stopDockRoom(owner);
    expect(panelDock.mode()).toBe("inset");
    expect(listeners).toBe(0);
  });

  it("leaves inset mode for an editor without the function, or one that says no", async () => {
    expect(await settleDockRoom({}, {})).toBe(false);
    expect(await settleDockRoom({ kicadSetDockRoom: () => '{"ok":false}' }, {})).toBe(false);
    expect(panelDock.mode()).toBe("inset");
    expect(listeners).toBe(0);
  });

  it("drops an answer that comes for an editor that is gone, and that editor's cleanup", async () => {
    const a = editor();
    const b = editor();
    const ownerA = {};
    const ownerB = {};

    // A asks, and is closed before its editor has answered
    const settledA = settleDockRoom(a.mod, ownerA);
    stopDockRoom(ownerA);

    // B boots and gets the dock
    const settledB = settleDockRoom(b.mod, ownerB);
    b.answer(ok(0, 0));
    expect(await settledB).toBe(true);
    expect(panelDock.mode()).toBe("spacer");

    // A's answer comes in now, and A's boot cleans up after itself once more
    a.answer(ok(0, 0));
    expect(await settledA).toBe(false);
    stopDockRoom(ownerA);

    // the dock is still B's: spacer mode, one listener, and its widths reach B's editor
    expect(panelDock.mode()).toBe("spacer");
    expect(listeners).toBe(1);
    requestDockRoom(0, 360);
    expect(b.calls.at(-1)).toEqual([0, 360]);
    expect(a.calls).toEqual([[0, 0]]);

    stopDockRoom(ownerB);
    expect(panelDock.mode()).toBe("inset");
    expect(listeners).toBe(0);
  });

  it("drops an answer that comes after another editor asked", async () => {
    const a = editor();
    const b = editor();
    const ownerA = {};
    const ownerB = {};

    const settledA = settleDockRoom(a.mod, ownerA);
    const settledB = settleDockRoom(b.mod, ownerB);
    a.answer(ok(0, 0));
    expect(await settledA).toBe(false);
    expect(panelDock.mode()).toBe("inset");

    b.answer(ok(0, 0));
    expect(await settledB).toBe(true);
    expect(listeners).toBe(1);
    stopDockRoom(ownerB);
  });

  it("goes back to inset mode when the editor stops confirming", async () => {
    const a = editor();
    const owner = {};
    const settled = settleDockRoom(a.mod, owner);
    a.answer(ok(0, 0));
    await settled;

    requestDockRoom(0, 360);
    a.answer('{"ok":false}');
    await Promise.resolve();
    await Promise.resolve();
    // the placeholders are being taken away: still spacer mode
    expect(a.calls).toEqual([[0, 0], [0, 360], [0, 0]]);
    expect(panelDock.mode()).toBe("spacer");
    a.answer(ok(0, 0));
    await Promise.resolve();
    await Promise.resolve();
    expect(panelDock.mode()).toBe("inset");
    expect(listeners).toBe(0);
    stopDockRoom(owner);
  });
});
