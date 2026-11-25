// Own module so the collab entry can name it without pulling the lazily
// imported gateway transport into its chunk.

/**
 * selfhost 0004 part 1: the doc was preloaded over HTTP, and the room's state
 * vector does not cover the preload. Within one CRDT history it always does
 * (the preload IS the room's state, and a room's state only grows), so the
 * room's history was replaced since (an `onLoad` compaction). Answering would
 * merge two histories (the double-layout shape of ysync-review bug 06), so
 * the facade stops: the owner drops doc + facade and connects without a
 * preload. Not a subscription refusal: retrying (fresh) is the fix.
 */
export class CollabPreloadMismatchError extends Error {
  constructor(public readonly docPath: string) {
    super(`collab preload of ${docPath} belongs to a replaced history; reconnect without it`);
    this.name = "CollabPreloadMismatchError";
  }
}
