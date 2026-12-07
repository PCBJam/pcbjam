import { panelDock, type DockRect, type DockRects } from "./panel-dock";

/**
 * The editor's side of docked panels (overlay-system 0009, part A).
 *
 * The schematic and the PCB editor can keep the whole window and make room for a docked side
 * inside their own layout: `kicadSetDockRoom( left, right )` lays an empty placeholder next to
 * the drawing area for each side and answers where it ended up. KiCad's top toolbars and its
 * message panel then span the window, and the shell draws the docked panel on the placeholder.
 *
 * This file asks the editor once at boot whether it can do that (settleDockRoom), and from then
 * on keeps the placeholders as wide as the docked sides (requestDockRoom). An editor without
 * the function, or one that stops answering, leaves the dock in "inset" mode: the editor's box
 * is narrowed, as before 0009.
 *
 * The dock belongs to one editor at a time, the one that asked last. Each editor names itself
 * with an object of its own (its owner): an answer that arrives for an editor that is gone or
 * was replaced changes nothing, and neither does that editor's cleanup.
 */

/** The engine export this needs. Missing on the other tools and on an older engine. */
export interface DockRoomModule {
  /**
   * JSON: `{ ok: true, left, right }` with each side's box or null, `{ ok: false }` on a
   * frame without placeholders. A promise while a file is still opening (the engine queues
   * calls that change its layout).
   */
  kicadSetDockRoom?: (left: number, right: number) => unknown;
}

export interface DockRoomAnswer {
  ok: boolean;
  left: DockRect | null;
  right: DockRect | null;
}

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  !!v && typeof (v as { then?: unknown }).then === "function";

function rectOf(v: unknown): DockRect | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const n = (k: string) => (typeof r[k] === "number" && Number.isFinite(r[k]) ? (r[k] as number) : null);
  const x = n("x");
  const y = n("y");
  const width = n("width");
  const height = n("height");
  if (x === null || y === null || width === null || height === null) return null;
  return { x, y, width, height };
}

/** The engine's answer (a JSON string, or the parsed object of a "pcbjam:dock-rects" event). */
export function parseDockRoomAnswer(raw: unknown): DockRoomAnswer | null {
  let v: unknown = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  return { ok: o.ok === true, left: rectOf(o.left), right: rectOf(o.right) };
}

/**
 * The engine measures from its main window's top left corner (the element registry's
 * coordinates); the panels are placed in the shell's root element, which starts below the
 * maintenance bar when one shows.
 */
export function wxRectToRoot(
  rect: DockRect | null,
  canvasOrigin: { x: number; y: number },
  rootOrigin: { x: number; y: number },
): DockRect | null {
  if (!rect) return null;
  return {
    x: rect.x + canvasOrigin.x - rootOrigin.x,
    y: rect.y + canvasOrigin.y - rootOrigin.y,
    width: rect.width,
    height: rect.height,
  };
}

/** How long a failed driver waits for the editor to take its placeholders away. */
const CLEAR_WAIT_MS = 3000;

/**
 * Sends the docked widths to the engine. One request at a time and the latest widths win: a
 * change that comes while a request is out goes when its answer is in. At most one request per
 * animation frame, which is what dragging a side's edge produces. A call that throws, is
 * rejected or is not confirmed ends the driver: it clears the placeholders and then reports
 * why. A driver that was stopped reports nothing.
 */
export function createDockRoomDriver(opts: {
  call: (left: number, right: number) => unknown;
  onRects: (rects: { left: DockRect | null; right: DockRect | null }) => void;
  onFail: (why: string) => void;
  nextFrame?: (cb: () => void) => void;
  clearWaitMs?: number;
}) {
  const nextFrame = opts.nextFrame ?? ((cb: () => void) => void requestAnimationFrame(cb));
  let want = { left: 0, right: 0 };
  let sent: { left: number; right: number } | null = null;
  let busy = false;
  let frameUsed = false;
  let waiting = false;
  let dead = false;
  let stopped = false;

  const fail = (why: string) => {
    if (dead) return;
    dead = true;
    // The caller narrows the editor's box next. A placeholder still in the layout then takes
    // the docked side's room a second time, so the editor takes them away first and the
    // report waits for that: until it is done, has failed, or has taken too long.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reported = false;
    const report = () => {
      if (reported) return;
      reported = true;
      clearTimeout(timer);
      if (!stopped) opts.onFail(why);
    };
    try {
      const cleared = opts.call(0, 0);
      if (isThenable(cleared)) {
        timer = setTimeout(report, opts.clearWaitMs ?? CLEAR_WAIT_MS);
        Promise.resolve(cleared).then(report, report);
        return;
      }
    } catch {
      /* the engine is gone; nothing left to clear */
    }
    report();
  };

  const pump = () => {
    if (dead || busy) return;
    if (sent && sent.left === want.left && sent.right === want.right) return;
    if (frameUsed) {
      waiting = true;
      return;
    }
    frameUsed = true;
    nextFrame(() => {
      frameUsed = false;
      if (waiting) {
        waiting = false;
        pump();
      }
    });

    busy = true;
    sent = { ...want };
    const done = (raw: unknown) => {
      busy = false;
      if (dead) return;
      const answer = parseDockRoomAnswer(raw);
      if (!answer?.ok) {
        fail("the editor did not confirm the room for the docked panels");
        return;
      }
      opts.onRects({ left: answer.left, right: answer.right });
      pump();
    };
    let answer: unknown;
    try {
      answer = opts.call(sent.left, sent.right);
    } catch (err) {
      busy = false;
      fail(String(err));
      return;
    }
    if (isThenable(answer)) {
      Promise.resolve(answer).then(done, (err) => {
        busy = false;
        fail(String(err));
      });
    } else {
      done(answer);
    }
  };

  return {
    request(left: number, right: number) {
      want = { left: Math.max(0, Math.round(left)), right: Math.max(0, Math.round(right)) };
      pump();
    },
    stop() {
      dead = true;
      stopped = true;
    },
  };
}

type Driver = ReturnType<typeof createDockRoomDriver>;
/** The editor the dock belongs to: the one whose settleDockRoom came last. */
let owner: object | null = null;
let running: { driver: Driver; stop: () => void } | null = null;

/** Ends what runs for whoever had the dock, and goes back to inset mode. */
function end() {
  const was = running;
  running = null;
  was?.driver.stop();
  was?.stop();
  panelDock.setMode("inset");
}

function origins(): { canvas: { x: number; y: number }; root: { x: number; y: number } } | null {
  const canvas = document.getElementById("canvas");
  const root = document.querySelector("[data-dock-root]");
  if (!canvas || !root) return null;
  const c = canvas.getBoundingClientRect();
  const r = root.getBoundingClientRect();
  return { canvas: { x: c.left, y: c.top }, root: { x: r.left, y: r.top } };
}

function store(rects: { left: DockRect | null; right: DockRect | null }) {
  const o = origins();
  if (!o) return;
  const next: DockRects = {
    left: wxRectToRoot(rects.left, o.canvas, o.root),
    right: wxRectToRoot(rects.right, o.canvas, o.root),
  };
  panelDock.setRects(next);
}

/**
 * Asked once, at the end of the boot while the boot cover is still up: can this editor make
 * room for docked panels inside its own layout? Yes puts the dock in spacer mode and starts
 * the driver. No (another tool, an older engine, no answer in time) leaves inset mode.
 *
 * `by` is the asking editor's owner object (see the top of the file), the one it hands to
 * stopDockRoom when it goes away. The dock is its from this call on. If it is no longer its
 * when the editor's answer is in, the answer is dropped and this answers false.
 */
export async function settleDockRoom(
  mod: DockRoomModule | null | undefined,
  by: object,
  opts: { log?: (line: string) => void; timeoutMs?: number } = {},
): Promise<boolean> {
  const log = opts.log ?? (() => {});
  end();
  owner = by;
  const call = mod?.kicadSetDockRoom;
  if (typeof call !== "function") return false;

  let raw: unknown;
  try {
    raw = call.call(mod, 0, 0);
    if (isThenable(raw)) {
      const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), opts.timeoutMs ?? 10_000));
      raw = await Promise.race([Promise.resolve(raw), late]);
    }
  } catch (err) {
    if (owner === by) log(`[dock-room] kicadSetDockRoom failed: ${String(err)}`);
    return false;
  }
  // The editor went away, or another one asked, while this answer was on its way.
  if (owner !== by) return false;
  if (!parseDockRoomAnswer(raw)?.ok) {
    log("[dock-room] this editor narrows its window for docked panels");
    return false;
  }

  const driver = createDockRoomDriver({
    call: (left, right) => call.call(mod, left, right),
    onRects: store,
    onFail: (why) => {
      if (owner !== by) return;
      log(`[dock-room] back to the narrowed window: ${why}`);
      end();
      // The editor's box gets its inset back in the next render; wx reads the box on a resize.
      requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
    },
  });
  // The window was resized, a toolbar changed its height, a pane of KiCad's was moved.
  const onRects = (ev: Event) => {
    const answer = parseDockRoomAnswer((ev as CustomEvent<unknown>).detail);
    if (answer) store({ left: answer.left, right: answer.right });
  };
  window.addEventListener("pcbjam:dock-rects", onRects);
  running = { driver, stop: () => window.removeEventListener("pcbjam:dock-rects", onRects) };
  panelDock.setMode("spacer");
  log("[dock-room] docked panels sit below the top toolbars");
  return true;
}

/** The docked sides' widths changed (spacer mode; a no-op in inset mode). */
export function requestDockRoom(left: number, right: number) {
  running?.driver.request(left, right);
}

/**
 * The editor `by` is going away: back to inset mode. Does nothing if the dock is another
 * editor's by now.
 */
export function stopDockRoom(by: object) {
  if (owner !== by) return;
  owner = null;
  end();
}
