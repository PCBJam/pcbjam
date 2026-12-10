// The CDN snapshot of the KiCad libraries as pure data: what publish-libs puts
// and what the demo's cdnLibsSource (web/standalone/src/wasm/libs/cdn-source.ts)
// reads. No node APIs in here, so the standalone's unit tests can build a
// snapshot and read it back through the real client (cdn-snapshot.test.ts).

import { encodeBundle, type SyncManifest } from "../../../web/pcbjam-shared/src/sync-wire.js";

export type CdnLibKind = "symbol" | "footprint";

/**
 * Top manifest schema. 2: a library's id carries its kind (cdnLibId).
 *
 * Schema 1 used the bare library name as the id, and so as the storage key and
 * the browser cache name. KiCad uses 22 names for both a symbol and a footprint
 * library (Jumper, Converter_DCDC, Sensor, ...); those shared one key, and the
 * later put replaced the other kind's library.
 */
export const CDN_LIBS_SCHEMA = 2;

/** A library's id in a snapshot: opaque to the client, unique across kinds.
 *  `legacy` gives the schema 1 id (the bare name), for a top-up of such a tag. */
export const cdnLibId = (kind: CdnLibKind, lib: string, legacy = false): string =>
  legacy ? lib : `${kind}-${lib}`;

export interface SnapshotLib {
  id: string;
  /** The library's KiCad name: its nickname in the lib table. */
  name: string;
  kind: CdnLibKind;
  itemCount: number;
  manifest: SyncManifest;
  /** encodeBundle(manifest, bodies): the cold-init payload, before compression.
   *  A published bundle is stored brotli-compressed (Content-Encoding: br); the
   *  browser undoes that, so the client reads these bytes. */
  bundle: Uint8Array;
}

/** One extracted library as its snapshot objects (`<id>/manifest`, `<id>/bundle`). */
export function snapshotLib(
  lib: {
    lib: string;
    kind: CdnLibKind;
    items: ReadonlyArray<{ kind: string; name: string; body: string }>;
  },
  sha256hex: (bytes: Uint8Array) => string,
  legacyIds = false,
): SnapshotLib {
  const enc = new TextEncoder();
  const bodies = lib.items.map(
    (it): [string, Uint8Array] => [`${it.kind}/${it.name}`, enc.encode(it.body)],
  );
  const entries: SyncManifest["entries"] = {};
  for (const [path, body] of bodies) {
    entries[path] = { hash: sha256hex(body), size: body.length, mtime: 0 };
  }
  const manifest: SyncManifest = { version: 1, entries };
  return {
    id: cdnLibId(lib.kind, lib.lib, legacyIds),
    name: lib.lib,
    kind: lib.kind,
    itemCount: lib.items.length,
    manifest,
    bundle: encodeBundle(manifest, bodies),
  };
}

/**
 * One entry of fp-index.json: `[key, [[footprint name, unique pads], ...]]`.
 * The key is the library's ID, not its nickname: the editor looks a library up
 * in the index by the tail of its lib-table URI, `/mnt/pcbjam/<id>` (kicad
 * pcbnew.cpp `filterFootprints`), and skips a library the index does not have.
 */
export function fpIndexEntry(
  lib: { lib: string; items: ReadonlyArray<{ name: string; body: string }> },
  countPads: (body: string) => number,
  legacyIds = false,
): [string, Array<[string, number]>] {
  return [
    cdnLibId("footprint", lib.lib, legacyIds),
    lib.items.map((it) => [it.name, countPads(it.body)]),
  ];
}
