import { execFile, spawn } from "node:child_process";
import { access, realpath, rename, rm } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractAll,
  FOOTPRINT_MANIFEST,
  SYMBOL_MANIFEST,
} from "./extract-libs.js";

/**
 * Self-provision the example libraries the GPL reference backend serves, so a
 * bare `pcbjam` clone Just Works: clone the curated slice of upstream KiCad
 * symbol + footprint libraries (cached), extract them into the serve format,
 * and leave them in `<backend>/.libs` (which `libsConfig()` defaults to).
 *
 * Wired into the backend's `dev`/`start` (see package.json). Idempotent and
 * offline after the first run:
 *   - if `.libs` holds every library and item of the pick lists, it does
 *     nothing (no network);
 *   - otherwise it shallow + blobless + sparse-clones ONLY the needed lib dirs
 *     into `.cache/` (or adds the missing ones to that clone), extracts them
 *     into a new folder and puts it in place of `.libs` once it is complete.
 *
 * Re-provision from scratch with `FORCE_EXAMPLE_LIBS=1`.
 */

// KiCad library tag to pin. 10.0.x ships the unpacked one-symbol-per-file
// (`<Lib>.kicad_symdir/`) format the extractor parses; 9.0.x is monolithic.
const KICAD_REF = "10.0.3";
const SYMBOLS_URL = "https://gitlab.com/kicad/libraries/kicad-symbols.git";
const FOOTPRINTS_URL = "https://gitlab.com/kicad/libraries/kicad-footprints.git";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(HERE, "../..");
const CACHE_DIR = path.join(BACKEND_ROOT, ".cache");
const OUT_DIR = path.join(BACKEND_ROOT, ".libs");
const SYMBOLS_SRC = path.join(CACHE_DIR, "kicad-symbols");
const FOOTPRINTS_SRC = path.join(CACHE_DIR, "kicad-footprints");

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${cmd} ${args.join(" ")} exited ${code}`)),
    );
  });
}

/** The top folder of the git checkout `dir` is in, or null when it is in none. */
function gitTop(dir: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["-C", dir, "rev-parse", "--show-toplevel"], (err, stdout) =>
      resolve(err ? null : stdout.trim()),
    );
  });
}

async function exists(p: string): Promise<boolean> {
  return access(p)
    .then(() => true)
    .catch(() => false);
}

/**
 * Blobless + shallow + cone-sparse clone of only the lib directories we need
 * (kicad-footprints is large; we want a few `.pretty` dirs, not all of it).
 */
async function ensureCheckout(
  url: string,
  dest: string,
  sparseDirs: string[],
): Promise<void> {
  if (await exists(dest)) {
    // cached: stay offline, unless the pick list has grown since the clone
    const missing = (await Promise.all(sparseDirs.map((d) => exists(path.join(dest, d))))).some((there) => !there);
    if (!missing) return;
    // Only a clone of its own is changed: a folder without its own .git would
    // let git find the pcbjam checkout around it.
    const top = await gitTop(dest);
    if (top !== null && top === (await realpath(dest))) {
      console.log(`[example-libs] ${dest}: the pick list grew, checking out its ${sparseDirs.length} dir(s)…`);
      await run("git", ["-C", dest, "sparse-checkout", "set", ...sparseDirs]);
      return;
    }
    console.log(`[example-libs] ${dest} is no clone of its own: cloning it again`);
    await rm(dest, { recursive: true, force: true });
  }
  console.log(`[example-libs] cloning ${url} @ ${KICAD_REF} (sparse)…`);
  await run("git", [
    "clone",
    "--filter=blob:none",
    "--no-checkout",
    "--depth",
    "1",
    "--branch",
    KICAD_REF,
    url,
    dest,
  ]);
  await run("git", ["-C", dest, "sparse-checkout", "init", "--cone"]);
  await run("git", ["-C", dest, "sparse-checkout", "set", ...sparseDirs]);
  await run("git", ["-C", dest, "checkout"]);
}

async function provisioned(): Promise<boolean> {
  // Every library's index and every item of both pick lists is there: a list
  // that grew provisions again.
  const files = [
    ...[...Object.keys(SYMBOL_MANIFEST), ...Object.keys(FOOTPRINT_MANIFEST)].map((lib) => path.join(OUT_DIR, lib, "index.json")),
    ...Object.entries(SYMBOL_MANIFEST).flatMap(([lib, names]) => names.map((n) => path.join(OUT_DIR, lib, `${n}.kicad_sym`))),
    ...Object.entries(FOOTPRINT_MANIFEST).flatMap(([lib, names]) => names.map((n) => path.join(OUT_DIR, lib, `${n}.kicad_mod`))),
  ];
  return (await Promise.all(files.map(exists))).every(Boolean);
}

async function main(): Promise<void> {
  const force = process.env.FORCE_EXAMPLE_LIBS === "1";
  if (!force && (await provisioned())) {
    console.log(`[example-libs] ${OUT_DIR} already provisioned — skipping`);
    return;
  }

  const symbolDirs = Object.keys(SYMBOL_MANIFEST).map((l) => `${l}.kicad_symdir`);
  const footprintDirs = Object.keys(FOOTPRINT_MANIFEST).map((l) => `${l}.pretty`);

  await ensureCheckout(SYMBOLS_URL, SYMBOLS_SRC, symbolDirs);
  await ensureCheckout(FOOTPRINTS_URL, FOOTPRINTS_SRC, footprintDirs);

  // Extract into a folder of its own (in .cache/, which git ignores) and put it
  // in place only once complete, so a refresh that fails leaves the libraries
  // there were.
  const fresh = path.join(CACHE_DIR, `libs-new-${process.pid}`);
  const old = path.join(CACHE_DIR, `libs-old-${process.pid}`);
  console.log(`[example-libs] extracting -> ${OUT_DIR}`);
  let counts: Awaited<ReturnType<typeof extractAll>>;
  try {
    counts = await extractAll({ symbolsSrc: SYMBOLS_SRC, footprintsSrc: FOOTPRINTS_SRC, out: fresh });
  } catch (err) {
    await rm(fresh, { recursive: true, force: true });
    throw err;
  }
  const hadOld = await exists(OUT_DIR);
  if (hadOld) await rename(OUT_DIR, old);
  await rename(fresh, OUT_DIR);
  if (hadOld) await rm(old, { recursive: true, force: true });
  const { libs, symbols, footprints } = counts;
  console.log(
    `[example-libs] ready: ${libs} lib(s), ${symbols} symbols + ${footprints} footprints`,
  );
}

main().catch((err) => {
  // Don't hard-fail the dev server over a libs hiccup (e.g. offline first run):
  // the backend still serves projects, just with no origin libraries.
  console.error(`[example-libs] WARN: ${err instanceof Error ? err.message : err}`);
  console.error("[example-libs] backend will start with the origin libraries already there, if any.");
});
