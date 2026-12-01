/**
 * Fork on edit (project-page 0006), the safety net of a view-only session.
 *
 * KiCad reports local changes of the design to the page in a locked session
 * too, and the collab modules drop those reports for a viewer: local state
 * never reaches the shared document. A report there still means something:
 * some control got past the lock, and the view on screen now differs from the
 * real project. While the editor shows the fork offer it listens here, and
 * then offers the fork; the way back to the real project is a reload.
 *
 * Without a listener (every other viewer) a report is dropped as before.
 */
export type LocalChangeKind =
  /** Items of the open board or sheet. */
  | "items"
  /** Items of a sheet that is not the open one. */
  | "offSheetItems"
  /** The header of a file (setup, layers, title block). */
  | "header"
  /** A file's embedded data (fonts). */
  | "embedded";

let listener: ((kind: LocalChangeKind) => void) | null = null;

/** Set (or, with null, remove) the one listener. Returns the remover for an effect. */
export function setViewerLocalChangeListener(cb: ((kind: LocalChangeKind) => void) | null): () => void {
  listener = cb;
  return () => {
    if (listener === cb) listener = null;
  };
}

/** A view-only binding saw a local change. Runs inside the engine's emit, so it never throws. */
export function viewerLocalChange(kind: LocalChangeKind): void {
  if (!listener) return;
  try {
    listener(kind);
  } catch (err) {
    console.error("[collab] local-change listener failed:", err);
  }
}
