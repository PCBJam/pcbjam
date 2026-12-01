/**
 * Client side of the ProjectRoom gateway (load-path-rework 0003): ONE
 * websocket per (endpoint, project) carrying every per-doc collab room plus
 * the `~presence` channel, replacing one socket per room. Facades implement
 * the existing {@link YjsProvider} seam, so sheet-manager / sibling-restage /
 * cross-app keep working unchanged; the sheet manager's warm pool additionally
 * uses `passive` subscriptions (register interest, no doc sync) + `activate()`
 * so parked sheets never wake their BoardRoom (the 0001 §5 lazy amendment).
 *
 * The per-facade y-protocol client is the ~150 lines y-partyserver's provider
 * used to do for us (Step1/Step2/Update via y-protocols/sync, awareness via
 * y-protocols/awareness), reading/writing frames tagged with the facade's
 * channel id (@pcbjam/shared gateway-wire).
 */

import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import {
  applyAwarenessUpdate,
  type Awareness,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import { SYNC_BUILD_PARAM, noteSyncSocketClose, syncBuildParam, syncHeld, whenSyncAllowed } from "@/lib/sync-site-hooks";
import * as Y from "yjs";
import { CollabPreloadMismatchError } from "./preload-error";
import {
  type GatewayClientMsg,
  type GatewayFileChange,
  type GatewayServerMsg,
  type GatewaySubMode,
  parseGatewayServerMsg,
  FILES_DOC_PATH,
  GENERATION_CLOSE_CODE,
  GENERATION_REFUSED,
  isGenerationRefusal,
  isHistoryRefusal,
  PRESENCE_DOC_PATH,
  projectRoomName,
  tagGatewayFrame,
  untagGatewayFrame,
} from "@pcbjam/shared";
import { cwarn } from "./debug";
import { createGatewayAwareness } from "./gateway-awareness";
import { idleMonitor } from "./idle-policy";
import type { YjsProvider } from "./provider";
import { GATEWAY_FRAME_LIMIT, notifySyncTooLarge } from "./sync-limits";

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const MESSAGE_QUERY_AWARENESS = 3;

const MAX_BACKOFF_MS = 30_000;
const ACTIVATE_TIMEOUT_MS = 30_000;
/** Room for the channel tag and the gateway's own framing under the worker's limit. */
const FRAME_HEADROOM = 64 * 1024;

/**
 * The gateway refused a subscription (`suberr`): 409 invalid-file, 403
 * presence-as-readonly… Terminal for the channel — retrying cannot help until
 * the underlying condition changes, so callers must NOT enter a retry ladder
 * (sheet-manager treats it like SexprVersionError).
 */
export class CollabSubRejectedError extends Error {
  constructor(
    public readonly docPath: string,
    public readonly status: number,
    message: string,
  ) {
    super(`collab subscription to ${docPath} rejected (${status}): ${message}`);
    this.name = "CollabSubRejectedError";
  }
}

/**
 * Generation fence (git-integration 0004 §E): the working copy this tab was
 * booted on had its base changed, so the gateway refused our generation
 * (`suberr` 409 `generation`) or closed the socket with 4409. Terminal for the
 * whole session: no reconnect, no replay, every facade is dead. A subclass of
 * the sub-rejection so the sheet manager's "do not retry" rule applies.
 */
export class CollabFencedError extends CollabSubRejectedError {
  constructor(docPath: string) {
    super(docPath, 409, GENERATION_REFUSED);
    this.name = "CollabFencedError";
  }
}

/** Why the tab was fenced: its working copy moved on, or a document's history was replaced (ysync 0015). */
export type FenceReason = "generation" | "history";
let fencedReason: FenceReason = "generation";

/** The reason of the fence (meaningful once {@link isGatewayFenced}). */
export function gatewayFenceReason(): FenceReason {
  return fencedReason;
}

/**
 * The CRDT history each document belongs to (ysync 0015), as the gateway named it. Kept per Y.Doc, not per facade:
 * a document handed to a new facade is still of the history it was filled from.
 */
const docHistories = new WeakMap<Y.Doc, string>();

let fenced = false;
const fencedCbs = new Set<() => void>();

/** True once any gateway connection of this tab was fenced. */
export function isGatewayFenced(): boolean {
  return fenced;
}

/** Fires once, when the tab becomes fenced (already fenced ⇒ fires now). */
export function onGatewayFenced(cb: () => void): () => void {
  if (fenced) {
    cb();
    return () => {};
  }
  fencedCbs.add(cb);
  return () => {
    fencedCbs.delete(cb);
  };
}

function markFenced(reason: FenceReason): void {
  if (fenced) return;
  fenced = true;
  fencedReason = reason;
  // Test/debug handle: the e2e asserts the fence without driving the UI.
  if (typeof window !== "undefined") {
    (window as { __pcbjamFenced?: boolean }).__pcbjamFenced = true;
  }
  for (const cb of [...fencedCbs]) cb();
  fencedCbs.clear();
}

/** Unit-test seam: forget the fence between tests. */
export function resetGatewayFenceForTests(): void {
  fenced = false;
  fencedReason = "generation";
  fencedCbs.clear();
  if (typeof window !== "undefined") {
    delete (window as { __pcbjamFenced?: boolean }).__pcbjamFenced;
  }
}

function gatewayWsUrl(endpoint: string, room: string, token?: string): string {
  let base = endpoint.replace(/\/$/, "");
  if (!/^[a-z]+:\/\//i.test(base)) {
    const local = /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(base);
    base = `${local ? "ws" : "wss"}://${base}`;
  }
  base = base.replace(/^http/, "ws");
  const url = new URL(
    `${base}/parties/project-room/${encodeURIComponent(room)}`,
  );
  url.searchParams.set("_pk", Math.random().toString(36).slice(2, 12));
  if (token) url.searchParams.set("token", token);
  // pcbjam-private admin 0009: the authorizer checks this build against the minimum.
  const build = syncBuildParam();
  if (build) url.searchParams.set(SYNC_BUILD_PARAM, build);
  return url.toString();
}

// --- the shared per-project socket ------------------------------------------

class GatewayConnection {
  private ws: WebSocket | null = null;
  private open = false;
  private closed = false;
  /** Hidden-tab suspend (do-observability 0001 §B): socket closed on
   *  purpose, facades kept, no reconnect ladder until resume(). */
  private suspended = false;
  /** Generation fence: terminal, see {@link CollabFencedError}. */
  private isFenced = false;
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /** pcbjam-private admin 0009: waiting out a maintenance / reload screen. */
  private cancelHold: (() => void) | undefined;
  private chSeq = 0;
  private readonly facades = new Map<number, GatewayDocFacade>();
  private readonly unsubscribeIdle: () => void;
  refs = 0;

  constructor(
    private readonly endpoint: string,
    private readonly room: string,
    private readonly token: string | undefined,
    private readonly onGone: () => void,
  ) {
    // Fires synchronously with the current phase: a connection created
    // while the tab is already suspended starts suspended (no dial).
    this.unsubscribeIdle = idleMonitor().subscribe((phase) => {
      if (phase === "suspended") this.suspend();
      else this.resume();
    });
    this.dial();
  }

  /** Hidden-tab policy: drop the socket; subscriptions stay registered. */
  suspend(): void {
    if (this.suspended || this.closed) return;
    this.suspended = true;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    // Detach FIRST: the close handshake needs the server's ack, and a slow
    // (or hibernating) peer must not leave us half-open — from here on the
    // socket is gone for every facade, whatever the wire does.
    const ws = this.ws;
    const wasOpen = this.open;
    this.ws = null;
    this.open = false;
    console.info(`[gateway] suspended (hidden tab): ${this.room}`);
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {
        /* already dead */
      }
    }
    if (wasOpen) {
      for (const facade of this.facades.values()) facade.handleSocketDown();
    }
  }

  /** Visible again: re-dial; onopen re-subscribes and re-syncs every facade. */
  resume(): void {
    if (!this.suspended || this.closed) return;
    this.suspended = false;
    this.attempts = 0;
    console.info(`[gateway] resumed (visible again): ${this.room}`);
    if (!this.ws) this.dial();
  }

  isSuspended(): boolean {
    return this.suspended;
  }

  /**
   * The gateway fenced this generation: drop the socket for good, kill every
   * facade (pending and future waits reject with {@link CollabFencedError}),
   * never reconnect. Local edits stay in the Y.Docs / MEMFS of this tab for
   * an explicit recovery; nothing is replayed into the new generation.
   */
  fence(reason: FenceReason = "generation"): void {
    if (this.isFenced) return;
    this.isFenced = true;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const ws = this.ws;
    const wasOpen = this.open;
    this.ws = null;
    this.open = false;
    console.warn(`[gateway] FENCED (${reason === "history" ? "a document's history was replaced" : "working copy generation changed"}): ${this.room}`);
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {
        /* already dead */
      }
    }
    for (const facade of this.facades.values()) {
      if (wasOpen) facade.handleSocketDown();
      facade.handleFenced();
    }
    markFenced(reason);
  }

  fencedState(): boolean {
    return this.isFenced;
  }

  private dial(): void {
    if (this.closed || this.suspended || this.isFenced) return;
    // pcbjam-private admin 0009: no dialing behind the maintenance / reload
    // screen (every handshake would be refused); dial when it clears.
    if (syncHeld()) {
      this.cancelHold ??= whenSyncAllowed(() => {
        this.cancelHold = undefined;
        this.attempts = 0;
        this.dial();
      });
      return;
    }
    let ws: WebSocket;
    try {
      ws = new WebSocket(gatewayWsUrl(this.endpoint, this.room, this.token));
    } catch (err) {
      cwarn(`[gateway] dial failed for ${this.room}`, err);
      this.scheduleReconnect();
      return;
    }
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      if (this.closed || this.ws !== ws) return;
      this.open = true;
      this.attempts = 0;
      // Re-establish every live subscription, then let each facade run its
      // (re)open protocol — sub before Step1, ordered on one socket.
      for (const facade of this.facades.values()) {
        this.sendControl(facade.subMsg());
        facade.handleSocketOpen();
      }
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      const data: unknown = e.data;
      if (typeof data === "string") {
        const msg = parseGatewayServerMsg(data);
        if (msg) this.facades.get(msg.ch)?.handleControl(msg);
        return;
      }
      if (data instanceof ArrayBuffer) {
        const tagged = untagGatewayFrame(new Uint8Array(data));
        if (tagged) this.facades.get(tagged.ch)?.handleFrame(tagged.frame);
      }
    };
    const down = () => {
      if (this.ws !== ws) return;
      const wasOpen = this.open;
      this.open = false;
      this.ws = null;
      if (wasOpen) {
        for (const facade of this.facades.values()) facade.handleSocketDown();
      }
      this.scheduleReconnect();
    };
    ws.onclose = (e: CloseEvent) => {
      if (this.ws !== ws) return;
      // A maintenance close (4503) or a refused handshake: let the status
      // client decide whether to show the maintenance / reload screen.
      noteSyncSocketClose(e?.code);
      // A 4409 close is the fence itself (the sub refusal is the other path).
      if (e?.code === GENERATION_CLOSE_CODE) {
        this.fence();
        return;
      }
      down();
    };
    ws.onerror = down;
  }

  private scheduleReconnect(): void {
    if (this.closed || this.suspended || this.isFenced || this.reconnectTimer !== undefined) return;
    // Same ladder the per-room provider used (100ms · 2^n, capped) — but ONE
    // ladder for the whole project instead of one per room.
    const delay = Math.min(100 * 2 ** this.attempts, MAX_BACKOFF_MS);
    this.attempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.dial();
    }, delay);
  }

  isOpen(): boolean {
    return this.open;
  }

  register(facade: GatewayDocFacade): number {
    const ch = this.chSeq++;
    this.facades.set(ch, facade);
    return ch;
  }

  /** Called by a registered facade once it knows its ch (post-construction). */
  announce(facade: GatewayDocFacade): void {
    if (this.isFenced) {
      facade.handleFenced();
      return;
    }
    if (this.open) {
      this.sendControl(facade.subMsg());
      facade.handleSocketOpen();
    }
  }

  unregister(ch: number): void {
    if (!this.facades.delete(ch)) return;
    this.sendControl({ t: "unsub", ch });
    this.refs--;
    if (this.refs <= 0) this.shutdown();
  }

  sendControl(msg: GatewayClientMsg): void {
    if (this.open && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  sendFrame(ch: number, frame: Uint8Array): void {
    if (this.open && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(tagGatewayFrame(ch, frame));
    }
  }

  private shutdown(): void {
    this.closed = true;
    this.unsubscribeIdle();
    this.cancelHold?.();
    this.cancelHold = undefined;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    try {
      this.ws?.close();
    } catch {
      /* already dead */
    }
    this.ws = null;
    this.open = false;
    this.onGone();
  }
}

const connections = new Map<string, GatewayConnection>();

function acquireConnection(
  endpoint: string,
  scopeId: string,
  projectId: string,
  token?: string,
  copyId?: string | null,
): GatewayConnection {
  // One socket per (project, working copy): a non-default copy has its own
  // gateway (git-integration 0004), the default copy the legacy name.
  const room = projectRoomName(scopeId, projectId, copyId);
  const key = `${endpoint}|${token ?? ""}|${room}`;
  let conn = connections.get(key);
  if (!conn) {
    const created: GatewayConnection = new GatewayConnection(
      endpoint,
      room,
      token,
      () => {
        if (connections.get(key) === created) connections.delete(key);
      },
    );
    conn = created;
    connections.set(key, conn);
  }
  conn.refs++;
  return conn;
}

// --- per-doc facade ----------------------------------------------------------

export interface GatewayFacadeOpts {
  endpoint: string;
  scopeId: string;
  projectId: string;
  docPath: string;
  token?: string;
  /** Working-copy identity segment (git-integration 0004): null/absent for
   *  the default copy. Selects the gateway socket this facade rides. */
  copyId?: string | null;
  /** The copy generation this session booted with; presented on `sub` so an
   *  outdated tab is refused ({@link CollabFencedError}). Absent ⇒ omitted. */
  gen?: number;
  /** Passive = register interest only (parked warm-pool sheet): no SyncStep1,
   *  no BoardRoom wake; `touched` hints + awareness still flow. */
  passive?: boolean;
  /**
   * Passive PULL (load-path-rework 0004 §2.2): while passive, send SyncStep1
   * on subscribe and on every `touched` — the gateway answers from the doc's
   * at-rest state (R2, or the live room's RPC), never by dialing its
   * BoardRoom. The doc then tracks the server without ever being a
   * participant. Ignored for active/presence/hint channels.
   */
  passiveSync?: boolean;
  /** selfhost 0004 part 1: the state vector of an HTTP preload already in
   *  `doc`. The server's SyncStep1 must cover it, else the facade dies with
   *  {@link CollabPreloadMismatchError} before answering. Once one did, and
   *  the gateway names histories, later ones may trail. */
  preloadSv?: Uint8Array;
}

/** Whether a server state vector holds every clock of `preload`. */
export function svCovers(server: Map<number, number>, preload: Map<number, number>): boolean {
  for (const [client, clock] of preload) if ((server.get(client) ?? 0) < clock) return false;
  return true;
}

/**
 * A YjsProvider backed by one gateway sub-channel. Owns its own Awareness
 * (skeleton presence publishes a different state per parked room — 0003 §6).
 */
export class GatewayDocFacade implements YjsProvider {
  readonly awareness: Awareness;
  private readonly conn: GatewayConnection;
  private readonly ch: number;
  private readonly isPresence: boolean;
  private mode: GatewaySubMode;
  private readonly passiveSync: boolean;
  private readonly gen: number | undefined;
  private dead: CollabSubRejectedError | CollabPreloadMismatchError | null = null;
  /** Until a server Step1 has covered it (see `preloadMismatch`). */
  private preloadSv: Map<number, number> | null;
  private destroyed = false;
  /** A doc frame was past the worker's message limit: this doc's sync frames stop. */
  private tooLarge = false;
  /** The doc holds server state (a Step2 arrived) — in EITHER mode. */
  private synced = false;
  /** Sync state was reached as an ACTIVE participant (relay-backed). */
  private activeSynced = false;
  private subEverSent = false;
  private readonly touchedCbs: Array<() => void> = [];
  private readonly resetCbs: Array<() => void> = [];
  /** `files` hints (project-sync 0002) — only ever delivered on `~files`. */
  private readonly filesCbs: Array<(seq: number, changes: GatewayFileChange[]) => void> = [];
  /** The hint-only channel: no doc, no awareness — control frames only. */
  private readonly isHintOnly: boolean;
  private readonly syncWaiters: Array<{
    resolve: () => void;
    reject: (e: unknown) => void;
  }> = [];
  private readonly subWaiters: Array<{
    resolve: () => void;
    reject: (e: unknown) => void;
  }> = [];

  constructor(
    private readonly doc: Y.Doc,
    opts: GatewayFacadeOpts,
  ) {
    this.isPresence = opts.docPath === PRESENCE_DOC_PATH;
    this.isHintOnly = opts.docPath === FILES_DOC_PATH;
    this.docPath = opts.docPath;
    this.mode =
      (opts.passive && !this.isPresence) || this.isHintOnly ? "passive" : "active";
    this.passiveSync =
      this.mode === "passive" && !this.isHintOnly && opts.passiveSync === true;
    // No liveness clock on the gateway (0001 §A): the ProjectRoom's
    // tombstones handle departures; renewals would only wake DOs.
    this.awareness = createGatewayAwareness(doc);
    this.gen = opts.gen;
    this.preloadSv = opts.preloadSv ? Y.decodeStateVector(opts.preloadSv) : null;
    this.conn = acquireConnection(
      opts.endpoint,
      opts.scopeId,
      opts.projectId,
      opts.token,
      opts.copyId,
    );
    this.ch = this.conn.register(this);

    this.awareness.on("update", this.onAwarenessUpdate);
    if (!this.isPresence) this.doc.on("update", this.onDocUpdate);

    this.conn.announce(this);
  }

  readonly docPath: string;

  // --- YjsProvider ----------------------------------------------------------

  whenSynced(): Promise<void> {
    if (this.dead) return Promise.reject(this.dead);
    if (this.mode === "active" && !this.isPresence) return this.activate();
    // Passive pull: "synced" = the first at-rest Step2 landed (0004 §2.2).
    if (this.passiveSync && this.mode === "passive") {
      if (this.synced) return Promise.resolve();
      return new Promise((resolve, reject) => {
        this.syncWaiters.push({ resolve, reject });
      });
    }
    // Passive/presence: "synced" = the subscription reached an open socket.
    if (this.subEverSent) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.subWaiters.push({ resolve, reject });
    });
  }

  /**
   * Upgrade to a real y-protocol participant and resolve once the doc holds
   * the server state (first SyncStep2). Idempotent; rejects with
   * {@link CollabSubRejectedError} if the gateway killed the channel.
   */
  activate(): Promise<void> {
    if (this.dead) return Promise.reject(this.dead);
    if (this.isPresence || this.isHintOnly) return this.whenSynced();
    // A passive pull may already have filled the doc — that is NOT active
    // sync: the gateway must still see `act` (relay demand) and a fresh
    // Step1 as a participant before writes may flow.
    if (this.activeSynced) return Promise.resolve();
    const wasPassive = this.mode === "passive";
    this.mode = "active";
    if (this.conn.isOpen()) {
      if (wasPassive) this.conn.sendControl({ t: "act", ch: this.ch });
      this.beginSync();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (e: unknown) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      // Bounded: doSwitch serializes on this — a dead socket must surface as
      // a retryable failure, not a hung queue.
      const timer = setTimeout(() => {
        const i = this.syncWaiters.indexOf(waiter);
        if (i >= 0) this.syncWaiters.splice(i, 1);
        reject(
          new Error(
            `gateway activate for ${this.docPath} exceeded ${ACTIVATE_TIMEOUT_MS}ms`,
          ),
        );
      }, ACTIVATE_TIMEOUT_MS);
      this.syncWaiters.push(waiter);
    });
  }

  /** `touched` hints (doc changed while passive) — sheet dirty flag. */
  onTouched(cb: () => void): void {
    this.touchedCbs.push(cb);
  }

  /** `reset` (0004 §2.3): this doc's history was replaced server-side and
   *  our copy cannot be merged — the owner must drop doc + facade and
   *  subscribe afresh. Never fires for active channels. */
  onReset(cb: () => void): void {
    this.resetCbs.push(cb);
  }

  /**
   * See {@link YjsProvider.repull} — a manual SyncStep1 so a passive replica
   * can refresh without waiting for a `touched` frame (which the gateway
   * debounces leading-edge and may drop entirely).
   */
  repull(): void {
    if (this.destroyed || this.dead || this.isPresence || this.isHintOnly) return;
    if (!this.conn.isOpen()) return;
    this.sendSyncStep1();
  }

  /** `files` hints — project rows changed on the files route (0002 §1). */
  onFiles(cb: (seq: number, changes: GatewayFileChange[]) => void): void {
    this.filesCbs.push(cb);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    // Clean departure: the removal frame reaches peers while the socket is
    // still up (the gateway's synthesized tombstone is only the crash path).
    try {
      removeAwarenessStates(this.awareness, [this.doc.clientID], "destroy");
    } catch {
      /* awareness already torn down */
    }
    this.awareness.off("update", this.onAwarenessUpdate);
    if (!this.isPresence) this.doc.off("update", this.onDocUpdate);
    this.awareness.destroy();
    this.conn.unregister(this.ch);
    const err = this.dead ?? new Error("gateway facade destroyed");
    for (const w of this.syncWaiters.splice(0)) w.reject(err);
    for (const w of this.subWaiters.splice(0)) w.reject(err);
  }

  // --- wire (called by GatewayConnection) -----------------------------------

  subMsg(): GatewayClientMsg {
    const msg: GatewayClientMsg = { t: "sub", ch: this.ch, doc: this.docPath, mode: this.mode };
    if (this.gen !== undefined) msg.gen = this.gen;
    // "" = nothing of any history in it yet (ysync 0015).
    if (!this.isPresence && !this.isHintOnly) msg.hist = docHistories.get(this.doc) ?? "";
    return msg;
  }

  /** The connection was fenced: this channel is dead for good. */
  handleFenced(): void {
    if (this.destroyed || this.dead instanceof CollabFencedError) return;
    this.dead = new CollabFencedError(this.docPath);
    for (const w of this.syncWaiters.splice(0)) w.reject(this.dead);
    for (const w of this.subWaiters.splice(0)) w.reject(this.dead);
  }

  handleSocketOpen(): void {
    if (this.destroyed || this.dead) return;
    this.subEverSent = true;
    for (const w of this.subWaiters.splice(0)) w.resolve();
    if (this.isHintOnly) return; // nothing to announce, nothing to sync
    // (Re)announce presence: a query for peers' states + our own, if any.
    this.sendQueryAwareness();
    if (this.awareness.getLocalState() !== null) this.publishLocalAwareness();
    if (this.mode === "active" && !this.isPresence) this.beginSync();
    // Passive pull: fill (or refresh, after a reconnect) from the at-rest state.
    else if (this.passiveSync && this.mode === "passive") this.sendSyncStep1();
  }

  handleSocketDown(): void {
    // Same as y-websocket: peers' awareness is stale the moment the socket
    // drops; local state survives and re-publishes on reconnect.
    const remote = [...this.awareness.getStates().keys()].filter(
      (id) => id !== this.doc.clientID,
    );
    if (remote.length > 0) {
      removeAwarenessStates(this.awareness, remote, "connection closed");
    }
    this.synced = false;
    this.activeSynced = false;
  }

  handleControl(msg: GatewayServerMsg): void {
    if (this.destroyed) return;
    if (msg.t === "suberr") {
      if (isGenerationRefusal(msg.status, msg.message)) {
        // Fences the WHOLE connection (every facade), not just this channel.
        this.conn.fence();
        return;
      }
      if (isHistoryRefusal(msg.status, msg.message)) {
        // The editor is bound to a document that can never be merged again: the whole tab stops, as on a fence.
        this.conn.fence("history");
        return;
      }
      this.dead = new CollabSubRejectedError(
        this.docPath,
        msg.status,
        msg.message,
      );
      cwarn(`[gateway] ${this.dead.message}`);
      for (const w of this.syncWaiters.splice(0)) w.reject(this.dead);
      for (const w of this.subWaiters.splice(0)) w.reject(this.dead);
      return;
    }
    if (msg.t === "hist") {
      docHistories.set(this.doc, msg.id);
      return;
    }
    if (msg.t === "resync") {
      // The doc's relay (re)connected server-side — our Step1 pulls the news.
      if (this.mode === "active" && !this.isPresence) this.sendSyncStep1();
      return;
    }
    if (msg.t === "files") {
      for (const cb of this.filesCbs) cb(msg.seq, msg.changes);
      return;
    }
    if (msg.t === "gone") {
      // A peer connection died; the gateway names its awareness clients. The
      // clock-ordered binary tombstone may have been rejected (stale clock
      // after a hibernation wake) — this removal is authoritative. A live
      // client with one of these ids simply re-appears on its next update.
      const remote = msg.clients.filter(
        (id) => id !== this.doc.clientID && this.awareness.getStates().has(id),
      );
      if (remote.length > 0) {
        removeAwarenessStates(this.awareness, remote, "gateway-gone");
      }
      return;
    }
    if (msg.t === "reset") {
      // Only a passive puller can be ahead of a replaced epoch; an active
      // channel never receives this (its Step1 goes to the BoardRoom).
      for (const cb of this.resetCbs) cb();
      return;
    }
    // touched: a passive puller re-pulls (diff against its own SV); every
    // passive channel still gets the dirty-flag callback.
    if (this.passiveSync && this.mode === "passive" && this.conn.isOpen()) {
      this.sendSyncStep1();
    }
    for (const cb of this.touchedCbs) cb();
  }

  handleFrame(frame: Uint8Array): void {
    if (this.destroyed || frame.length === 0) return;
    try {
      this.handleFrameInner(frame);
    } catch (err) {
      // A malformed frame must never take down the shared socket's handler.
      cwarn(`[gateway] dropped undecodable frame for ${this.docPath}`, err);
    }
  }

  private handleFrameInner(frame: Uint8Array): void {
    const decoder = decoding.createDecoder(frame.slice());
    const type = decoding.readVarUint(decoder);
    if (type === MESSAGE_SYNC) {
      if (this.isPresence || this.dead) return;
      if (this.preloadSv && this.preloadMismatch(frame)) return;
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_SYNC);
      const messageType = syncProtocol.readSyncMessage(
        decoder,
        encoder,
        this.doc,
        this,
      );
      if (encoding.length(encoder) > 1) {
        this.send(encoding.toUint8Array(encoder));
      }
      if (messageType === syncProtocol.messageYjsSyncStep2) {
        this.synced = true;
        if (this.mode === "active") this.activeSynced = true;
        for (const w of this.syncWaiters.splice(0)) w.resolve();
      }
      return;
    }
    if (type === MESSAGE_AWARENESS) {
      applyAwarenessUpdate(
        this.awareness,
        decoding.readVarUint8Array(decoder),
        "gateway-remote",
      );
      return;
    }
    if (type === MESSAGE_QUERY_AWARENESS) {
      // A peer asks who is here — answer with our own state only.
      if (this.awareness.getLocalState() !== null) this.publishLocalAwareness();
    }
  }

  // --- internals ------------------------------------------------------------

  /**
   * A server SyncStep1 that does not cover the preload: die before
   * y-protocols answers it with our (foreign) history.
   *
   * Only while the preload's history is unproven. A room woken from
   * hibernation reloads what is at rest and sends Step1 to its connections
   * BECAUSE it may trail them; refusing to answer that one stopped a live
   * editor's sync for good. Once a Step1 covered the preload the doc is of
   * the room's history, and a history replaced later is refused by its id
   * (ysync 0015), when the gateway names one.
   */
  private preloadMismatch(frame: Uint8Array): boolean {
    const d = decoding.createDecoder(frame.slice());
    decoding.readVarUint(d); // MESSAGE_SYNC
    if (decoding.readVarUint(d) !== syncProtocol.messageYjsSyncStep1) return false;
    const server = Y.decodeStateVector(decoding.readVarUint8Array(d));
    if (svCovers(server, this.preloadSv!)) {
      if (docHistories.has(this.doc)) this.preloadSv = null;
      return false;
    }
    this.dead = new CollabPreloadMismatchError(this.docPath);
    cwarn(`[gateway] ${this.dead.message}`);
    for (const w of this.syncWaiters.splice(0)) w.reject(this.dead);
    for (const w of this.subWaiters.splice(0)) w.reject(this.dead);
    // A live editor cannot keep this doc either: same path as a reset.
    for (const cb of this.resetCbs) cb();
    return true;
  }

  private send(frame: Uint8Array): void {
    // The worker closes a socket that sends past its message limit, and every reconnect
    // would send the same change again (its Step2 answer carries it), forever: refuse the
    // frame, stop this doc's sync and say so. Presence frames still flow.
    if (frame[0] === MESSAGE_SYNC) {
      if (this.tooLarge) return;
      if (frame.length > GATEWAY_FRAME_LIMIT - FRAME_HEADROOM) {
        this.tooLarge = true;
        console.error(
          `[gateway] ${this.docPath}: a ${frame.length}-byte change is past the ` +
            `${GATEWAY_FRAME_LIMIT}-byte message limit; this doc no longer syncs`,
        );
        notifySyncTooLarge({ docPath: this.docPath, bytes: frame.length, limit: GATEWAY_FRAME_LIMIT });
        return;
      }
    }
    this.conn.sendFrame(this.ch, frame);
  }

  private beginSync(): void {
    this.sendSyncStep1();
  }

  private sendSyncStep1(): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(encoder, this.doc);
    this.send(encoding.toUint8Array(encoder));
  }

  private sendQueryAwareness(): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_QUERY_AWARENESS);
    this.send(encoding.toUint8Array(encoder));
  }

  private publishLocalAwareness(): void {
    if (this.isHintOnly) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(
      encoder,
      encodeAwarenessUpdate(this.awareness, [this.doc.clientID]),
    );
    this.send(encoding.toUint8Array(encoder));
  }

  private readonly onDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === this) return; // our own readSyncMessage apply
    // A preload mismatch (selfhost 0004): nothing from this doc may reach
    // the room any more — it holds another history.
    if (this.dead instanceof CollabPreloadMismatchError) return;
    if (this.mode === "passive") {
      // A local write into a passive doc (activate-before-write slipped) —
      // auto-activate so the edit is neither dropped nor pushed unsynced.
      void this.activate().catch(() => {
        /* surfaced via the activate caller/suberr path */
      });
    }
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    this.send(encoding.toUint8Array(encoder));
  };

  private readonly onAwarenessUpdate = (
    {
      added,
      updated,
      removed,
    }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    if (origin === "gateway-remote") return; // no echo loops
    const changed = added.concat(updated).concat(removed);
    if (changed.length === 0) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(
      encoder,
      encodeAwarenessUpdate(this.awareness, changed),
    );
    this.send(encoding.toUint8Array(encoder));
  };
}
