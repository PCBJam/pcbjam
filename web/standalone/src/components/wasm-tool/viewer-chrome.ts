/**
 * Fork on edit (project-page 0006): what a view-only session with the fork
 * offer shows of KiCad's own interface. Settled once, at the end of the boot,
 * while the boot cover is still up, so no input meets a half-applied state.
 *
 * - "toolbars": KiCad's menu bar, toolbars and status bar, with every side
 *   panel closed and the editing controls greyed out (the engine's viewer
 *   layout). Only when the engine confirms that it applied all of it.
 * - "bare": the canvas alone, as for every other viewer.
 *
 * When neither is confirmed the boot fails: a locked session never shows
 * KiCad's full interface, because its side panels edit without asking the lock.
 *
 * "Side panel" means a pane of KiCad's own window. The page's own panels over
 * the editor (Inspector, Layers, Sheets, the Simulation parts list, the serial
 * console, a run's notices) are not part of either layout and stay as they
 * are: a view-only session runs a live simulation like any other (D10).
 */
export type ViewerChrome = "toolbars" | "bare";

/** The engine exports this module needs. All optional: an older engine lacks the layout. */
export interface ViewerChromeModule {
  /** 1 or more: the engine reports blocked actions and puts the layout back after a toolbar rebuild. */
  kicadViewerLayoutVersion?: () => unknown;
  /** Applies the viewer layout. True only when all of it holds. */
  kicadSetViewerLayout?: () => unknown;
  /** `false`: the canvas alone. True when applied. */
  kicadSetChrome?: (show: boolean) => unknown;
}

/** The first engine version whose viewer layout this shell can rely on. */
export const VIEWER_LAYOUT_VERSION = 1;

export function engineHasViewerLayout(mod: ViewerChromeModule | null | undefined): boolean {
  if (!mod || typeof mod.kicadSetViewerLayout !== "function" || typeof mod.kicadViewerLayoutVersion !== "function") {
    return false;
  }
  try {
    const version = mod.kicadViewerLayoutVersion();
    return typeof version === "number" && version >= VIEWER_LAYOUT_VERSION;
  } catch {
    return false;
  }
}

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  !!v && typeof (v as { then?: unknown }).then === "function";

/**
 * Settle the chrome of a view-only session. `toolbars` says whether the
 * toolbars are wanted at all (the caller knows whether the collab binding is
 * attached and whether this window starts with its interface hidden).
 *
 * The editor frame can come up a moment after the boot's last wait, and both
 * bindings refuse until it exists: they are tried again until one confirms or
 * the time is up. A binding that throws counts as not confirmed.
 */
export async function settleViewerChrome(
  mod: ViewerChromeModule | null | undefined,
  opts: {
    toolbars: boolean;
    timeoutMs?: number;
    pollMs?: number;
    log?: (line: string) => void;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<ViewerChrome> {
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = opts.log ?? (() => {});
  const deadline = now() + (opts.timeoutMs ?? 30_000);
  const pollMs = opts.pollMs ?? 300;
  const wantToolbars = opts.toolbars && engineHasViewerLayout(mod);

  /**
   * The answer of a binding. Both setters are on the engine's queue of calls
   * that change it: with the engine idle they answer at once, and behind a file
   * that is still opening they answer with a promise. That one is waited for,
   * no longer than the time left, so that one call is out at a time and no
   * second one is queued behind it. A rejected call counts as not confirmed.
   * `onLate` gets an answer that comes after the time was up.
   */
  const confirmed = async (what: string, answer: unknown, onLate?: (v: unknown) => void): Promise<boolean> => {
    if (!isThenable(answer)) return answer === true;
    let late = false;
    const settled = Promise.resolve(answer).then(
      (v) => {
        if (late) onLate?.(v);
        return v === true;
      },
      (err) => {
        log(`[viewer-chrome] ${what} failed: ${String(err)}`);
        return false;
      },
    );
    const got = await Promise.race([settled, sleep(Math.max(0, deadline - now())).then(() => null)]);
    if (got === null) late = true;
    return got === true;
  };

  const hide = async (): Promise<boolean> => {
    let answer: unknown = false;
    try {
      answer = mod?.kicadSetChrome?.(false);
    } catch (err) {
      log(`[viewer-chrome] kicadSetChrome failed: ${String(err)}`);
      return false;
    }
    return confirmed("kicadSetChrome", answer);
  };

  for (;;) {
    if (wantToolbars) {
      let answer: unknown = false;
      try {
        answer = mod!.kicadSetViewerLayout!();
      } catch (err) {
        log(`[viewer-chrome] kicadSetViewerLayout failed: ${String(err)}`);
      }
      // An answer after the time was up must not bring the toolbars back.
      const applied = await confirmed("kicadSetViewerLayout", answer, (v) => {
        if (v === true) void hide();
      });
      if (applied) {
        log("[viewer-chrome] viewer layout applied: toolbars, menu bar and status bar");
        return "toolbars";
      }
    }
    if (await hide()) {
      log(
        wantToolbars
          ? "[viewer-chrome] the viewer layout was not confirmed: canvas only"
          : "[viewer-chrome] canvas only",
      );
      return "bare";
    }
    if (now() >= deadline) throw new Error("the view-only layout did not apply");
    await sleep(pollMs);
  }
}
