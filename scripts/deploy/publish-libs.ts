// Publish the FULL default KiCad symbol + footprint set to the CDN as
// version-pinned r2-idb-sync STATIC ORIGINS (one per lib), which the demo's
// cdnLibsSource opens read-only + IDB-cached (1 bundle cold, 0 warm). See
// docs/features/r2-idb-sync + wasm/libs/cdn-source.ts.
//
//   npx tsx scripts/deploy/publish-libs.ts --lib-tag 10.0.3 \
//     --symbols-src <kicad-symbols checkout> --footprints-src <kicad-footprints> \
//     --driver local --out /tmp/cdn-libs
//   npx tsx scripts/deploy/publish-libs.ts --lib-tag 10.0.3 --symbols-src … \
//     --footprints-src … --driver r2 --bucket pcbjam-cdn --remote
//
// Keyed by the upstream KiCad library tag (libs/kicad/<libTag>/), published ONCE
// per tag: if <prefix>/<libTag>/manifest.json already exists it SKIPS the whole
// run (override with --force) — so it's decoupled from the app/demo deploy.
//
// Per lib `<prefix>/<libTag>/<id>/`, `<id>` being `<kind>-<lib>` (lib/libs-snapshot.ts:
// KiCad uses 22 names for both a symbol and a footprint library, so the bare
// name is not a key):
//   manifest   SyncManifest { version, entries: { "<kind>/<name>": {hash,size,mtime} } }
//   bundle     encodeBundle(manifest, bodies)  — cold-init payload (all bodies)
// + `<prefix>/<libTag>/pack-<kind>.bin`: every bundle of one kind in one brotli
//   file (Content-Encoding: br), and `pack.json` { schema, tag, packs: { <kind>:
//   { file, bytes, rawBytes, libs } } } pointing at them. A first visit downloads
//   two files of a few MB, not ~380 uncompressed bundles (~500 MB). Put before
//   manifest.json, so a published tag always has its packs.
//   `--compress none` stores them raw, for a local layout behind a plain static
//   server (which cannot send Content-Encoding); the client then never picks them.
// + top `<prefix>/<libTag>/manifest.json` { schema, tag, libs:[{id,name,kind,itemCount}] }
// + `<prefix>/<libTag>/fp-index.json` { schema, tag, libs: { <libId>: [[name, pads], …] } }
//   — the publish-time footprint index: unique electrical pad count per footprint,
//   so the editor's symbol-chooser footprint selector can filter EVERY footprint
//   lib without fat-loading a single body (kicad pcbnew.cpp `filterFootprints`).
// + `<prefix>/<libTag>/sizes.json` { schema, tag, libs: { <id>: <bundleBytes> } }
//   — per-lib bundle byte counts for the standalone's download-consent dialog
//   (standalone-load-ux 0001). A SEPARATE key (not a manifest.json field) on
//   purpose: manifest.json is stored IMMUTABLE, so re-putting it to add sizes
//   could serve stale from edge caches; a new key can't.
// All immutable (content is pinned by the tag).
// A tag published before fp-index.json / sizes.json existed gets a TOP-UP run:
// bundles/manifests are skipped (immutable + present), only the missing index
// and/or sizes files are computed (pure local work) and put. A top-up never
// adds packs, and keeps the ids of the tag's manifest.json (schema 1: bare names).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";
import { extractAllLibs } from "../../web/backend/src/extract/extract-libs.js";
import { countUniquePads } from "../../web/backend/src/extract/kicad-pretty.js";
import { IMMUTABLE, makeStore, putJSON, sha256hex } from "./lib/cdn-store.mjs";
import {
  CDN_LIB_KINDS,
  CDN_LIBS_SCHEMA,
  CDN_PACK_SCHEMA,
  cdnPackFile,
  encodeCdnPack,
  snapshotLib,
  type CdnLibKind,
  type CdnPacksFile,
  type SnapshotLib,
} from "./lib/libs-snapshot.js";

// Upstream KiCad library repos (full set lives here; tagged per KiCad release).
const SYMBOLS_URL = "https://gitlab.com/kicad/libraries/kicad-symbols.git";
const FOOTPRINTS_URL = "https://gitlab.com/kicad/libraries/kicad-footprints.git";

interface Args {
  libTag: string | null;
  symbolsSrc: string | null;
  footprintsSrc: string | null;
  clone: string | null;
  driver: string;
  out: string | null;
  bucket: string;
  remote: boolean;
  prefix: string;
  force: boolean;
  compress: "br" | "none";
  quality: number;
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    libTag: null,
    symbolsSrc: null,
    footprintsSrc: null,
    clone: null,
    driver: "local",
    out: null,
    bucket: "pcbjam-cdn",
    remote: false,
    prefix: "libs/kicad",
    force: false,
    compress: "br",
    quality: 9,
  };
  for (let i = 2; i < argv.length; i++) {
    const next = () => argv[++i]!;
    switch (argv[i]) {
      case "--lib-tag": a.libTag = next(); break;
      case "--symbols-src": a.symbolsSrc = next(); break;
      case "--footprints-src": a.footprintsSrc = next(); break;
      // Clone both upstream repos at --lib-tag into <dir>/{kicad-symbols,
      // kicad-footprints} (full, shallow) and use them as the sources.
      case "--clone": a.clone = next(); break;
      case "--driver": a.driver = next(); break;
      case "--out": a.out = next(); break;
      case "--bucket": a.bucket = next(); break;
      case "--remote": a.remote = true; break;
      case "--prefix": a.prefix = next(); break;
      case "--force": a.force = true; break;
      // The packs: brotli (default) or raw. Quality 9 with the largest standard
      // window is what the platform's library pack uses: ~45x on these bundles.
      case "--compress": a.compress = next() as "br" | "none"; break;
      case "--quality": a.quality = Number(next()); break;
      default: throw new Error(`unknown arg: ${argv[i]}`);
    }
  }
  if (!a.libTag) throw new Error("--lib-tag <kicad library tag> is required");
  if (a.compress !== "br" && a.compress !== "none")
    throw new Error("--compress takes br or none");
  if (!a.symbolsSrc && !a.footprintsSrc && !a.clone)
    throw new Error("need --clone <dir>, or --symbols-src / --footprints-src");
  if (a.driver === "local" && !a.out) a.out = ".cdn-out";
  return a;
}

/** Shallow full clone of a lib repo at a tag (idempotent: skip if present). */
function cloneFull(url: string, dest: string, ref: string): void {
  if (existsSync(dest)) {
    console.log(`clone: ${dest} present — reusing`);
    return;
  }
  mkdirSync(dirname(dest), { recursive: true });
  console.log(`clone: ${url} @ ${ref} → ${dest}`);
  execFileSync("git", ["clone", "--depth", "1", "--branch", ref, url, dest], {
    stdio: "inherit",
  });
}

/** A pack as stored. LGWIN 24 is the largest window a browser decodes; the
 *  bundles repeat each other far beyond the default 4 MB one. */
function compressPack(
  raw: Uint8Array,
  a: Pick<Args, "compress" | "quality">,
): { bytes: Uint8Array; encoding: "br" | null } {
  if (a.compress === "none") return { bytes: raw, encoding: null };
  return {
    bytes: brotliCompressSync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: a.quality,
        [zlibConstants.BROTLI_PARAM_LGWIN]: 24,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
      },
    }),
    encoding: "br",
  };
}

async function main(): Promise<void> {
  const a = parseArgs(process.argv);
  const store = makeStore(a.driver, a);
  const base = `${a.prefix}/${a.libTag}`;
  const topKey = `${base}/manifest.json`;
  const indexKey = `${base}/fp-index.json`;
  const sizesKey = `${base}/sizes.json`;

  // Skip-if-exists: the snapshot is immutable + content-pinned by the tag.
  // A tag published before fp-index.json / sizes.json existed drops into a
  // TOP-UP run: recompute + put just the missing derived files (pure local
  // work; no bundle/manifest puts).
  const top = a.force ? null : (store.getJSON(topKey) as { schema?: number } | null);
  const published = !!top;
  // A top-up prices the ids the tag's manifest.json lists.
  const legacyIds = published && (top?.schema ?? 1) < CDN_LIBS_SCHEMA;
  const haveIndex = published && !!store.getJSON(indexKey);
  const haveSizes = published && !!store.getJSON(sizesKey);
  if (published && haveIndex && haveSizes) {
    console.log(`publish-libs: ${topKey} already published — skipping (use --force)`);
    return;
  }

  console.log(
    `publish-libs: tag=${a.libTag} driver=${store.kind} → ${a.prefix}/${a.libTag}/` +
      (published ? " (top-up: derived files only)" : ""),
  );

  // Source the full set from upstream when asked (CI path); --symbols-src /
  // --footprints-src still win if also given (local checkouts).
  if (a.clone) {
    const symDest = join(a.clone, "kicad-symbols");
    const fpDest = join(a.clone, "kicad-footprints");
    cloneFull(SYMBOLS_URL, symDest, a.libTag);
    cloneFull(FOOTPRINTS_URL, fpDest, a.libTag);
    a.symbolsSrc ??= symDest;
    a.footprintsSrc ??= fpDest;
  }

  const libs = await extractAllLibs({
    // Symbols are only needed for bundles (fresh publish) or sizes (top-up);
    // the fp-index alone covers footprints only.
    symbolsSrc: published && haveSizes ? undefined : (a.symbolsSrc ?? undefined),
    footprintsSrc: a.footprintsSrc ?? undefined,
  });

  const topLibs: Array<{ id: string; name: string; kind: string; itemCount: number }> = [];
  const fpIndexLibs: Record<string, Array<[string, number]>> = {};
  const sizesLibs: Record<string, number> = {};
  // A fresh publish keeps every bundle until its kind's pack is built (~500 MB).
  const packLibs: Record<CdnLibKind, SnapshotLib[]> = { symbol: [], footprint: [] };
  let totalItems = 0;
  for (const extracted of libs) {
    const { lib, kind, items } = extracted;
    if (kind === "footprint" && !haveIndex) {
      // Keyed by the library's name: the editor reads these as nicknames.
      fpIndexLibs[lib] = items.map((it) => [it.name, countUniquePads(it.body)]);
    }
    // bundles/manifests already live under a published tag; a sizes top-up
    // still re-encodes each bundle LOCALLY (deterministic from the same tag's
    // sources) to measure it — nothing is re-put.
    if (published && haveSizes) continue;

    const snap = snapshotLib(extracted, sha256hex, legacyIds);
    sizesLibs[snap.id] = snap.bundle.byteLength;
    if (published) continue;

    putJSON(store, `${base}/${snap.id}/manifest`, snap.manifest, IMMUTABLE);
    store.put(`${base}/${snap.id}/bundle`, snap.bundle, {
      contentType: "application/octet-stream",
      contentEncoding: null,
      cacheControl: IMMUTABLE,
    });
    topLibs.push({ id: snap.id, name: snap.name, kind, itemCount: snap.itemCount });
    packLibs[kind].push(snap);
    totalItems += items.length;
  }

  if (!published) {
    // The packs go up before manifest.json, the key that makes the tag visible.
    const packs: CdnPacksFile["packs"] = {};
    for (const kind of CDN_LIB_KINDS) {
      if (packLibs[kind].length === 0) continue;
      const raw = encodeCdnPack(packLibs[kind], a.libTag!);
      const { bytes, encoding } = compressPack(raw, a);
      store.put(`${base}/${cdnPackFile(kind)}`, bytes, {
        contentType: "application/octet-stream",
        contentEncoding: encoding,
        cacheControl: IMMUTABLE,
      });
      packs[kind] = {
        file: cdnPackFile(kind),
        bytes: bytes.byteLength,
        rawBytes: raw.byteLength,
        libs: packLibs[kind].length,
      };
      console.log(
        `publish-libs: ${kind} pack: ${packLibs[kind].length} libs, ` +
          `${(raw.byteLength / 1e6).toFixed(1)} MB → ${(bytes.byteLength / 1e6).toFixed(1)} MB` +
          (encoding ? ` (${encoding} q${a.quality})` : " (raw)"),
      );
      packLibs[kind] = [];
    }
    const packsFile: CdnPacksFile = { schema: CDN_PACK_SCHEMA, tag: a.libTag!, packs };
    putJSON(store, `${base}/pack.json`, packsFile, IMMUTABLE);

    topLibs.sort((x, y) => x.id.localeCompare(y.id));
    putJSON(store, topKey, { schema: CDN_LIBS_SCHEMA, tag: a.libTag, libs: topLibs }, IMMUTABLE);
  }
  if (!haveIndex) {
    putJSON(store, indexKey, { schema: 1, tag: a.libTag, libs: fpIndexLibs }, IMMUTABLE);
  }
  if (!haveSizes) {
    putJSON(store, sizesKey, { schema: 1, tag: a.libTag, libs: sizesLibs }, IMMUTABLE);
  }

  const fpIndexCount = Object.values(fpIndexLibs).reduce((n, v) => n + v.length, 0);
  console.log(
    published
      ? `publish-libs: done — top-up (${haveIndex ? "" : `fp-index: ${fpIndexCount} footprints`}` +
          `${!haveIndex && !haveSizes ? ", " : ""}` +
          `${haveSizes ? "" : `sizes: ${Object.keys(sizesLibs).length} libs`})`
      : `publish-libs: done — ${topLibs.length} libs, ${totalItems} items ` +
          `(+fp-index: ${fpIndexCount} footprints, +sizes) → ${topKey}`,
  );
  if (store.kind === "local") console.log(`local layout under: ${a.out}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
