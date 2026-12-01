import { beforeEach, describe, expect, it, vi } from "vitest";

// The manager orchestrates connect/bind lifecycle; mock its collaborators so the test
// exercises ONLY the warm-pool + active-binding-swap logic (no yjs, no wasm bridge).
const { connectKicadDoc, bindKicadCollab, moduleItemsBridge } = vi.hoisted(() => ({
  connectKicadDoc: vi.fn(),
  bindKicadCollab: vi.fn(),
  moduleItemsBridge: vi.fn(),
}));

vi.mock("./index", () => ({ connectKicadDoc }));
vi.mock("./kicad-binding", () => ({ bindKicadCollab, moduleItemsBridge }));
const { ydocHasState, syncLayoutToY, fileToDoc, libObservers } = vi.hoisted(() => ({
  ydocHasState: vi.fn(() => false),
  syncLayoutToY: vi.fn(() => true),
  fileToDoc: vi.fn((t: string) => ({ text: t })),
  /** Parked-room kdoc_libsymbols observers, keyed by (fake) doc. */
  libObservers: new Map<unknown, Set<(ev: unknown, txn: unknown) => void>>(),
}));
vi.mock("@pcbjam/shared", () => ({
  // The real helper bounds concurrency; these tests use a handful of sheets.
  mapLimit: <T, R>(items: readonly T[], _limit: number, fn: (item: T, i: number) => Promise<R>) =>
    Promise.all(items.map(fn)),
  collabRoomId: (s: string, p: string, d: string) => `${s}:${p}:${d}`,
  ydocHasState,
  syncLayoutToY,
  fileToDoc,
  SCH_ROOT_EMBEDDED_HEADS: new Set(["embedded_fonts", "embedded_files"]),
  EMBEDDED_FILES_ROOM_BUDGET: 16 * 1024 * 1024,
  kicadLibSymbolsMap: (doc: unknown) => ({
    observe: (cb: (ev: unknown, txn: unknown) => void) => {
      const set = libObservers.get(doc) ?? new Set();
      set.add(cb);
      libObservers.set(doc, set);
    },
    unobserve: (cb: (ev: unknown, txn: unknown) => void) => libObservers.get(doc)?.delete(cb),
  }),
}));

import { createSheetCollabManager } from "./sheet-manager";
import { setViewerLocalChangeListener } from "./local-change";

interface FakeDoc {
  on: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  /** Simulate a remote update arriving over the (warm) provider while parked. */
  emitRemote: () => void;
}
interface FakeSession {
  room: string;
  doc: FakeDoc;
  provider: { destroy: ReturnType<typeof vi.fn> };
}
interface FakeBinding {
  seed: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  lastSeedOpts?: unknown;
}

let sessions: FakeSession[];
let bindings: FakeBinding[];

function makeDoc(): FakeDoc {
  const handlers = new Set<() => void>();
  return {
    on: vi.fn((ev: string, cb: () => void) => {
      if (ev === "update") handlers.add(cb);
    }),
    off: vi.fn((_ev: string, cb: () => void) => {
      handlers.delete(cb);
    }),
    destroy: vi.fn(),
    emitRemote: () => handlers.forEach((h) => h()),
  };
}

function makeManager() {
  return createSheetCollabManager({
    mod: {} as never,
    win: {} as never,
    scopeId: "S",
    projectId: "P",
    provider: { kind: "none" } as never,
    seedDocForPath: () => undefined,
    log: () => {},
  });
}

beforeEach(() => {
  sessions = [];
  bindings = [];
  connectKicadDoc.mockReset();
  bindKicadCollab.mockReset();
  moduleItemsBridge.mockReset();

  connectKicadDoc.mockImplementation(async ({ room }: { room: string }) => {
    const session: FakeSession = { room, doc: makeDoc(), provider: { destroy: vi.fn() } };
    sessions.push(session);
    return session;
  });
  bindKicadCollab.mockImplementation(() => {
    const b: FakeBinding = {
      seed: vi.fn((_seedDoc: unknown, opts?: unknown) => {
        b.lastSeedOpts = opts;
      }),
      destroy: vi.fn(),
    };
    bindings.push(b);
    return b;
  });
  moduleItemsBridge.mockImplementation(() => ({
    snapshotItems: vi.fn(),
    applyItems: vi.fn(),
    onItems: vi.fn(),
  }));
});

describe("sheet-manager warm pool", () => {
  it("warms each sheet once and dedups re-warming", async () => {
    const m = makeManager();
    await m.connectAll(["a.kicad_sch", "b.kicad_sch"]);
    expect(connectKicadDoc).toHaveBeenCalledTimes(2);
    await m.connectAll(["a.kicad_sch"]); // already warm — no reconnect
    expect(connectKicadDoc).toHaveBeenCalledTimes(2);
  });

  it("binds each room with its own sheetPath (apply envelope tag, bug 07 UP side)", async () => {
    const m = makeManager();
    await m.switchTo("a.kicad_sch");
    await m.switchTo("sub/b.kicad_sch");
    expect(bindKicadCollab.mock.calls.map((c) => (c[2] as { sheetPath?: string }).sheetPath)).toEqual([
      "a.kicad_sch",
      "sub/b.kicad_sch",
    ]);
  });

  it("first switch binds + seeds the active sheet", async () => {
    const m = makeManager();
    await m.switchTo("a.kicad_sch");
    expect(bindKicadCollab).toHaveBeenCalledTimes(1);
    expect(bindings[0]!.seed).toHaveBeenCalledTimes(1);
    expect(m.active()?.sheetPath).toBe("a.kicad_sch");
  });

  it("switching detaches the old binding but keeps every provider warm", async () => {
    const m = makeManager();
    await m.switchTo("a.kicad_sch");
    await m.switchTo("b.kicad_sch");

    expect(bindings[0]!.destroy).toHaveBeenCalledTimes(1); // old binding detached
    expect(bindKicadCollab).toHaveBeenCalledTimes(2); // new binding for b
    // No provider is torn down on a switch — that's the whole point of the warm pool.
    expect(sessions.every((s) => s.provider.destroy.mock.calls.length === 0)).toBe(true);
  });

  it("re-warms each sheet exactly once across repeated switches", async () => {
    const m = makeManager();
    await m.switchTo("a.kicad_sch");
    await m.switchTo("b.kicad_sch");
    await m.switchTo("a.kicad_sch");
    // a + b connected once each; the revisit reuses the warm room.
    expect(connectKicadDoc).toHaveBeenCalledTimes(2);
  });

  it("a clean revisit rebinds WITHOUT re-applying (baseline-only)", async () => {
    const m = makeManager();
    await m.switchTo("a.kicad_sch");
    await m.switchTo("b.kicad_sch");
    await m.switchTo("a.kicad_sch"); // no remote change arrived while parked
    expect(bindings.at(-1)!.lastSeedOpts).toEqual({ editorMatchesDoc: true });
  });

  it("a remote edit while parked forces a catch-up adopt on revisit", async () => {
    const m = makeManager();
    await m.switchTo("a.kicad_sch");
    const aDoc = sessions[0]!.doc;
    await m.switchTo("b.kicad_sch"); // parks a, starts its update watch
    aDoc.emitRemote(); // remote edit lands on the parked doc
    await m.switchTo("a.kicad_sch");
    expect(bindings.at(-1)!.lastSeedOpts).toEqual({
      editorMatchesDoc: false,
      refreshLibIds: new Set(),
    });
  });

  it("a REMOTE definition change while parked is handed to the catch-up adopt (2026-09-21 audit)", async () => {
    const m = makeManager();
    await m.switchTo("a.kicad_sch");
    const aDoc = sessions[0]!.doc;
    await m.switchTo("b.kicad_sch");
    const fire = (keys: string[], local: boolean) =>
      libObservers.get(aDoc)!.forEach((cb) => cb({ keysChanged: new Set(keys) }, { local }));
    fire(["Device:R"], false);
    fire(["Device:C"], true); // our own save-sync — the editor already holds it
    aDoc.emitRemote();
    await m.switchTo("a.kicad_sch");
    expect(bindings.at(-1)!.lastSeedOpts).toEqual({
      editorMatchesDoc: false,
      refreshLibIds: new Set(["Device:R"]),
    });
    expect(libObservers.get(aDoc)!.size).toBe(0); // watch detached on rebind
  });

  it("invalidate drops a PARKED room (reconnects fresh on the next switch) but never the bound one", async () => {
    const m = makeManager();
    await m.connectAll(["a.kicad_sch", "b.kicad_sch"]);
    await m.switchTo("a.kicad_sch");
    expect(sessions.length).toBe(2);
    m.invalidate("a.kicad_sch"); // bound → untouched
    expect(sessions[0]!.provider.destroy).not.toHaveBeenCalled();
    m.invalidate("b.kicad_sch"); // parked → dropped
    expect(sessions[1]!.provider.destroy).toHaveBeenCalled();
    expect(sessions[1]!.doc.destroy).toHaveBeenCalled();
    await m.switchTo("b.kicad_sch");
    expect(sessions.length).toBe(3);
    expect(sessions[2]!.room).toBe("S:P:b.kicad_sch");
    m.invalidate("unknown.kicad_sch"); // no-op
  });

  it("onboard connects a mid-session sheet exactly once", async () => {
    const m = makeManager();
    await m.onboard("new.kicad_sch");
    await m.onboard("new.kicad_sch");
    expect(connectKicadDoc).toHaveBeenCalledTimes(1);
  });

  it("destroy tears down every provider and doc", async () => {
    const m = makeManager();
    await m.connectAll(["a.kicad_sch", "b.kicad_sch"]);
    await m.switchTo("a.kicad_sch");
    m.destroy();
    expect(sessions).toHaveLength(2);
    for (const s of sessions) {
      expect(s.provider.destroy).toHaveBeenCalledTimes(1);
      expect(s.doc.destroy).toHaveBeenCalledTimes(1);
    }
    expect(m.active()).toBeNull();
  });

  it("uses the pre-connected entry session (ydoc mode) instead of reconnecting", async () => {
    const entryDoc = makeDoc();
    const entrySession: FakeSession = {
      room: "S:P:root.kicad_sch",
      doc: entryDoc,
      provider: { destroy: vi.fn() },
    };
    const m = createSheetCollabManager({
      mod: {} as never,
      win: {} as never,
      scopeId: "S",
      projectId: "P",
      provider: { kind: "none" } as never,
      seedDocForPath: () => undefined,
      log: () => {},
      initial: {
        sheetPath: "root.kicad_sch",
        session: entrySession as never,
        editorMatchesDoc: true,
      },
    });
    await m.switchTo("root.kicad_sch");
    expect(connectKicadDoc).not.toHaveBeenCalled(); // entry room already connected
    // The ydoc-entry seed is baseline-only (its file was materialized from the doc).
    expect(bindings[0]!.lastSeedOpts).toEqual({ editorMatchesDoc: true });
  });
});

describe("sheet-manager layout save-sync (hollow-room guard)", () => {
  beforeEach(() => {
    ydocHasState.mockReset().mockReturnValue(false);
    syncLayoutToY.mockReset().mockReturnValue(true);
  });

  it("skips a warmed-but-never-entered sheet whose doc is empty (save-all before first entry)", async () => {
    const m = makeManager();
    await m.connectAll(["root.kicad_sch", "Headers.kicad_sch"]);
    await m.switchTo("root.kicad_sch");
    // KiCad's SaveProject writes EVERY sheet → the hook fires for Headers too.
    m.syncLayoutFromSave("Headers.kicad_sch", "(kicad_sch …)");
    // Nothing written: a layout-only doc would be adopted as "remove everything"
    // on the first entry into Headers.
    expect(syncLayoutToY).not.toHaveBeenCalled();
  });

  it("still syncs the bound (seeded) sheet and any sheet whose doc already has state", async () => {
    const m = makeManager();
    await m.connectAll(["root.kicad_sch", "Headers.kicad_sch"]);
    await m.switchTo("root.kicad_sch");
    m.syncLayoutFromSave("root.kicad_sch", "(kicad_sch …)");
    expect(syncLayoutToY).toHaveBeenCalledTimes(1);
    ydocHasState.mockReturnValue(true); // Headers was seeded by a peer
    m.syncLayoutFromSave("Headers.kicad_sch", "(kicad_sch …)");
    expect(syncLayoutToY).toHaveBeenCalledTimes(2);
  });

  it("embedded fonts go to the root sheet's room while a subsheet is shown (fonts 0001)", async () => {
    const m = makeManager();
    await m.connectAll(["root.kicad_sch", "Headers.kicad_sch"]);
    await m.switchTo("root.kicad_sch");
    await m.switchTo("Headers.kicad_sch");
    m.syncEmbedded("root.kicad_sch", "(kicad_sch (embedded_fonts yes))");
    expect(syncLayoutToY).toHaveBeenCalledTimes(1);
    const [, doc, origin, , opts] = syncLayoutToY.mock.calls[0] as unknown as [unknown, unknown, string, unknown, { heads: Set<string> }];
    expect(doc).toBe(sessions.find((s) => s.room.endsWith(":root.kicad_sch"))!.doc);
    expect(origin).toBe("embedded-sync");
    expect([...opts.heads]).toEqual(["embedded_fonts", "embedded_files"]);
  });

  it("embedded fonts: nothing for an unknown sheet, an empty never-entered room, or a viewer", async () => {
    const m = makeManager();
    await m.connectAll(["root.kicad_sch", "Headers.kicad_sch"]);
    m.syncEmbedded("missing.kicad_sch", "x");
    m.syncEmbedded("Headers.kicad_sch", "x"); // never entered, empty doc
    expect(syncLayoutToY).not.toHaveBeenCalled();
    const viewer = createSheetCollabManager({
      mod: {} as never,
      win: {} as never,
      scopeId: "S",
      projectId: "P",
      provider: { kind: "none" } as never,
      seedDocForPath: () => undefined,
      readOnly: true,
      log: () => {},
    });
    await viewer.switchTo("root.kicad_sch");
    // A viewer writes nothing; its own change is only noted (fork on edit, the safety net).
    const seen: string[] = [];
    const off = setViewerLocalChangeListener((kind) => seen.push(kind));
    try {
      viewer.syncEmbedded("root.kicad_sch", "x");
      await viewer.writeOffSheet("root.kicad_sch", "{}");
      expect(syncLayoutToY).not.toHaveBeenCalled();
      expect(seen).toEqual(["embedded", "offSheetItems"]);
      viewer.syncEmbedded("missing.kicad_sch", "x");
      expect(seen).toHaveLength(2);
      // A writer's changes are never taken for a viewer's.
      m.syncEmbedded("root.kicad_sch", "x");
      await m.writeOffSheet("Headers.kicad_sch", "{}");
      expect(seen).toHaveLength(2);
    } finally {
      off();
    }
  });

  it("diffs each save against the layout the editor last agreed on (2026-09-21 audit)", async () => {
    const loaded = { text: "as loaded" };
    const m = createSheetCollabManager({
      mod: {} as never,
      win: {} as never,
      scopeId: "S",
      projectId: "P",
      provider: { kind: "none" } as never,
      seedDocForPath: () => loaded as never,
      log: () => {},
    });
    await m.switchTo("root.kicad_sch");
    m.syncLayoutFromSave("root.kicad_sch", "save 1");
    m.syncLayoutFromSave("root.kicad_sch", "save 2");
    // First save: relative to the file the editor opened; then relative to save 1.
    expect(syncLayoutToY.mock.calls.map((c) => (c as unknown[])[3])).toEqual([
      loaded,
      { text: "save 1" },
    ]);
  });
});

describe("sheet-manager lifecycle hardening (findings C-1/C-4/C-5)", () => {
  it("a connect resolving after destroy() is torn down, not registered (C-1)", async () => {
    let release!: () => void;
    const late: FakeSession = {
      room: "late",
      doc: makeDoc(),
      provider: { destroy: vi.fn() },
    };
    connectKicadDoc.mockImplementationOnce(
      () =>
        new Promise((res) => {
          release = () => res(late);
        }),
    );
    const m = makeManager();
    const warm = m.connectAll(["late.kicad_sch"]);
    m.destroy();
    release();
    await warm; // connectAll swallows the (deliberate) post-destroy failure
    expect(late.provider.destroy).toHaveBeenCalled();
    expect(late.doc.destroy).toHaveBeenCalled();
    expect(m.active()).toBeNull();
  });

  it("clears the host's per-sheet callbacks BEFORE the new room connects (C-4)", async () => {
    const events: string[] = [];
    const m = createSheetCollabManager({
      mod: {} as never,
      win: {} as never,
      scopeId: "S",
      projectId: "P",
      provider: { kind: "none" } as never,
      seedDocForPath: () => undefined,
      onActiveChange: (active) =>
        events.push(active ? `bind:${active.sheetPath}` : "clear"),
      log: () => {},
    });
    await m.switchTo("a.kicad_sch");
    expect(events).toEqual(["bind:a.kicad_sch"]);

    // Gate sheet b's connect so the pre-connect window is observable.
    let releaseB!: () => void;
    connectKicadDoc.mockImplementationOnce(
      ({ room }: { room: string }) =>
        new Promise((res) => {
          releaseB = () =>
            res({ room, doc: makeDoc(), provider: { destroy: vi.fn() } });
        }),
    );
    const sw = m.switchTo("b.kicad_sch");
    await new Promise((r) => setTimeout(r, 0)); // let doSwitch reach the connect await
    // The old sheet's presence/comments/follow/drift were cleared while b is
    // STILL CONNECTING — the bleed window is closed.
    expect(events).toEqual(["bind:a.kicad_sch", "clear"]);
    releaseB();
    await sw;
    expect(events).toEqual(["bind:a.kicad_sch", "clear", "bind:b.kicad_sch"]);
  });

  it("a switch superseded DURING its connect never binds/adopts onto the new screen (ysync bug 07 UP-side)", async () => {
    // Real-world corruption (8/28, mega-demo-v2): the root's switch was still
    // awaiting its room connect when the user entered a subsheet. The root
    // switch then completed, bound the ROOT doc while the editor showed the
    // SUBSHEET, and its adopt replaced the subsheet's items with the root's
    // (incl. the `(sheet …)` pointing at the subsheet itself) — which the
    // subsheet's own bind then wrote into the subsheet's room.
    const m = makeManager();
    let releaseRoot!: () => void;
    connectKicadDoc.mockImplementationOnce(
      ({ room }: { room: string }) =>
        new Promise((res) => {
          releaseRoot = () => {
            const session = { room, doc: makeDoc(), provider: { destroy: vi.fn() } };
            sessions.push(session);
            res(session);
          };
        }),
    );
    const rootSwitch = m.switchTo("root.kicad_sch");
    await new Promise((r) => setTimeout(r, 0)); // root switch parked on its connect
    const subSwitch = m.switchTo("sub.kicad_sch"); // C++ already shows `sub`
    releaseRoot();
    await Promise.all([rootSwitch, subSwitch]);

    // Nothing was ever bound/seeded while the editor showed a different sheet.
    expect(bindings).toHaveLength(1);
    expect(bindings[0]!.seed).toHaveBeenCalledTimes(1);
    expect(m.active()?.sheetPath).toBe("sub.kicad_sch");
    // The root room stays warm (parked) — the superseded switch is not a failure.
    expect(sessions.map((s) => s.room).sort()).toEqual([
      "S:P:root.kicad_sch",
      "S:P:sub.kicad_sch",
    ]);
  });

  it("switchTo rejects SexprVersionError terminally — no retry, queue stays usable (C-5)", async () => {
    vi.useFakeTimers();
    try {
      const m = makeManager();
      const skew = Object.assign(new Error("doc written by a newer encoding"), {
        name: "SexprVersionError",
      });
      bindKicadCollab.mockImplementationOnce(() => {
        throw skew;
      });
      await expect(m.switchTo("a.kicad_sch")).rejects.toBe(skew);

      // Terminal: no backoff timer was armed (the old behavior retried 2s→30s
      // forever and the returned promise never rejected).
      await vi.advanceTimersByTimeAsync(120_000);
      expect(bindKicadCollab).toHaveBeenCalledTimes(1);

      // The serialization queue is not poisoned: explicit navigation works.
      await m.switchTo("b.kicad_sch");
      expect(m.active()?.sheetPath).toBe("b.kicad_sch");
    } finally {
      vi.useRealTimers();
    }
  });
});
