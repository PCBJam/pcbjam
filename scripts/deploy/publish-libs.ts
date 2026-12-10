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
//   bundle     encodeBundle(manifest, bodies)  — cold-init payload (all bodies),
//              stored brotli-compressed with Content-Encoding: br (the browser
//              undoes it): ~12 MB for the whole set, where the raw bundles are
//              ~530 MB. `--compress none` stores them raw; it is the default of
//              `--driver local`, whose layout a plain static server serves
//              (dev-demo --libs-local) and such a server sends no Content-Encoding.
// + `<prefix>/<libTag>/fp-index.json` { schema, tag, libs: { <id>: [[name, pads], …] } }
//   — the publish-time footprint index: unique electrical pad count per footprint,
//   so the editor's symbol-chooser footprint selector can filter EVERY footprint
//   lib without fat-loading a single body (kicad pcbnew.cpp `filterFootprints`,
//   which finds a library by its id: the tail of its lib-table URI).
// + `<prefix>/<libTag>/sizes.json` { schema, tag, libs: { <id>: <storedBundleBytes> } }
//   — what each bundle costs to download (its stored size), for the standalone's
//   download-consent dialog (standalone-load-ux 0001).
// + top `<prefix>/<libTag>/manifest.json` { schema, tag, libs:[{id,name,kind,itemCount}] }
//   — put LAST: it is the key that makes the tag visible, so a run that dies
//   earlier leaves nothing a client reads, and the next run starts over.
// All immutable (content is pinned by the tag): never rewrite a published tag in
// place. Browsers keep what they fetched and do not ask again, so changed bytes
// under the same tag reach some visitors and not others. Changed bytes get a new tag.
// A schema 1 tag (ids are bare names, bundles raw) published before fp-index.json /
// sizes.json existed gets a TOP-UP run: bundles/manifests are skipped (immutable +
// present), only the missing index and/or sizes files are computed (pure local
// work) and put, with the ids of that tag's manifest.json.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";
import { extractAllLibs } from "../../web/backend/src/extract/extract-libs.js";
import { countUniquePads } from "../../web/backend/src/extract/kicad-pretty.js";
import { IMMUTABLE, makeStore, putJSON, sha256hex } from "./lib/cdn-store.mjs";
import { CDN_LIBS_SCHEMA, fpIndexEntry, snapshotLib } from "./lib/libs-snapshot.js";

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
  /** null: brotli on R2, raw in a local layout. */
  compress: "br" | "none" | null;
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
    compress: null,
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
      // How a bundle is stored: br (default on R2) or none (default in a local
      // layout). Quality 9 with the largest standard window: ~45x on these bundles.
      case "--compress": a.compress = next() as "br" | "none"; break;
      case "--quality": a.quality = Number(next()); break;
      default: throw new Error(`unknown arg: ${argv[i]}`);
    }
  }
  if (!a.libTag) throw new Error("--lib-tag <kicad library tag> is required");
  if (a.compress !== null && a.compress !== "br" && a.compress !== "none")
    throw new Error("--compress takes br or none");
  if (!a.symbolsSrc && !a.footprintsSrc && !a.clone)
    throw new Error("need --clone <dir>, or --symbols-src / --footprints-src");
  if (a.driver === "local" && !a.out) a.out = ".cdn-out";
  return a;
}

/** Whether the checkout in `dir` is at the TAG `ref` (a branch of that name
 *  does not count: a snapshot is named after a release tag). */
function atTag(dir: string, ref: string): boolean {
  const rev = (r: string) =>
    execFileSync("git", ["-C", dir, "rev-parse", "--verify", "--quiet", r], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    return rev("HEAD") === rev(`refs/tags/${ref}^{commit}`);
  } catch {
    return false; // no such tag there
  }
}

/** Shallow full clone of a lib repo at a tag (idempotent: reuse one that is
 *  there, when it is at that tag: a snapshot is named after it). */
function cloneFull(url: string, dest: string, ref: string): void {
  if (existsSync(dest)) {
    if (!atTag(dest, ref))
      throw new Error(`clone: ${dest} is present but not at ${ref}: remove it, or pass another --clone dir`);
    console.log(`clone: ${dest} present at ${ref} — reusing`);
    return;
  }
  mkdirSync(dirname(dest), { recursive: true });
  console.log(`clone: ${url} @ ${ref} → ${dest}`);
  execFileSync("git", ["clone", "--depth", "1", "--branch", ref, url, dest], {
    stdio: "inherit",
  });
  // `--branch` also takes a branch name; only the tag itself is a snapshot.
  if (!atTag(dest, ref)) throw new Error(`clone: ${url} has no tag ${ref} (a branch is not a release)`);
}

/** A bundle as stored. LGWIN 24 is the largest window a browser decodes; the
 *  biggest bundles (~20 MB of near-identical symbols) repeat far beyond the
 *  default 4 MB one. */
function storedBundle(
  raw: Uint8Array,
  compress: "br" | "none",
  quality: number,
): { bytes: Uint8Array; encoding: "br" | null } {
  if (compress === "none") return { bytes: raw, encoding: null };
  return {
    bytes: brotliCompressSync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: quality,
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

  // A local layout is read through a plain static server: raw unless asked.
  const compress = a.compress ?? (store.kind === "local" ? "none" : "br");

  // Skip-if-exists: the snapshot is immutable + content-pinned by the tag.
  // manifest.json goes up last, so a tag that has one is complete. Only a
  // schema 1 tag published before fp-index.json / sizes.json existed drops into
  // a TOP-UP run: recompute + put just the missing derived files (pure local
  // work; no bundle/manifest puts), with that tag's ids and its raw bundles.
  const top = a.force ? null : (store.getJSON(topKey) as { schema?: number } | null);
  const published = !!top;
  const legacyIds = published && (top?.schema ?? 1) < CDN_LIBS_SCHEMA;
  const haveIndex = published && (!legacyIds || !!store.getJSON(indexKey));
  const haveSizes = published && (!legacyIds || !!store.getJSON(sizesKey));
  if (published && haveIndex && haveSizes) {
    console.log(`publish-libs: ${topKey} already published — skipping (a published tag is never rewritten: publish a new tag)`);
    return;
  }
  if (a.force && store.kind !== "local") {
    console.warn(
      "publish-libs: --force rewrites a tag in place. Browsers that already fetched it " +
        "keep the old bytes; publish changed bytes under a new tag.",
    );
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
  const totals = { raw: 0, stored: 0 };
  let totalItems = 0;
  for (const extracted of libs) {
    const { kind, items } = extracted;
    if (kind === "footprint" && !haveIndex) {
      const [key, rows] = fpIndexEntry(extracted, countUniquePads, legacyIds);
      fpIndexLibs[key] = rows;
    }
    // bundles/manifests already live under a published tag; a sizes top-up
    // still re-encodes each bundle LOCALLY (deterministic from the same tag's
    // sources) to measure it — nothing is re-put.
    if (published && haveSizes) continue;

    const snap = snapshotLib(extracted, sha256hex, legacyIds);
    if (published) {
      // A schema 1 tag stores its bundles raw: this is the stored size.
      sizesLibs[snap.id] = snap.bundle.byteLength;
      continue;
    }

    const stored = storedBundle(snap.bundle, compress, a.quality);
    // The size of the very bytes put: what a browser downloads.
    sizesLibs[snap.id] = stored.bytes.byteLength;
    totals.raw += snap.bundle.byteLength;
    totals.stored += stored.bytes.byteLength;
    putJSON(store, `${base}/${snap.id}/manifest`, snap.manifest, IMMUTABLE);
    store.put(`${base}/${snap.id}/bundle`, stored.bytes, {
      contentType: "application/octet-stream",
      contentEncoding: stored.encoding,
      cacheControl: IMMUTABLE,
    });
    topLibs.push({ id: snap.id, name: snap.name, kind, itemCount: snap.itemCount });
    totalItems += items.length;
  }

  if (!haveIndex) {
    putJSON(store, indexKey, { schema: 1, tag: a.libTag, libs: fpIndexLibs }, IMMUTABLE);
  }
  if (!haveSizes) {
    putJSON(store, sizesKey, { schema: 1, tag: a.libTag, libs: sizesLibs }, IMMUTABLE);
  }
  if (!published) {
    // LAST: the key that makes the tag visible to clients, and to the next run.
    topLibs.sort((x, y) => x.id.localeCompare(y.id));
    putJSON(store, topKey, { schema: CDN_LIBS_SCHEMA, tag: a.libTag, libs: topLibs }, IMMUTABLE);
    console.log(
      `publish-libs: bundles ${(totals.raw / 1e6).toFixed(1)} MB → ` +
        `${(totals.stored / 1e6).toFixed(1)} MB stored` +
        (compress === "br" ? ` (br q${a.quality})` : " (raw)"),
    );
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
