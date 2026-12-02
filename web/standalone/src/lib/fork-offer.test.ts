import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bindForkOffer,
  blockedMeans,
  closeForkOffer,
  dismissForkHint,
  dropUnloadPrompt,
  endForkOffer,
  forkLeaving,
  leaveForCopy,
  LEAVING_WAIT_MS,
  noteEngineLocked,
  rememberForkedCopy,
  forkOfferApplies,
  forkOfferState,
  forkSessionKey,
  isForkOfferSession,
  noteForkedCopy,
  noteLocalChange,
  onForkLeaving,
  openForkOffer,
  readForkOffer,
  reportBlocked,
  type BlockedReport,
} from "./fork-offer";

const OFFER = { storageFull: false, privateLimit: false, needsUsername: false };

afterEach(() => endForkOffer());

describe("readForkOffer", () => {
  it("is null without the field (an older or another backend)", () => {
    expect(readForkOffer(undefined)).toBeNull();
    expect(readForkOffer(null)).toBeNull();
    expect(readForkOffer("yes")).toBeNull();
  });

  it("reads the hints and the newest copy", () => {
    expect(readForkOffer({})).toEqual(OFFER);
    expect(
      readForkOffer({
        storageFull: true,
        privateLimit: true,
        needsUsername: true,
        copy: { scope: "bob", slug: "blinky", name: "Blinky" },
      }),
    ).toEqual({
      storageFull: true,
      privateLimit: true,
      needsUsername: true,
      copy: { scope: "bob", slug: "blinky", name: "Blinky" },
    });
    // Only `true` is a hint; a copy without an address is none.
    expect(readForkOffer({ storageFull: "no", copy: { scope: "bob" } })).toEqual(OFFER);
  });
});

describe("forkOfferApplies", () => {
  const base = { offer: OFFER, readOnly: true, pinnedView: false, mobile: false, tool: "pcbnew" as const };

  it("shows the offer in a view-only PCB or schematic session", () => {
    expect(forkOfferApplies(base)).toBe(true);
    expect(forkOfferApplies({ ...base, tool: "eeschema" })).toBe(true);
  });

  it("leaves everything else as it is", () => {
    expect(forkOfferApplies({ ...base, offer: null })).toBe(false);
    expect(forkOfferApplies({ ...base, readOnly: false })).toBe(false);
    expect(forkOfferApplies({ ...base, pinnedView: true })).toBe(false);
    expect(forkOfferApplies({ ...base, mobile: true })).toBe(false);
    expect(forkOfferApplies({ ...base, tool: "gerbview" })).toBe(false);
  });
});

describe("forkSessionKey", () => {
  const boot = { me: { user: { id: "u-alice" } }, project: { id: "p-1" }, copy: { id: "c-main" } };

  it("names the person, the project and the working copy", () => {
    expect(forkSessionKey(boot)).toBe("u-alice:p-1:c-main");
    expect(forkSessionKey({ ...boot, copy: undefined })).toBe("u-alice:p-1:");
    // Another person on the same page is another session.
    expect(forkSessionKey({ ...boot, me: { user: { id: "u-bob" } } })).not.toBe(forkSessionKey(boot));
  });

  it("is null without a signed-in person or a project", () => {
    expect(forkSessionKey(null)).toBeNull();
    expect(forkSessionKey({ ...boot, me: { user: null } })).toBeNull();
    expect(forkSessionKey({ ...boot, me: "alice" })).toBeNull();
    expect(forkSessionKey({ ...boot, project: {} })).toBeNull();
  });
});

describe("the offer of the session", () => {
  const SOURCE = { scope: "alice", slug: "blinky" };
  const ALICE = { key: "u-alice:p-1:", offer: OFFER, source: SOURCE, path: "blinky.kicad_sch", tool: "eeschema" as const };
  const COPY = { scope: "alice", slug: "blinky-2", name: "Blinky" };

  it("opens only when there is one, and ends with the session", () => {
    expect(openForkOffer()).toBe(false);
    expect(forkOfferState().open).toBe(false);

    bindForkOffer(ALICE);
    expect(forkOfferState().open).toBe(false);
    expect(openForkOffer()).toBe(true);
    expect(forkOfferState()).toMatchObject({ open: true, session: { path: "blinky.kicad_sch", tool: "eeschema" } });

    closeForkOffer();
    expect(forkOfferState().open).toBe(false);

    openForkOffer();
    endForkOffer();
    expect(forkOfferState()).toEqual({ session: null, open: false, keptViewing: false, hint: false, tainted: false });
    expect(isForkOfferSession(ALICE.key)).toBe(false);
  });

  it("stays open when the same session only gets fresher hints", () => {
    bindForkOffer(ALICE);
    openForkOffer();
    // The page fetched its payload again while a fork was running: the fork
    // already shows up as the newest copy, and a limit was reached.
    bindForkOffer({ ...ALICE, offer: { ...OFFER, privateLimit: true, copy: COPY } });
    expect(forkOfferState()).toMatchObject({ open: true, session: { offer: { privateLimit: true, copy: COPY } } });
    expect(isForkOfferSession(ALICE.key)).toBe(true);
  });

  it("remembers a copy the session made until the backend names one itself", () => {
    bindForkOffer(ALICE);
    openForkOffer();
    noteForkedCopy(ALICE.key, { ...COPY, visibility: "public" } as typeof COPY);
    expect(forkOfferState()).toMatchObject({ open: false, made: COPY });
    // Hints that do not know the copy yet (their lookup was cut short) do not forget it.
    bindForkOffer({ ...ALICE, offer: OFFER });
    expect(forkOfferState().made).toEqual(COPY);
    // The backend's own answer is the newer knowledge: a copy made in another
    // tab since then is the one to open, not the one remembered here.
    const newer = { ...COPY, slug: "blinky-3" };
    bindForkOffer({ ...ALICE, offer: { ...OFFER, copy: newer } });
    expect(forkOfferState().made).toBeUndefined();
    expect(forkOfferState().session?.offer.copy).toEqual(newer);
  });

  it("keeps nothing for another person, even with the same hints", () => {
    bindForkOffer(ALICE);
    openForkOffer();
    noteForkedCopy(ALICE.key, COPY);
    openForkOffer();

    // Bob signed in in another tab; this page fetched its payload again.
    const BOB = { ...ALICE, key: "u-bob:p-1:" };
    bindForkOffer(BOB);
    expect(forkOfferState()).toEqual({ session: BOB, open: false, keptViewing: false, hint: false, tainted: false });
    // An answer for Alice's fork that arrives now belongs to nobody.
    expect(isForkOfferSession(ALICE.key)).toBe(false);
    noteForkedCopy(ALICE.key, COPY);
    expect(forkOfferState().made).toBeUndefined();
  });
});

const blocked = (name: string, source: BlockedReport["source"], hasSelection = false): BlockedReport => ({
  name,
  source,
  hasSelection,
});

describe("blockedMeans", () => {
  it("takes a toolbar button and a menu item for a request, always", () => {
    expect(blockedMeans(blocked("pcbnew.InteractiveRouter.SingleTrack", "toolbar"), "pcbnew")).toBe("ask");
    expect(blockedMeans(blocked("common.Control.save", "menu"), "eeschema")).toBe("ask");
    // File > Open Recent has no action of its own; the layout reports it under this name.
    expect(blockedMeans(blocked("pcbjam.recentFiles.open", "menu"), "pcbnew")).toBe("ask");
  });

  it("counts a hotkey only for the editor on screen", () => {
    // "x" in the PCB editor tries the schematic's mirror too: one engine holds both editors.
    expect(blockedMeans(blocked("pcbnew.InteractiveRouter.SingleTrack", "hotkey"), "pcbnew")).toBe("nudge");
    expect(blockedMeans(blocked("eeschema.InteractiveEdit.mirrorH", "hotkey"), "pcbnew")).toBeNull();
    expect(blockedMeans(blocked("eeschema.InteractiveDrawing.placeJunction", "hotkey"), "pcbnew")).toBeNull();
    expect(blockedMeans(blocked("common.Interactive.paste", "hotkey"), "eeschema")).toBe("nudge");
    expect(blockedMeans(blocked("common.Interactive.paste", "hotkey"), undefined)).toBeNull();
  });

  it("does not count a shared shortcut that the editor on screen does nothing with", () => {
    // Ctrl+Alt+F is Find and Replace, which only the schematic editor has.
    expect(blockedMeans(blocked("common.Interactive.findAndReplace", "hotkey"), "pcbnew")).toBeNull();
    expect(blockedMeans(blocked("common.Interactive.findAndReplace", "hotkey"), "eeschema")).toBe("nudge");
    // Ctrl+L searches the library tree of the library editors.
    expect(blockedMeans(blocked("common.Control.libraryTreeSearch", "hotkey"), "pcbnew")).toBeNull();
    expect(blockedMeans(blocked("common.Control.libraryTreeSearch", "hotkey"), "eeschema")).toBeNull();
    // Enter is a click at the cursor: not an edit in either editor.
    expect(blockedMeans(blocked("common.Control.cursorClick", "hotkey"), "pcbnew")).toBeNull();
    expect(blockedMeans(blocked("common.Control.cursorClick", "hotkey"), "eeschema")).toBeNull();
    // The schematic's own menu row still asks.
    expect(blockedMeans(blocked("common.Interactive.findAndReplace", "menu"), "eeschema")).toBe("ask");
  });

  it("takes a drag or a double-click for a request only with a selection", () => {
    expect(blockedMeans(blocked("pcbnew.InteractiveMove.move", "none", true), "pcbnew")).toBe("nudge");
    expect(blockedMeans(blocked("pcbnew.InteractiveMove.move", "none", false), "pcbnew")).toBeNull();
    expect(blockedMeans(blocked("eeschema.InteractiveEdit.properties", "none", true), "eeschema")).toBe("nudge");
    expect(blockedMeans(blocked("eeschema.InteractiveMove.drag", "none", true), "pcbnew")).toBeNull();
  });

  it("ignores what KiCad runs by itself", () => {
    expect(blockedMeans(blocked("common.Control.refreshPreview", "none", true), "pcbnew")).toBeNull();
    expect(blockedMeans(blocked("pcbnew.Control.repairBoard", "none"), "pcbnew")).toBeNull();
    expect(blockedMeans(blocked("common.Control.updateUnits", "none", true), "eeschema")).toBeNull();
  });
});

describe("what a blocked action does to the offer", () => {
  const PCB = {
    key: "u-alice:p-1:",
    offer: OFFER,
    source: { scope: "alice", slug: "blinky" },
    path: "blinky.kicad_pcb",
    tool: "pcbnew" as const,
  };
  const ROUTE = "pcbnew.InteractiveRouter.SingleTrack";

  it("does nothing without an offer", () => {
    expect(reportBlocked(blocked(ROUTE, "toolbar"))).toBeNull();
    noteLocalChange();
    expect(forkOfferState()).toMatchObject({ session: null, open: false, tainted: false });
  });

  it("opens the dialog for a button, a hotkey and a drag, and counts one input once", () => {
    bindForkOffer(PCB);
    expect(reportBlocked(blocked(ROUTE, "toolbar"))).toBe("ask");
    expect(forkOfferState().open).toBe(true);
    closeForkOffer();

    endForkOffer();
    bindForkOffer(PCB);
    // One key press reports every action the key is bound to, twice.
    expect(reportBlocked(blocked("eeschema.InteractiveEdit.mirrorH", "hotkey"))).toBeNull();
    expect(forkOfferState().open).toBe(false);
    expect(reportBlocked(blocked(ROUTE, "hotkey"))).toBe("nudge");
    expect(forkOfferState().open).toBe(true);
    const opened = forkOfferState();
    reportBlocked(blocked(ROUTE, "hotkey"));
    expect(forkOfferState()).toBe(opened);

    endForkOffer();
    bindForkOffer(PCB);
    expect(reportBlocked(blocked("pcbnew.InteractiveMove.move", "none", true))).toBe("nudge");
    expect(forkOfferState().open).toBe(true);
  });

  it("shows only the hint for hotkeys and drags after Keep viewing; buttons still open the dialog", () => {
    bindForkOffer(PCB);
    reportBlocked(blocked(ROUTE, "hotkey"));
    closeForkOffer();
    expect(forkOfferState()).toMatchObject({ open: false, keptViewing: true, hint: false });

    reportBlocked(blocked(ROUTE, "hotkey"));
    expect(forkOfferState()).toMatchObject({ open: false, hint: true });
    // A drag reports at every mouse move: the hint is set once.
    const hinted = forkOfferState();
    reportBlocked(blocked("pcbnew.InteractiveMove.move", "none", true));
    expect(forkOfferState()).toBe(hinted);
    dismissForkHint();
    expect(forkOfferState().hint).toBe(false);

    reportBlocked(blocked("pcbnew.InteractiveMove.move", "none", true));
    expect(forkOfferState().hint).toBe(true);
    // The Route menu's item for the same action, clicked a while after the key press.
    reportBlocked(blocked(ROUTE, "menu"), Date.now() + 5000);
    expect(forkOfferState()).toMatchObject({ open: true, hint: false });
  });

  it("takes a menu shortcut for one key press, not for a key press and a menu click", () => {
    bindForkOffer(PCB);
    openForkOffer();
    closeForkOffer();
    // Ctrl+X: the hotkey, and in the same key press the Edit menu's Cut.
    expect(reportBlocked(blocked("common.Interactive.cut", "hotkey"), 1000)).toBe("nudge");
    expect(reportBlocked(blocked("common.Interactive.cut", "menu"), 1004)).toBe("nudge");
    expect(forkOfferState()).toMatchObject({ open: false, hint: true });
    // Edit > Cut clicked later is a menu item again.
    expect(reportBlocked(blocked("common.Interactive.cut", "menu"), 3000)).toBe("ask");
    expect(forkOfferState().open).toBe(true);
  });

  it("keeps Keep viewing for the same session only", () => {
    bindForkOffer(PCB);
    openForkOffer();
    closeForkOffer();
    bindForkOffer({ ...PCB, offer: { ...OFFER, privateLimit: true } });
    expect(forkOfferState().keptViewing).toBe(true);
    bindForkOffer({ ...PCB, key: "u-bob:p-1:" });
    expect(forkOfferState()).toMatchObject({ keptViewing: false, hint: false, tainted: false, open: false });
  });

  it("opens the dialog on a local change and remembers it past Keep viewing", () => {
    bindForkOffer(PCB);
    openForkOffer();
    closeForkOffer();
    noteLocalChange();
    expect(forkOfferState()).toMatchObject({ open: true, tainted: true });
    const open = forkOfferState();
    noteLocalChange();
    expect(forkOfferState()).toBe(open);
    // The dialog reloads the page on the way out; the store only keeps the fact.
    closeForkOffer();
    expect(forkOfferState()).toMatchObject({ open: false, tainted: true });
    noteLocalChange();
    expect(forkOfferState().open).toBe(true);
  });

  it("marks a copy made in the dialog as Keep viewing too", () => {
    bindForkOffer(PCB);
    openForkOffer();
    noteForkedCopy(PCB.key, { scope: "alice", slug: "blinky-2", name: "Blinky" });
    expect(forkOfferState()).toMatchObject({ open: false, keptViewing: true });
  });
});

describe("leaving for the copy", () => {
  it("tells every listener once per leave, and none that was taken off", () => {
    const run: string[] = [];
    const offA = onForkLeaving(() => void run.push("a"));
    const offB = onForkLeaving(() => void run.push("b"));
    void forkLeaving();
    expect(run).toEqual(["a", "b"]);
    offA();
    void forkLeaving();
    expect(run).toEqual(["a", "b", "b"]);
    offB();
    void forkLeaving();
    expect(run).toEqual(["a", "b", "b"]);
  });

  it("a listener that throws does not keep the others from ending what they run", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const run: string[] = [];
    const offA = onForkLeaving(() => {
      throw new Error("no");
    });
    const offB = onForkLeaving(() => void run.push("b"));
    try {
      void forkLeaving();
      expect(run).toEqual(["b"]);
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      offA();
      offB();
      error.mockRestore();
    }
  });

  // A live simulation's stop is through when its engine answered, which is later than the
  // moment the Stop was asked for (the button's state changes at once).
  it("loads the copy only after a listener's stop is through", async () => {
    let stopped!: () => void;
    const off = onForkLeaving(() => new Promise<void>((resolve) => (stopped = resolve)));
    const went: string[] = [];
    try {
      const leaving = leaveForCopy("/p/me/copy/edit", (url) => went.push(url));
      await Promise.resolve();
      await Promise.resolve();
      expect(went).toEqual([]);
      stopped();
      await leaving;
      expect(went).toEqual(["/p/me/copy/edit"]);
    } finally {
      off();
    }
  });

  it("leaves anyway when a stop does not end, and when one fails", async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const offA = onForkLeaving(() => new Promise<void>(() => {}));
    const offB = onForkLeaving(() => Promise.reject(new Error("no worker")));
    const went: string[] = [];
    try {
      const leaving = leaveForCopy("/copy", (url) => went.push(url));
      await vi.advanceTimersByTimeAsync(LEAVING_WAIT_MS - 1);
      expect(went).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await leaving;
      expect(went).toEqual(["/copy"]);
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      offA();
      offB();
      error.mockRestore();
      vi.useRealTimers();
    }
  });

  it("leaves at once when nothing has to end", async () => {
    const went: string[] = [];
    await leaveForCopy("/copy", (url) => went.push(url));
    expect(went).toEqual(["/copy"]);
  });

  // What the wasm platform layer sets on every page with an open file.
  const pageWithQuestion = (words: string) => ({ onbeforeunload: (() => words) as (() => string) | null });

  it("takes KiCad's unload question away before it leaves, so the browser does not ask 'Leave site?'", async () => {
    const page = pageWithQuestion("PCB file changes are unsaved");
    vi.stubGlobal("window", page);
    noteEngineLocked(true);
    try {
      const atLeave: unknown[] = [];
      await leaveForCopy("/copy", () => atLeave.push(page.onbeforeunload));
      expect(atLeave).toEqual([null]);
    } finally {
      noteEngineLocked(false);
      vi.unstubAllGlobals();
    }
  });

  it("the unload question goes on its own too (the reload after a local change, the dialog's links)", () => {
    const page = pageWithQuestion("Schematic file changes are unsaved");
    vi.stubGlobal("window", page);
    noteEngineLocked(true);
    try {
      dropUnloadPrompt();
      expect(page.onbeforeunload).toBeNull();
    } finally {
      noteEngineLocked(false);
      vi.unstubAllGlobals();
    }
  });

  // A member who lost their role while the editor was open gets the offer on an engine
  // that was never locked: what they changed there is not saved, and the browser must ask.
  it("keeps the unload question on a page whose engine is not locked", async () => {
    const page = pageWithQuestion("PCB file changes are unsaved");
    vi.stubGlobal("window", page);
    try {
      dropUnloadPrompt();
      expect(page.onbeforeunload).not.toBeNull();
      const went: string[] = [];
      await leaveForCopy("/copy", (url) => went.push(url));
      expect(went).toEqual(["/copy"]);
      expect(page.onbeforeunload).not.toBeNull();
      // A lock that went away with its engine counts as none.
      noteEngineLocked(true);
      noteEngineLocked(false);
      dropUnloadPrompt();
      expect(page.onbeforeunload).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("loads nothing, and keeps the unload question, when the session ended during the wait", async () => {
    const page = pageWithQuestion("PCB file changes are unsaved");
    vi.stubGlobal("window", page);
    noteEngineLocked(true);
    let stopped!: () => void;
    const off = onForkLeaving(() => new Promise<void>((resolve) => (stopped = resolve)));
    const went: string[] = [];
    let here = true;
    try {
      const leaving = leaveForCopy("/copy", (url) => went.push(url), () => here);
      await Promise.resolve();
      here = false;
      stopped();
      await leaving;
      expect(went).toEqual([]);
      expect(page.onbeforeunload).not.toBeNull();
    } finally {
      off();
      noteEngineLocked(false);
      vi.unstubAllGlobals();
    }
  });

  it("knows the copy before the page leaves for it, and leaves the dialog as it is", () => {
    const session = { key: "u1|p1|", offer: OFFER, source: { scope: "o", slug: "p" }, tool: "pcbnew" as const };
    bindForkOffer(session);
    openForkOffer();
    rememberForkedCopy("u1|p1|", { scope: "me", slug: "p-copy", name: "P copy" });
    expect(forkOfferState().open).toBe(true);
    expect(forkOfferState().keptViewing).toBe(false);
    expect(forkOfferState().made).toEqual({ scope: "me", slug: "p-copy", name: "P copy" });
    // Another session's late answer changes nothing.
    rememberForkedCopy("u2|p1|", { scope: "x", slug: "y", name: "Z" });
    expect(forkOfferState().made?.slug).toBe("p-copy");
  });
});
