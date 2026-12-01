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

interface State {
  session: ForkOfferSession | null;
  open: boolean;
  /** A copy this session made and did not open: known here until the backend names a copy itself. */
  made?: ForkCopyRef;
}

let state: State = { session: null, open: false };
const listeners = new Set<() => void>();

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
  if (state.session?.key !== session.key) set({ session, open: false });
  else set({ session, open: state.open, ...(state.made && !session.offer.copy ? { made: state.made } : {}) });
}

/** The session is over (the page left, or the offer was taken back). */
export function endForkOffer(): void {
  set({ session: null, open: false });
}

/** Open the dialog. False when there is no offer. */
export function openForkOffer(): boolean {
  if (!state.session) return false;
  set({ ...state, open: true });
  return true;
}

export function closeForkOffer(): void {
  if (state.open) set({ ...state, open: false });
}

/** Whether `key` is still the session on screen. A fork that was started in
 *  another one must not act any more when its answer arrives. */
export function isForkOfferSession(key: string): boolean {
  return state.session?.key === key;
}

/** The session `key` made a copy and stays in the viewer: close the dialog and
 *  remember the copy for the next time it opens. */
export function noteForkedCopy(key: string, copy: ForkCopyRef): void {
  if (!isForkOfferSession(key)) return;
  set({ ...state, open: false, made: { scope: copy.scope, slug: copy.slug, name: copy.name } });
}

export function forkOfferState(): Readonly<State> {
  return state;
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
