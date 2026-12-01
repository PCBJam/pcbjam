import { describe, expect, it } from "vitest";
import { engineHasViewerLayout, settleViewerChrome, type ViewerChromeModule } from "./viewer-chrome";

/** A clock that only moves when the code under test sleeps. */
function clock() {
  let t = 0;
  return {
    now: () => t,
    sleep: (ms: number) => {
      t += ms;
      return Promise.resolve();
    },
  };
}

const engine = (over: Partial<ViewerChromeModule> = {}): ViewerChromeModule & { calls: string[] } => {
  const calls: string[] = [];
  return {
    calls,
    kicadViewerLayoutVersion: () => 1,
    kicadSetViewerLayout: () => {
      calls.push("layout");
      return true;
    },
    kicadSetChrome: (show: boolean) => {
      calls.push(show ? "show" : "hide");
      return true;
    },
    ...over,
  };
};

describe("engineHasViewerLayout", () => {
  it("needs the binding and a version it knows", () => {
    expect(engineHasViewerLayout(engine())).toBe(true);
    expect(engineHasViewerLayout(engine({ kicadViewerLayoutVersion: () => 0 }))).toBe(false);
    expect(engineHasViewerLayout(engine({ kicadViewerLayoutVersion: undefined }))).toBe(false);
    expect(engineHasViewerLayout(engine({ kicadSetViewerLayout: undefined }))).toBe(false);
    expect(
      engineHasViewerLayout(
        engine({
          kicadViewerLayoutVersion: () => {
            throw new Error("no");
          },
        }),
      ),
    ).toBe(false);
    expect(engineHasViewerLayout(undefined)).toBe(false);
  });
});

describe("settleViewerChrome", () => {
  it("shows the toolbars when the engine confirms the layout", async () => {
    const mod = engine();
    expect(await settleViewerChrome(mod, { toolbars: true, ...clock() })).toBe("toolbars");
    expect(mod.calls).toEqual(["layout"]);
  });

  it("is the bare viewer when the toolbars are not wanted, and never asks for the full interface", async () => {
    const mod = engine();
    expect(await settleViewerChrome(mod, { toolbars: false, ...clock() })).toBe("bare");
    expect(mod.calls).toEqual(["hide"]);
  });

  it("is the bare viewer on an older engine", async () => {
    const mod = engine({ kicadViewerLayoutVersion: undefined });
    expect(await settleViewerChrome(mod, { toolbars: true, ...clock() })).toBe("bare");
    expect(mod.calls).toEqual(["hide"]);
  });

  it("falls back to the bare viewer when the layout is not confirmed or throws", async () => {
    const refused = engine({ kicadSetViewerLayout: () => false });
    expect(await settleViewerChrome(refused, { toolbars: true, ...clock() })).toBe("bare");
    expect(refused.calls).toEqual(["hide"]);

    const throws = engine({
      kicadSetViewerLayout: () => {
        throw new Error("trap");
      },
    });
    expect(await settleViewerChrome(throws, { toolbars: true, ...clock() })).toBe("bare");
  });

  it("waits for a frame that comes up late", async () => {
    let frame = false;
    const mod = engine({
      kicadSetViewerLayout: () => frame,
      kicadSetChrome: () => {
        // The third poll finds the frame; this hide still refuses, the next layout call succeeds.
        const had = frame;
        tries += 1;
        if (tries === 3) frame = true;
        return had;
      },
    });
    let tries = 0;
    expect(await settleViewerChrome(mod, { toolbars: true, ...clock() })).toBe("toolbars");
    expect(tries).toBe(3);
  });

  it("fails when neither the layout nor the hide is confirmed in time", async () => {
    const mod = engine({ kicadSetViewerLayout: () => false, kicadSetChrome: () => false });
    await expect(settleViewerChrome(mod, { toolbars: true, timeoutMs: 1000, ...clock() })).rejects.toThrow(
      "the view-only layout did not apply",
    );
    const throws = engine({
      kicadSetChrome: () => {
        throw new Error("trap");
      },
    });
    await expect(settleViewerChrome(throws, { toolbars: false, timeoutMs: 600, ...clock() })).rejects.toThrow();
    await expect(settleViewerChrome(undefined, { toolbars: true, timeoutMs: 600, ...clock() })).rejects.toThrow();
  });

  it("takes the toolbars away again when a layout answer arrives after the time was up", async () => {
    let answer!: (v: boolean) => void;
    const mod = engine({
      kicadSetViewerLayout: () => new Promise<boolean>((resolve) => (answer = resolve)),
    });
    const c = clock();
    // The answer does not come within the time: the session is the bare viewer.
    expect(await settleViewerChrome(mod, { toolbars: true, timeoutMs: 500, ...c })).toBe("bare");
    expect(mod.calls).toEqual(["hide"]);
    answer(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(mod.calls).toEqual(["hide", "hide"]);
  });

  // The engine queues both setters behind a file that is still opening and answers with a
  // promise then (the scheduler shim). That is an answer to wait for, not a refusal.
  it("waits for a queued hide, and asks once", async () => {
    let answer!: (v: boolean) => void;
    const mod = engine({ kicadSetViewerLayout: undefined });
    mod.kicadSetChrome = (show: boolean) => {
      mod.calls.push(show ? "show" : "hide");
      return new Promise<boolean>((resolve) => (answer = resolve));
    };
    const settled = settleViewerChrome(mod, { toolbars: false, timeoutMs: 60_000 });
    await Promise.resolve();
    answer(true);
    expect(await settled).toBe("bare");
    expect(mod.calls).toEqual(["hide"]);
  });

  it("takes a queued hide that is rejected for not confirmed, and asks again", async () => {
    const lines: string[] = [];
    let tries = 0;
    const mod = engine();
    mod.kicadSetChrome = () => (++tries === 1 ? Promise.reject(new Error("trap")) : true);
    // The real clock: the test clock would spend the whole time in the wait for the answer.
    expect(await settleViewerChrome(mod, { toolbars: false, log: (l) => lines.push(l), pollMs: 1 })).toBe("bare");
    expect(tries).toBe(2);
    expect(lines.join("\n")).toContain("kicadSetChrome failed: Error: trap");
  });

  it("fails when a queued hide never answers in time", async () => {
    const mod = engine({ kicadSetViewerLayout: () => false });
    mod.kicadSetChrome = () => {
      mod.calls.push("hide");
      return new Promise<boolean>(() => {});
    };
    await expect(settleViewerChrome(mod, { toolbars: true, timeoutMs: 900, ...clock() })).rejects.toThrow(
      "the view-only layout did not apply",
    );
    // One call was out the whole time: no second hide was queued behind it.
    expect(mod.calls).toEqual(["hide"]);
  });

  it("takes a queued layout answer in time, and a rejected one for not confirmed", async () => {
    const queued = engine({ kicadSetViewerLayout: () => Promise.resolve(true) });
    expect(await settleViewerChrome(queued, { toolbars: true, timeoutMs: 60_000 })).toBe("toolbars");
    expect(queued.calls).toEqual([]);
    const rejected = engine({ kicadSetViewerLayout: () => Promise.reject(new Error("trap")) });
    expect(await settleViewerChrome(rejected, { toolbars: true, timeoutMs: 60_000 })).toBe("bare");
    expect(rejected.calls).toEqual(["hide"]);
  });
});
