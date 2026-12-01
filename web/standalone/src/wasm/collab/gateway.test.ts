import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import {
  parseGatewayClientMsg,
  tagGatewayFrame,
  untagGatewayFrame,
  type GatewayClientMsg,
} from "@pcbjam/shared";
import {
  CollabFencedError,
  CollabSubRejectedError,
  GatewayDocFacade,
  gatewayFenceReason,
  isGatewayFenced,
  onGatewayFenced,
  resetGatewayFenceForTests,
  svCovers,
} from "./gateway";
import { CollabPreloadMismatchError } from "./preload-error";
import { resetIdleMonitorForTests } from "./idle-policy";
import { GATEWAY_FRAME_LIMIT, SYNC_TOO_LARGE_EVENT } from "./sync-limits";

/**
 * The gateway facade is a mini y-websocket client over one shared multiplexed
 * socket (load-path-rework 0003 §6). These tests script the socket directly:
 * what a passive vs active subscription puts on the wire is the laziness
 * contract — a passive warm-pool sheet must never emit a doc frame.
 */

// --- scripted WebSocket ------------------------------------------------------

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static OPEN = 1;
  static CLOSED = 3;
  readyState = 0;
  binaryType = "blob";
  sent: Array<string | ArrayBuffer | Uint8Array> = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e?: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string | ArrayBuffer | Uint8Array): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
  // test drivers
  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  receiveText(text: string): void {
    this.onmessage?.({ data: text });
  }
  receiveFrame(ch: number, frame: Uint8Array): void {
    const tagged = tagGatewayFrame(ch, frame);
    const buf = new ArrayBuffer(tagged.length);
    new Uint8Array(buf).set(tagged);
    this.onmessage?.({ data: buf });
  }
  drop(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
  closeWith(code: number): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }
  controls(): GatewayClientMsg[] {
    return this.sent
      .filter((d): d is string => typeof d === "string")
      .map((d) => parseGatewayClientMsg(d)!)
      .filter(Boolean);
  }
  frames(): Array<{ ch: number; type: number; frame: Uint8Array }> {
    return this.sent
      .filter((d): d is ArrayBuffer | Uint8Array => typeof d !== "string")
      .map((d) => {
        const bytes = d instanceof ArrayBuffer ? new Uint8Array(d) : d;
        const tagged = untagGatewayFrame(bytes)!;
        const dec = decoding.createDecoder(tagged.frame.slice());
        return {
          ch: tagged.ch,
          type: decoding.readVarUint(dec),
          frame: tagged.frame.slice(),
        };
      });
  }
}

vi.stubGlobal("WebSocket", FakeWebSocket);

let projSeq = 0;
function facadeOpts(docPath: string, passive = false) {
  return {
    endpoint: "http://localhost:3055",
    scopeId: "scope-x",
    // Fresh project per call site keeps the module-global connection registry
    // from leaking one test's socket into the next.
    projectId: `proj-${projSeq}`,
    docPath,
    passive,
  };
}

function newProject(): void {
  projSeq++;
}

const step2From = (serverDoc: Y.Doc, clientStep1?: Uint8Array): Uint8Array => {
  // Answer a client Step1 the way a BoardRoom would.
  let sv: Uint8Array | undefined;
  if (clientStep1) {
    const dec = decoding.createDecoder(clientStep1.slice());
    decoding.readVarUint(dec); // MESSAGE_SYNC
    decoding.readVarUint(dec); // messageYjsSyncStep1
    sv = decoding.readVarUint8Array(dec);
  }
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0);
  syncProtocol.writeSyncStep2(enc, serverDoc, sv);
  return encoding.toUint8Array(enc);
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  FakeWebSocket.instances = [];
  resetGatewayFenceForTests();
});

function track(facade: GatewayDocFacade, ...docs: Y.Doc[]): void {
  cleanups.push(() => {
    try {
      facade.destroy();
    } catch {
      /* already destroyed */
    }
    for (const d of docs) d.destroy();
  });
}

describe("gateway facade — active documents", () => {
  it("subscribes, syncs via Step1/Step2, and pushes local updates", async () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, facadeOpts("a.kicad_sch"));
    track(facade, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    expect(ws.url).toContain("/parties/project-room/project%3Ascope-x%3A");

    ws.open();
    const [sub] = ws.controls();
    expect(sub).toEqual({
      t: "sub",
      ch: expect.any(Number) as number,
      doc: "a.kicad_sch",
      mode: "active",
      hist: "",
    });
    const step1 = ws.frames().find((f) => f.type === 0);
    expect(step1).toBeTruthy();

    // Server state lands via Step2 → whenSynced resolves, doc holds it.
    const serverDoc = new Y.Doc();
    serverDoc.getMap("m").set("k", "v");
    cleanups.push(() => serverDoc.destroy());
    ws.receiveFrame(sub!.ch, step2From(serverDoc, step1!.frame));
    await facade.whenSynced();
    expect(doc.getMap("m").get("k")).toBe("v");

    // A local edit goes out as a sync update frame.
    ws.sent = [];
    doc.getMap("m").set("mine", 1);
    expect(ws.frames().some((f) => f.type === 0)).toBe(true);
  });

  it("re-sends Step1 on a resync prompt", () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, facadeOpts("a.kicad_sch"));
    track(facade, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const ch = ws.controls()[0]!.ch;
    ws.sent = [];
    ws.receiveText(JSON.stringify({ t: "resync", ch }));
    expect(ws.frames().filter((f) => f.type === 0).length).toBe(1);
  });
});

describe("gateway facade — HTTP preload guard (selfhost 0004)", () => {
  const step1Of = (d: Y.Doc): Uint8Array => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeSyncStep1(enc, d);
    return encoding.toUint8Array(enc);
  };

  /** A room doc, and a client doc preloaded with its state. */
  function preloaded() {
    newProject();
    const room = new Y.Doc();
    room.getMap("m").set("k", "v");
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(room));
    const facade = new GatewayDocFacade(doc, {
      ...facadeOpts("big.kicad_pcb"),
      preloadSv: Y.encodeStateVector(doc),
    });
    track(facade, doc, room);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const ch = ws.controls()[0]!.ch;
    return { room, doc, facade, ws, ch };
  }

  it("svCovers: every preload clock must be in the server's vector", () => {
    expect(svCovers(new Map([[1, 5], [2, 3]]), new Map([[1, 5]]))).toBe(true);
    expect(svCovers(new Map([[1, 4]]), new Map([[1, 5]]))).toBe(false);
    expect(svCovers(new Map(), new Map([[7, 1]]))).toBe(false);
  });

  it("subscribes with the preload's state vector and syncs a diff from the same history", async () => {
    const { room, doc, facade, ws, ch } = preloaded();
    const step1 = ws.frames().find((f) => f.type === 0)!;
    room.getMap("m").set("later", 2);
    // The room's own Step1 (relay connect) covers the preload: answered as usual.
    ws.sent = [];
    ws.receiveFrame(ch, step1Of(room));
    expect(ws.frames().some((f) => f.type === 0)).toBe(true);
    ws.receiveFrame(ch, step2From(room, step1.frame));
    await facade.whenSynced();
    expect(doc.getMap("m").toJSON()).toEqual({ k: "v", later: 2 });
  });

  /** The room as it was before its last change: what a wake from hibernation may load. */
  const trailing = (): Y.Doc => {
    const d = new Y.Doc();
    cleanups.push(() => d.destroy());
    return d;
  };

  it("a room that trails after it covered the preload (a wake from hibernation) is answered, and the doc goes on syncing", async () => {
    const { room, doc, facade, ws, ch } = preloaded();
    const step1 = ws.frames().find((f) => f.type === 0)!;
    ws.receiveText(JSON.stringify({ t: "hist", ch, id: "h1" }));
    ws.receiveFrame(ch, step1Of(room));
    ws.receiveFrame(ch, step2From(room, step1.frame));
    await facade.whenSynced();
    const resets: number[] = [];
    facade.onReset(() => resets.push(1));
    ws.sent = [];
    const woken = trailing();
    ws.receiveFrame(ch, step1Of(woken));
    // Our Step2 brings the room what it lacks.
    expect(ws.frames().filter((f) => f.type === 0)).toHaveLength(1);
    expect(resets).toHaveLength(0);
    ws.sent = [];
    doc.getMap("m").set("mine", 1);
    expect(ws.frames().filter((f) => f.type === 0)).toHaveLength(1);
  });

  it("a trailing room still stops the doc when the gateway names no history", async () => {
    const { room, facade, ws, ch } = preloaded();
    const step1 = ws.frames().find((f) => f.type === 0)!;
    ws.receiveFrame(ch, step1Of(room));
    ws.receiveFrame(ch, step2From(room, step1.frame));
    await facade.whenSynced();
    ws.sent = [];
    ws.receiveFrame(ch, step1Of(trailing()));
    expect(ws.frames().filter((f) => f.type === 0)).toHaveLength(0);
  });

  it("a preload no Step1 has covered yet is still checked after the sync", async () => {
    const { room, facade, ws, ch } = preloaded();
    const step1 = ws.frames().find((f) => f.type === 0)!;
    ws.receiveText(JSON.stringify({ t: "hist", ch, id: "h1" }));
    ws.receiveFrame(ch, step2From(room, step1.frame));
    await facade.whenSynced();
    ws.sent = [];
    ws.receiveFrame(ch, step1Of(trailing()));
    expect(ws.frames().filter((f) => f.type === 0)).toHaveLength(0);
  });

  it("a room on a replaced history: never answered, the connect fails, nothing more is sent", async () => {
    const { doc, facade, ws, ch } = preloaded();
    const synced = facade.whenSynced();
    // onLoad compaction: the same content in a fresh history (new client ids).
    const fresh = new Y.Doc();
    fresh.getMap("m").set("k", "v");
    cleanups.push(() => fresh.destroy());
    const resets: number[] = [];
    facade.onReset(() => resets.push(1));
    ws.sent = [];
    ws.receiveFrame(ch, step1Of(fresh));
    await expect(synced).rejects.toBeInstanceOf(CollabPreloadMismatchError);
    expect(resets).toHaveLength(1);
    // No Step2 reply carried our history up, and later edits stay local.
    doc.getMap("m").set("mine", 1);
    ws.receiveFrame(ch, step2From(fresh));
    expect(ws.frames().filter((f) => f.type === 0)).toHaveLength(0);
    expect(doc.getMap("m").get("k")).toBe("v");
    await expect(facade.whenSynced()).rejects.toBeInstanceOf(CollabPreloadMismatchError);
  });
});

describe("gateway facade — passive warm pool (the laziness contract)", () => {
  it("puts NO doc frame on the wire, and whenSynced resolves on subscribe", async () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, facadeOpts("b.kicad_sch", true));
    track(facade, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    expect(ws.controls()[0]).toMatchObject({ t: "sub", mode: "passive" });
    // Awareness/query frames are allowed (they're not demand); sync is not.
    expect(ws.frames().filter((f) => f.type === 0)).toEqual([]);
    await facade.whenSynced(); // resolves without any doc state
    expect(doc.share.size).toBe(0);
  });

  it("touched marks dirty via callback; activate() upgrades and truly syncs", async () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, facadeOpts("b.kicad_sch", true));
    track(facade, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const ch = ws.controls()[0]!.ch;

    let touched = 0;
    facade.onTouched(() => touched++);
    ws.receiveText(JSON.stringify({ t: "touched", ch }));
    expect(touched).toBe(1);

    ws.sent = [];
    const syncing = facade.activate();
    expect(ws.controls()).toEqual([{ t: "act", ch }]);
    const step1 = ws.frames().find((f) => f.type === 0);
    expect(step1).toBeTruthy();
    const serverDoc = new Y.Doc();
    serverDoc.getMap("m").set("from", "server");
    cleanups.push(() => serverDoc.destroy());
    ws.receiveFrame(ch, step2From(serverDoc, step1!.frame));
    await syncing;
    expect(doc.getMap("m").get("from")).toBe("server");
  });

  it("a local write into a passive doc auto-activates instead of silently desyncing", () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, facadeOpts("b.kicad_sch", true));
    track(facade, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    ws.sent = [];
    doc.getMap("m").set("stray", true);
    expect(ws.controls().some((m) => m.t === "act")).toBe(true);
    expect(ws.frames().some((f) => f.type === 0)).toBe(true);
  });
});

describe("gateway facade — passive pull (load-path-rework 0004 §2.2)", () => {
  const passiveSyncOpts = (docPath: string) => ({ ...facadeOpts(docPath, true), passiveSync: true });

  it("sends Step1 on subscribe while staying passive; Step2 fills the doc, whenSynced resolves", async () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, passiveSyncOpts("c.kicad_sch"));
    track(facade, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const [sub] = ws.controls();
    expect(sub).toMatchObject({ t: "sub", mode: "passive" });
    expect(ws.controls().some((m) => m.t === "act")).toBe(false);
    const step1 = ws.frames().find((f) => f.type === 0);
    expect(step1).toBeTruthy();

    const serverDoc = new Y.Doc();
    serverDoc.getMap("m").set("k", "at-rest");
    cleanups.push(() => serverDoc.destroy());
    ws.receiveFrame(sub!.ch, step2From(serverDoc, step1!.frame));
    await facade.whenSynced();
    expect(doc.getMap("m").get("k")).toBe("at-rest");
    // Applying the Step2 must not have pushed anything back (no participant writes).
    expect(ws.frames().filter((f) => f.type === 0).length).toBe(1);
  });

  it("re-pulls with its own state vector on every touched", async () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, passiveSyncOpts("c.kicad_sch"));
    track(facade, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const ch = ws.controls()[0]!.ch;
    const serverDoc = new Y.Doc();
    serverDoc.getMap("m").set("k", 1);
    cleanups.push(() => serverDoc.destroy());
    ws.receiveFrame(ch, step2From(serverDoc, ws.frames().find((f) => f.type === 0)!.frame));
    await facade.whenSynced();

    let touched = 0;
    facade.onTouched(() => touched++);
    ws.sent = [];
    ws.receiveText(JSON.stringify({ t: "touched", ch }));
    expect(touched).toBe(1);
    const step1 = ws.frames().find((f) => f.type === 0);
    expect(step1).toBeTruthy();
    // The pull carries a NON-empty SV: the server answers with only the delta.
    const dec = decoding.createDecoder(step1!.frame.slice());
    decoding.readVarUint(dec);
    decoding.readVarUint(dec);
    const sv = decoding.readVarUint8Array(dec);
    expect(Y.decodeStateVector(sv).size).toBe(1);
    serverDoc.getMap("m").set("k", 2);
    ws.receiveFrame(ch, step2From(serverDoc, step1!.frame));
    expect(doc.getMap("m").get("k")).toBe(2);
  });

  it("activate() after a passive fill still sends act + a participant Step1", async () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, passiveSyncOpts("c.kicad_sch"));
    track(facade, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const ch = ws.controls()[0]!.ch;
    const serverDoc = new Y.Doc();
    serverDoc.getMap("m").set("k", 1);
    cleanups.push(() => serverDoc.destroy());
    ws.receiveFrame(ch, step2From(serverDoc, ws.frames().find((f) => f.type === 0)!.frame));
    await facade.whenSynced();

    ws.sent = [];
    const syncing = facade.activate();
    expect(ws.controls()).toEqual([{ t: "act", ch }]);
    const step1 = ws.frames().find((f) => f.type === 0);
    expect(step1).toBeTruthy();
    ws.receiveFrame(ch, step2From(serverDoc, step1!.frame));
    await syncing;
    // Now a participant: a second activate is a no-op.
    ws.sent = [];
    await facade.activate();
    expect(ws.controls()).toEqual([]);
  });

  it("reset fires the owner's callback (0004 §2.3)", () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, passiveSyncOpts("c.kicad_sch"));
    track(facade, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const ch = ws.controls()[0]!.ch;
    let resets = 0;
    facade.onReset(() => resets++);
    ws.receiveText(JSON.stringify({ t: "reset", ch }));
    expect(resets).toBe(1);
  });

  it("a plain passive facade (no passiveSync) still never pulls", () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, facadeOpts("b.kicad_sch", true));
    track(facade, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const ch = ws.controls()[0]!.ch;
    ws.receiveText(JSON.stringify({ t: "touched", ch }));
    expect(ws.frames().filter((f) => f.type === 0)).toEqual([]);
  });
});

describe("gateway facade — suberr is terminal", () => {
  it("rejects pending and future syncs with CollabSubRejectedError", async () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, facadeOpts("bad.kicad_sch"));
    track(facade, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const ch = ws.controls()[0]!.ch;
    const pending = facade.whenSynced();
    ws.receiveText(
      JSON.stringify({ t: "suberr", ch, status: 409, message: "flagged" }),
    );
    await expect(pending).rejects.toBeInstanceOf(CollabSubRejectedError);
    await expect(facade.activate()).rejects.toMatchObject({ status: 409 });
  });
});

describe("gateway facade — presence channel", () => {
  it("never speaks sync; publishes and receives awareness", async () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, facadeOpts("~presence"));
    track(facade, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    await facade.whenSynced();
    expect(ws.frames().filter((f) => f.type === 0)).toEqual([]);
    // Query for peers went out on open.
    expect(ws.frames().some((f) => f.type === 3)).toBe(true);

    ws.sent = [];
    facade.awareness.setLocalState({ user: { id: "me" } });
    expect(ws.frames().some((f) => f.type === 1)).toBe(true);

    // An inbound query is answered with our own state.
    const ch = 0;
    ws.sent = [];
    ws.receiveFrame(ch, new Uint8Array([3]));
    expect(ws.frames().some((f) => f.type === 1)).toBe(true);
  });
});

describe("gateway facade: a change past the message limit", () => {
  it("is refused once, never resent on reconnect, and reported; presence still flows", async () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, facadeOpts("big.kicad_sch"));
    track(facade, doc);
    // Just enough of a browser window for the notice.
    const prevWindow = (globalThis as { window?: unknown }).window;
    const win = new EventTarget();
    (globalThis as { window?: unknown }).window = win;
    cleanups.push(() => void ((globalThis as { window?: unknown }).window = prevWindow));
    const reported: unknown[] = [];
    win.addEventListener(SYNC_TOO_LARGE_EVENT, (e) => reported.push((e as CustomEvent).detail));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => errors.mockRestore());

    const ws1 = FakeWebSocket.instances.at(-1)!;
    ws1.open();
    const ch = ws1.controls()[0]!.ch;
    const step1 = ws1.frames().find((f) => f.type === 0)!;
    const serverDoc = new Y.Doc();
    cleanups.push(() => serverDoc.destroy());
    ws1.receiveFrame(ch, step2From(serverDoc, step1.frame));
    await facade.whenSynced();

    ws1.sent = [];
    doc.getMap("m").set("big", "x".repeat(GATEWAY_FRAME_LIMIT));
    expect(ws1.frames(), "the change is not sent").toEqual([]);
    expect(reported).toEqual([{ docPath: "big.kicad_sch", bytes: expect.any(Number) as number, limit: GATEWAY_FRAME_LIMIT }]);

    // A small edit after it is not sent either: it would depend on the refused one.
    doc.getMap("m").set("small", 1);
    expect(ws1.frames().filter((f) => f.type === 0)).toEqual([]);

    // Reconnect: the server's Step1 asks for everything it lacks; the answer is refused too.
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    ws1.drop();
    vi.advanceTimersByTime(1_000);
    const ws2 = FakeWebSocket.instances.at(-1)!;
    ws2.open();
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeSyncStep1(enc, serverDoc);
    ws2.receiveFrame(ch, encoding.toUint8Array(enc));
    expect(ws2.frames().filter((f) => f.type === 0), "no sync frame at all").toEqual([]);
    expect(reported, "reported once").toHaveLength(1);

    // Presence still goes out.
    facade.awareness.setLocalState({ user: "me" });
    expect(ws2.frames().some((f) => f.type === 1)).toBe(true);
  });
});

describe("gateway connection — mux + reconnect", () => {
  it("facades of one project share one socket with distinct channels", () => {
    newProject();
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const a = new GatewayDocFacade(docA, facadeOpts("a.kicad_sch"));
    const b = new GatewayDocFacade(docB, facadeOpts("b.kicad_sch", true));
    track(a, docA);
    track(b, docB);
    expect(FakeWebSocket.instances.length).toBe(1);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    const subs = ws.controls().filter((m) => m.t === "sub");
    expect(subs.length).toBe(2);
    expect(new Set(subs.map((m) => m.ch)).size).toBe(2);
  });

  it("reconnect re-subscribes with the CURRENT mode and re-syncs actives", async () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, facadeOpts("a.kicad_sch", true));
    track(facade, doc);
    const ws1 = FakeWebSocket.instances.at(-1)!;
    ws1.open();
    const ch = ws1.controls()[0]!.ch;
    // Activate (and settle the sync) on socket 1.
    const syncing = facade.activate();
    const step1 = ws1.frames().find((f) => f.type === 0)!;
    const serverDoc = new Y.Doc();
    cleanups.push(() => serverDoc.destroy());
    ws1.receiveFrame(ch, step2From(serverDoc, step1.frame));
    await syncing;

    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    ws1.drop();
    vi.advanceTimersByTime(1_000); // past the reconnect backoff
    const ws2 = FakeWebSocket.instances.at(-1)!;
    expect(ws2).not.toBe(ws1);
    ws2.open();
    // The once-passive sub comes back as ACTIVE, followed by a fresh Step1.
    expect(ws2.controls()[0]).toMatchObject({ t: "sub", mode: "active" });
    expect(ws2.frames().some((f) => f.type === 0)).toBe(true);
  });

  it("destroying the last facade closes the shared socket", () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, facadeOpts("a.kicad_sch"));
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    facade.destroy();
    doc.destroy();
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
  });
});

// --- hidden-tab policy (do-observability 0001 §B) ----------------------------

/** A scriptable `document` for the idle monitor singleton. */
class FakeDocument {
  visibilityState: "visible" | "hidden" = "visible";
  private listeners = new Set<() => void>();
  addEventListener(_t: string, cb: () => void): void {
    this.listeners.add(cb);
  }
  removeEventListener(_t: string, cb: () => void): void {
    this.listeners.delete(cb);
  }
  set(state: "visible" | "hidden"): void {
    this.visibilityState = state;
    for (const cb of this.listeners) cb();
  }
}

describe("gateway connection — hidden-tab suspend/resume", () => {
  it("suspends the socket without a reconnect ladder, resumes with re-sub + re-sync", async () => {
    vi.useFakeTimers();
    const fakeDoc = new FakeDocument();
    resetIdleMonitorForTests();
    vi.stubGlobal("document", fakeDoc);
    vi.stubGlobal("window", { PCBJAM_IDLE_POLICY: { awayAfterMs: 1_000, suspendAfterMs: 5_000 } });
    cleanups.push(() => {
      vi.unstubAllGlobals();
      vi.stubGlobal("WebSocket", FakeWebSocket);
      resetIdleMonitorForTests();
      vi.useRealTimers();
    });

    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, facadeOpts("a.kicad_sch"));
    track(facade, doc);
    const ws1 = FakeWebSocket.instances.at(-1)!;
    ws1.open();
    const ch = ws1.controls()[0]!.ch;
    const syncing = facade.activate();
    const step1 = ws1.frames().find((f) => f.type === 0)!;
    const serverDoc = new Y.Doc();
    cleanups.push(() => serverDoc.destroy());
    ws1.receiveFrame(ch, step2From(serverDoc, step1.frame));
    await syncing;
    const socketsBefore = FakeWebSocket.instances.length;

    // Hidden past the grace: nothing happens to the socket yet.
    fakeDoc.set("hidden");
    vi.advanceTimersByTime(1_000);
    expect(ws1.readyState).toBe(FakeWebSocket.OPEN);

    // Past the suspend threshold: the socket closes and stays closed.
    vi.advanceTimersByTime(4_000);
    expect(ws1.readyState).toBe(FakeWebSocket.CLOSED);
    vi.advanceTimersByTime(60_000); // any reconnect ladder would have fired
    expect(FakeWebSocket.instances.length).toBe(socketsBefore);

    // Visible again: one fresh dial; onopen re-subscribes ACTIVE + Step1.
    fakeDoc.set("visible");
    const ws2 = FakeWebSocket.instances.at(-1)!;
    expect(ws2).not.toBe(ws1);
    ws2.open();
    expect(ws2.controls()[0]).toMatchObject({ t: "sub", ch, mode: "active" });
    expect(ws2.frames().some((f) => f.ch === ch && f.type === 0)).toBe(true);
  });

  it("a facade created while suspended does not dial until resume", () => {
    vi.useFakeTimers();
    const fakeDoc = new FakeDocument();
    fakeDoc.visibilityState = "hidden";
    resetIdleMonitorForTests();
    vi.stubGlobal("document", fakeDoc);
    vi.stubGlobal("window", { PCBJAM_IDLE_POLICY: { awayAfterMs: 100, suspendAfterMs: 200 } });
    cleanups.push(() => {
      vi.unstubAllGlobals();
      vi.stubGlobal("WebSocket", FakeWebSocket);
      resetIdleMonitorForTests();
      vi.useRealTimers();
    });
    vi.advanceTimersByTime(200); // the singleton is built lazily below — pre-hidden
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, facadeOpts("a.kicad_sch", true));
    track(facade, doc);
    // Monitor was created on this dial attempt with the document hidden:
    // active → away → suspended as the clock runs, closing the socket.
    const sockets = FakeWebSocket.instances.length;
    vi.advanceTimersByTime(200);
    expect(FakeWebSocket.instances.at(-1)!.readyState).toBe(FakeWebSocket.CLOSED);
    vi.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances.length).toBe(sockets);
    fakeDoc.set("visible");
    expect(FakeWebSocket.instances.length).toBe(sockets + 1);
  });
});

// --- generation fencing (git-integration 0004 §E) ----------------------------

describe("gateway connection — generation fencing", () => {
  it("presents the boot generation on every sub, and omits it when unknown", () => {
    newProject();
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const a = new GatewayDocFacade(docA, { ...facadeOpts("a.kicad_sch"), gen: 3 });
    const b = new GatewayDocFacade(docB, facadeOpts("b.kicad_sch", true));
    track(a, docA);
    track(b, docB);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const subs = ws.controls().filter((m) => m.t === "sub");
    expect(subs.find((m) => m.doc === "a.kicad_sch")).toMatchObject({ gen: 3 });
    expect("gen" in subs.find((m) => m.doc === "b.kicad_sch")!).toBe(false);
  });

  it("a non-default copy rides its own gateway socket", () => {
    newProject();
    const copy = "99999999-8888-7777-6666-555555555555";
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const a = new GatewayDocFacade(docA, facadeOpts("a.kicad_sch"));
    const b = new GatewayDocFacade(docB, { ...facadeOpts("a.kicad_sch"), copyId: copy });
    track(a, docA);
    track(b, docB);
    expect(FakeWebSocket.instances.length).toBe(2);
    expect(decodeURIComponent(FakeWebSocket.instances[1]!.url)).toContain(`:${copy}?`);
    expect(decodeURIComponent(FakeWebSocket.instances[0]!.url)).not.toContain(copy);
  });

  it("keeps the history the gateway names per document, also for a new facade on the same one (ysync 0015)", () => {
    newProject();
    const doc = new Y.Doc();
    const a = new GatewayDocFacade(doc, facadeOpts("a.kicad_sch"));
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const first = ws.controls().find((m) => m.t === "sub")!;
    expect(first).toMatchObject({ hist: "" });
    ws.receiveText(JSON.stringify({ t: "hist", ch: first.ch, id: "h1" }));
    a.destroy();
    const b = new GatewayDocFacade(doc, facadeOpts("a.kicad_sch"));
    track(b, doc);
    const again = FakeWebSocket.instances.at(-1)!;
    if (again !== ws) again.open();
    expect(again.controls().filter((m) => m.t === "sub").at(-1)).toMatchObject({ hist: "h1" });
  });

  it("suberr 409 history stops the tab like a fence, and says why (ysync 0015)", async () => {
    newProject();
    const doc = new Y.Doc();
    const a = new GatewayDocFacade(doc, facadeOpts("a.kicad_sch"));
    track(a, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const ch = ws.controls().find((m) => m.t === "sub")!.ch;
    const pending = a.whenSynced();
    ws.receiveText(JSON.stringify({ t: "suberr", ch, status: 409, message: "history" }));
    await expect(pending).rejects.toBeInstanceOf(CollabFencedError);
    expect(isGatewayFenced()).toBe(true);
    expect(gatewayFenceReason()).toBe("history");
  });

  it("suberr 409 generation fences the whole connection: waiters reject, no reconnect, listener fires once", async () => {
    newProject();
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const a = new GatewayDocFacade(docA, { ...facadeOpts("a.kicad_sch"), gen: 1 });
    const b = new GatewayDocFacade(docB, { ...facadeOpts("b.kicad_sch", true), gen: 1 });
    track(a, docA);
    track(b, docB);
    let fired = 0;
    cleanups.push(onGatewayFenced(() => fired++));
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const chA = ws.controls().find((m) => m.t === "sub" && m.doc === "a.kicad_sch")!.ch;
    const pendingA = a.whenSynced();
    expect(isGatewayFenced()).toBe(false);

    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    ws.receiveText(JSON.stringify({ t: "suberr", ch: chA, status: 409, message: "generation" }));

    await expect(pendingA).rejects.toBeInstanceOf(CollabFencedError);
    // The OTHER channel on the same socket is dead too (the fence is per tab).
    await expect(b.activate()).rejects.toBeInstanceOf(CollabFencedError);
    expect(isGatewayFenced()).toBe(true);
    expect(fired).toBe(1);
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
    // No reconnect ladder, however long we wait.
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances.length).toBe(1);
    // A late subscriber is told immediately, once.
    cleanups.push(onGatewayFenced(() => fired++));
    expect(fired).toBe(2);
  });

  it("an ordinary 409 (file validation) stays a per-channel rejection, not a fence", async () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, { ...facadeOpts("bad.kicad_sch"), gen: 1 });
    track(facade, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const ch = ws.controls()[0]!.ch;
    const pending = facade.whenSynced();
    ws.receiveText(
      JSON.stringify({ t: "suberr", ch, status: 409, message: "file failed KiCad validation: x" }),
    );
    await expect(pending).rejects.toBeInstanceOf(CollabSubRejectedError);
    await expect(pending).rejects.not.toBeInstanceOf(CollabFencedError);
    expect(isGatewayFenced()).toBe(false);
    expect(ws.readyState).toBe(FakeWebSocket.OPEN);
  });

  it("close code 4409 fences: no reconnect, later facades are born dead", async () => {
    newProject();
    const doc = new Y.Doc();
    const facade = new GatewayDocFacade(doc, { ...facadeOpts("a.kicad_sch"), gen: 2 });
    track(facade, doc);
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const pending = facade.whenSynced();
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    ws.closeWith(4409);
    expect(isGatewayFenced()).toBe(true);
    await expect(pending).rejects.toBeInstanceOf(CollabFencedError);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances.length).toBe(1);
    // Same project, new facade after the fence: dead on arrival, no dial.
    const doc2 = new Y.Doc();
    const late = new GatewayDocFacade(doc2, { ...facadeOpts("b.kicad_sch"), gen: 2 });
    track(late, doc2);
    await expect(late.whenSynced()).rejects.toBeInstanceOf(CollabFencedError);
    expect(FakeWebSocket.instances.length).toBe(1);
  });
});
