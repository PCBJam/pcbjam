import { useSyncExternalStore } from "react";
import type { Tool } from "@pcbjam/shared";

/**
 * Fork on edit: the offer a view-only session got from the backend, and
 * whether its dialog is open.
 *
 * A signed-in visitor of a public project who is not a member can take a copy
 * into their own space from inside the editor. The BACKEND decides who gets
 * the offer and sends it with the boot payload (`forkOffer`); a backend that
 * does not know the field sends nothing, and the session is a plain viewer.
 *
 * This module only holds the state, so the Session menu (the "Fork to edit"
 * row) and the dialog do not have to be wired through the editor component.
 *
 * It also holds the rule for what opens the dialog by itself. The locked editor
 * reports every action it blocked ({@link BlockedReport}); {@link blockedMeans}
 * says whether the visitor asked for an edit with it.
 */

/** The boot payload's `forkOffer`. The three flags are hints: what would
 *  refuse a fork right now, so the dialog can say so before the click. The
 *  fork route's own answer stays the authority. */
export interface ForkOfferPayload {
  /** The visitor's storage is full: no copy, public or private. */
  storageFull: boolean;
  /** A private copy would be refused; a public one is not. */
  privateLimit: boolean;
  /** The visitor has not chosen a username yet. */
  needsUsername: boolean;
  /** The visitor's newest copy of this project, when they have one. */
  copy?: ForkCopyRef;
}

/** The offer as sent, or null when the field is absent or not the shape above. */
export function readForkOffer(raw: unknown): ForkOfferPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const copy = o.copy as Record<string, unknown> | undefined;
  const named =
    copy && typeof copy.scope === "string" && typeof copy.slug === "string" && copy.scope && copy.slug
      ? { scope: copy.scope, slug: copy.slug, name: typeof copy.name === "string" ? copy.name : copy.slug }
      : undefined;
  return {
    storageFull: o.storageFull === true,
    privateLimit: o.privateLimit === true,
    needsUsername: o.needsUsername === true,
    ...(named ? { copy: named } : {}),
  };
}

/**
 * Whether this session shows the offer. Beyond the backend's decision: the
 * session is view-only, it is the PCB or the schematic editor, and it is
 * neither a pinned repository view nor the phone layout (those stay as they are).
 */
export function forkOfferApplies(o: {
  offer: ForkOfferPayload | null;
  readOnly: boolean;
  pinnedView: boolean;
  mobile: boolean;
  tool: Tool;
}): boolean {
  return !!o.offer && o.readOnly && !o.pinnedView && !o.mobile && (o.tool === "pcbnew" || o.tool === "eeschema");
}

/** A copy of the project, by its address and name. */
export interface ForkCopyRef {
  scope: string;
  slug: string;
  name: string;
}

/**
 * Who is looking at what: the person, the project and the working copy, as
 * the boot payload names them. Null when the payload does not name a person
 * (no offer then). The dialog belongs to this, not to the hints: fresher
 * hints for the same key leave an open dialog alone, and another key is
 * another session that keeps nothing of the old one.
 */
export function forkSessionKey(
  boot: { me?: unknown; project?: { id?: unknown }; copy?: { id?: unknown } } | null | undefined,
): string | null {
  const userId = (boot?.me as { user?: { id?: unknown } | null } | null | undefined)?.user?.id;
  const projectId = boot?.project?.id;
  if (typeof userId !== "string" || !userId || typeof projectId !== "string" || !projectId) return null;
  const copyId = boot?.copy?.id;
  return `${userId}:${projectId}:${typeof copyId === "string" ? copyId : ""}`;
}

/** What the dialog needs to know about the session it is offered in. */
export interface ForkOfferSession {
  /** {@link forkSessionKey} of the session. */
  key: string;
  offer: ForkOfferPayload;
  /** The project on screen. */
  source: { scope: string; slug: string };
  /** The file the editor was opened on; the copy opens on the same one. */
  path?: string;
  /** The tool on screen, for a file whose name does not say it. */
  tool?: Tool;
}

/** An action the locked editor blocked, as it reports it (the `blocked` editor event). */
export interface BlockedReport {
  /** KiCad's name of the action, e.g. `pcbnew.InteractiveRouter.SingleTrack`. */
  name: string;
  /** How the visitor asked for it. `none`: nobody named it (KiCad's own follow-up, or a gesture). */
  source: "toolbar" | "menu" | "hotkey" | "none";
  /** Something was selected at that moment. */
  hasSelection: boolean;
}

/**
 * Drags and double-clicks. The selection tools run these by themselves, so they
 * arrive with no source; they mean an edit only when something is selected
 * (a double-click on empty space or a drag of a selection box changes nothing).
 */
const GESTURES: ReadonlySet<string> = new Set([
  "pcbnew.InteractiveMove.move",
  "pcbnew.InteractiveRouter.Drag45Degree",
  "pcbnew.InteractiveRouter.DragFreeAngle",
  "pcbnew.InteractiveEdit.properties",
  "eeschema.InteractiveMove.move",
  "eeschema.InteractiveMove.drag",
  "eeschema.InteractiveEdit.properties",
]);

/**
 * Shortcuts that every editor knows by name (`common.`) and the editor on
 * screen does nothing with: no tool of it handles the action, so the key does
 * nothing in a session that may edit either. The lock reports the name before
 * it is known whether anybody handles it. From KiCad's sources: the blocked
 * `common.` actions that have a shortcut, by which editor's tools bind them.
 */
const NOT_IN_THIS_EDITOR: Record<"pcbnew" | "eeschema", ReadonlySet<string>> = {
  // Find and Replace is the schematic's; the library tree is the library editors'.
  pcbnew: new Set(["common.Interactive.findAndReplace", "common.Control.libraryTreeSearch"]),
  eeschema: new Set(["common.Control.libraryTreeSearch"]),
};

/** Enter stands for a click of the mouse at the cursor, and a click edits nothing. */
const NOT_AN_EDIT: ReadonlySet<string> = new Set(["common.Control.cursorClick"]);

/**
 * What a blocked action says about the visitor:
 * - `ask`: a toolbar button or a menu item. Always the dialog.
 * - `nudge`: a hotkey, a drag or a double-click. The dialog the first time, a
 *   small hint once the visitor chose to keep viewing.
 * - null: not the visitor's doing. KiCad's own actions carry no source. And one
 *   engine holds both editors, so a key press also tries the other editor's
 *   action for that key: only an action of the editor on screen (or a common
 *   one that this editor handles) counts.
 */
export type BlockedMeaning = "ask" | "nudge" | null;

export function blockedMeans(report: BlockedReport, tool: Tool | undefined): BlockedMeaning {
  if (report.source === "toolbar" || report.source === "menu") return "ask";
  const own = tool === "pcbnew" ? "pcbnew." : tool === "eeschema" ? "eeschema." : null;
  if (!own) return null;
  if (report.source === "hotkey") {
    if (report.name.startsWith(own)) return "nudge";
    if (!report.name.startsWith("common.")) return null;
    return NOT_IN_THIS_EDITOR[tool as "pcbnew" | "eeschema"].has(report.name) || NOT_AN_EDIT.has(report.name)
      ? null
      : "nudge";
  }
  return report.hasSelection && report.name.startsWith(own) && GESTURES.has(report.name) ? "nudge" : null;
}

interface State {
  session: ForkOfferSession | null;
  open: boolean;
  /** A copy this session made and did not open: known here until the backend names a copy itself. */
  made?: ForkCopyRef;
  /** The visitor closed the dialog once: hotkeys, drags and double-clicks only show the hint from then on. */
  keptViewing: boolean;
  /** The hint ("View only. Fork to edit.") is on screen. */
  hint: boolean;
  /**
   * The safety net: a local change of the design was seen in this view-only
   * session, so the view on screen is no longer the project. Every way out of
   * the dialog except a finished fork then reloads the page.
   */
  tainted: boolean;
}

const NO_SESSION: State = { session: null, open: false, keptViewing: false, hint: false, tainted: false };

let state: State = NO_SESSION;
const listeners = new Set<() => void>();
/** The last hotkey report: a menu report of the same action right after it is the same key press. */
let lastHotkey: { name: string; at: number } | null = null;
/** A menu shortcut is reported as a hotkey and, in the same key press, as a menu item. */
const SAME_KEY_PRESS_MS = 250;

function set(next: State): void {
  state = next;
  for (const l of listeners) l();
}

/**
 * Bind the offer to the editor session on screen. The page fetches its boot
 * payload again now and then (every return to the tab): the same key then
 * only brings fresher hints, and an open dialog and a running fork stay.
 * A copy this session made stays known until the backend names a copy itself
 * (its answer is the newer knowledge; hints without a copy can be a lookup
 * that was cut short). Another key starts over, closed.
 */
export function bindForkOffer(session: ForkOfferSession): void {
  if (state.session?.key !== session.key) {
    lastHotkey = null;
    set({ ...NO_SESSION, session });
    return;
  }
  const { made, ...rest } = state;
  set({ ...rest, session, ...(made && !session.offer.copy ? { made } : {}) });
}

/** The session is over (the page left, or the offer was taken back). */
export function endForkOffer(): void {
  lastHotkey = null;
  set(NO_SESSION);
}

/** Open the dialog. False when there is no offer. */
export function openForkOffer(): boolean {
  if (!state.session) return false;
  set({ ...state, open: true, hint: false });
  return true;
}

/** Close the dialog: the visitor keeps viewing. */
export function closeForkOffer(): void {
  if (state.open) set({ ...state, open: false, keptViewing: true });
}

/**
 * The locked editor blocked an action. Opens the dialog or shows the hint when
 * the visitor asked for an edit with it ({@link blockedMeans}); returns what it
 * took the report for. One click or key press can report several times (every
 * action a key is bound to, a drag at every mouse move): while the dialog is
 * open, and while the hint is shown, further reports change nothing.
 */
export function reportBlocked(report: BlockedReport, now: number = Date.now()): BlockedMeaning {
  const session = state.session;
  if (!session) return null;
  let means = blockedMeans(report, session.tool);
  if (report.source === "hotkey") lastHotkey = { name: report.name, at: now };
  else if (
    report.source === "menu" &&
    lastHotkey?.name === report.name &&
    now - lastHotkey.at >= 0 &&
    now - lastHotkey.at < SAME_KEY_PRESS_MS
  ) {
    // The key press was already counted as a hotkey: never a second, stronger answer.
    means = blockedMeans({ ...report, source: "hotkey" }, session.tool);
  }
  if (!means || state.open) return means;
  if (means === "ask" || !state.keptViewing) set({ ...state, open: true, hint: false });
  else if (!state.hint) set({ ...state, hint: true });
  return means;
}

/** The hint was shown long enough, or was clicked. */
export function dismissForkHint(): void {
  if (state.hint) set({ ...state, hint: false });
}

/**
 * The safety net. The collab bindings saw a local change of the design in this
 * view-only session (wasm/collab/local-change): some control got past the lock,
 * and what is on screen is no longer the project. Offer the fork; the way back
 * to the real project is a reload, which the dialog does when it is closed.
 * Does nothing without an offer.
 */
export function noteLocalChange(): void {
  if (!state.session || (state.tainted && state.open)) return;
  set({ ...state, tainted: true, open: true, hint: false });
}

/** Whether `key` is still the session on screen. A fork that was started in
 *  another one must not act any more when its answer arrives. */
export function isForkOfferSession(key: string): boolean {
  return state.session?.key === key;
}

/** The session `key` made a copy and is about to load it. The copy is known from here on,
 *  whatever becomes of the navigation; the dialog stays as it is. */
export function rememberForkedCopy(key: string, copy: ForkCopyRef): void {
  if (!isForkOfferSession(key)) return;
  set({ ...state, made: { scope: copy.scope, slug: copy.slug, name: copy.name } });
}

/** The session `key` made a copy and stays in the viewer: close the dialog and
 *  remember the copy for the next time it opens. */
export function noteForkedCopy(key: string, copy: ForkCopyRef): void {
  if (!isForkOfferSession(key)) return;
  set({ ...state, open: false, keptViewing: true, made: { scope: copy.scope, slug: copy.slug, name: copy.name } });
}

export function forkOfferState(): Readonly<State> {
  return state;
}

const leaving = new Set<() => void | Promise<void>>();

/** How long the page waits for what ends at a leave before it leaves anyway. */
export const LEAVING_WAIT_MS = 2000;

/**
 * `cb` is called right before the page leaves for the copy: after a fork that
 * worked, and at a click on a link to the copy. What runs only in this tab (a
 * live simulation, its sound) ends there and not a moment later, when the
 * browser has the new page. A `cb` that answers with a promise is waited for:
 * the page leaves when the run has ended, not when it was asked to. Returns
 * the function that takes `cb` off.
 */
export function onForkLeaving(cb: () => void | Promise<void>): () => void {
  leaving.add(cb);
  return () => {
    leaving.delete(cb);
  };
}

/**
 * The page is about to leave for the copy. Every listener is told at once, in
 * this call. The promise is through when all of them are, or after `waitMs`:
 * a run that does not end must not keep the visitor from the copy. A listener
 * that throws or rejects stops nobody else, and the promise never rejects.
 */
export function forkLeaving(waitMs: number = LEAVING_WAIT_MS): Promise<void> {
  const failed = (err: unknown): void => console.error("[fork-offer] leaving listener failed:", err);
  const pending: Promise<unknown>[] = [];
  for (const cb of [...leaving]) {
    try {
      const done = cb();
      if (done && typeof done.then === "function") pending.push(Promise.resolve(done).catch(failed));
    } catch (err) {
      failed(err);
    }
  }
  if (pending.length === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, waitMs);
    void Promise.all(pending).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * KiCad keeps a question for the browser on every page that has a file open
 * ("PCB file changes are unsaved": the wasm platform layer sets
 * `window.onbeforeunload` for it, in every session). Once the visitor has
 * clicked anything, the browser then asks "Leave site? Changes you made may
 * not be saved." before every navigation. A locked engine has nothing to save,
 * so on a way out that the dialog itself offers (the copy, the reload after a
 * local change, the username and sign-in pages) the question only stands in
 * the way. Found by hand in Chrome on 2026-12-02: a browser driven by a test
 * answers the question itself, so no test had seen it.
 *
 * The question goes only when THIS page's engine was locked at its boot
 * ({@link noteEngineLocked}). The offer follows the newest boot payload, and
 * the lock is set once, at boot: a member who lost their role while the editor
 * was open can get the offer on an engine that still takes edits. Their page
 * keeps the question.
 */
export function dropUnloadPrompt(): void {
  if (engineLocked && typeof window !== "undefined") window.onbeforeunload = null;
}

let engineLocked = false;

/** The editor component says whether the engine on this page is locked: true
 *  once the lock was applied at boot, false when that engine goes away. */
export function noteEngineLocked(locked: boolean): void {
  engineLocked = locked;
}

/**
 * Load the copy at `url` in this tab, once what runs only here has ended
 * ({@link forkLeaving}). `go` is the navigation (a test passes its own).
 * `wanted` is asked after that wait, which can take two seconds: a session
 * that ended meanwhile (the offer was taken back, another person signed in)
 * loads nothing.
 */
export async function leaveForCopy(
  url: string,
  go: (url: string) => void = (u) => window.location.assign(u),
  wanted: () => boolean = () => true,
): Promise<void> {
  await forkLeaving();
  if (!wanted()) return;
  dropUnloadPrompt();
  go(url);
}

export function useForkOffer(): Readonly<State> {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    forkOfferState,
    forkOfferState,
  );
}
