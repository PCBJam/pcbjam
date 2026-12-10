import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { memStore, type LayerStore } from "@pcbjam/sync-client";
import {
  CDN_LIBS_SCHEMA,
  fpIndexEntry,
  snapshotLib,
  type CdnLibKind,
  type SnapshotLib,
} from "../../../../../scripts/deploy/lib/libs-snapshot";
import { cdnLibsSource } from "./cdn-source";
import { scopedLibsSource } from "./scoped-source";

/**
 * What publish-libs writes, read back through the demo's real libs source: the
 * snapshot layout (scripts/deploy/lib/libs-snapshot.ts) and its reader
 * (cdn-source.ts) are pinned against each other here.
 */

const TAG = "10.0.0";
const BASE = `https://cdn.test/libs/kicad/${TAG}`;
const MANIFEST_URL = `${BASE}/manifest.json`;

const sha256hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// "Jumper" is both a symbol and a footprint library in KiCad, like 21 more names.
const EXTRACTED: Array<{
  lib: string;
  kind: CdnLibKind;
  items: Array<{ kind: string; name: string; body: string }>;
}> = [
  { lib: "Device", kind: "symbol", items: [{ kind: "symbol", name: "R", body: "(symbol R)" }] },
  {
    lib: "Jumper",
    kind: "symbol",
    items: [{ kind: "symbol", name: "Jumper_2_Open", body: "(symbol Jumper_2_Open)" }],
  },
  { lib: "Switch", kind: "symbol", items: [{ kind: "symbol", name: "SW_Push", body: "(symbol SW_Push)" }] },
  {
    lib: "Jumper",
    kind: "footprint",
    items: [{ kind: "footprint", name: "SolderJumper-2", body: "(footprint SolderJumper-2)" }],
  },
  {
    lib: "Resistor_SMD",
    kind: "footprint",
    items: [{ kind: "footprint", name: "R_0402", body: "(footprint R_0402)" }],
  },
];

/** A bundle's stored size: publish-libs stores it brotli-compressed, a small
 *  fraction of the bytes the client reads. */
const storedBytes = (l: SnapshotLib) => Math.ceil(l.bundle.byteLength / 40);

/** The objects publish-libs puts for EXTRACTED, served like the CDN serves them
 *  (a bundle arrives decoded: the browser undoes Content-Encoding: br). */
function publishedCdn(opts: { unpriced?: string[] } = {}) {
  const libs = EXTRACTED.map((e) => snapshotLib(e, sha256hex));
  const objects = new Map<string, unknown>();
  for (const l of libs) {
    objects.set(`/${l.id}/manifest`, l.manifest);
    objects.set(`/${l.id}/bundle`, l.bundle);
  }
  objects.set("/fp-index.json", {
    schema: 1,
    tag: TAG,
    libs: Object.fromEntries(
      EXTRACTED.filter((e) => e.kind === "footprint").map((e) => fpIndexEntry(e, () => 2)),
    ),
  });
  objects.set("/sizes.json", {
    schema: 1,
    tag: TAG,
    libs: Object.fromEntries(
      libs.filter((l) => !opts.unpriced?.includes(l.id)).map((l) => [l.id, storedBytes(l)]),
    ),
  });
  objects.set("/manifest.json", {
    schema: CDN_LIBS_SCHEMA,
    tag: TAG,
    libs: libs.map((l) => ({ id: l.id, name: l.name, kind: l.kind, itemCount: l.itemCount })),
  });

  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const key = String(input).replace(BASE, "");
    calls.push(key);
    const obj = objects.get(key);
    if (obj === undefined) return { ok: false, status: 404 };
    return obj instanceof Uint8Array
      ? { ok: true, status: 200, arrayBuffer: async () => obj.slice().buffer }
      : { ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) };
  }) as unknown as typeof fetch;

  // The "browser's IndexedDB", shared by every source of one test.
  const stores = new Map<string, LayerStore>();
  const source = () =>
    cdnLibsSource(MANIFEST_URL, {
      fetchImpl,
      storeFactory: (ns) => {
        let s = stores.get(ns);
        if (!s) stores.set(ns, (s = memStore()));
        return s;
      },
    });
  const byName = (kind: CdnLibKind, name: string): SnapshotLib =>
    libs.find((l) => l.kind === kind && l.name === name)!;
  const stored = (kind?: CdnLibKind) =>
    libs.filter((l) => !kind || l.kind === kind).reduce((n, l) => n + storedBytes(l), 0);
  return { source, calls, libs, byName, stored };
}

const bundleCalls = (calls: string[]) => calls.filter((c) => c.endsWith("/bundle"));

describe("a published libs snapshot, read by the demo's source", () => {
  it("keeps both libraries of a name that is a symbol and a footprint library", async () => {
    const { source, byName } = publishedCdn();
    const src = source();
    const sym = (await src.listLibs("symbol")).find((l) => l.name === "Jumper")!;
    const fp = (await src.listLibs("footprint")).find((l) => l.name === "Jumper")!;
    expect(sym.id).toBe(byName("symbol", "Jumper").id);
    expect(fp.id).toBe(byName("footprint", "Jumper").id);
    expect(sym.id, "one name, two ids").not.toBe(fp.id);

    expect(await src.listItems(sym.id)).toEqual([{ kind: "symbol", name: "Jumper_2_Open" }]);
    expect(await src.listItems(fp.id)).toEqual([{ kind: "footprint", name: "SolderJumper-2" }]);
    expect(await src.getItemBody(sym.id, "symbol", "Jumper_2_Open")).toBe("(symbol Jumper_2_Open)");
    expect(await src.getItemBody(fp.id, "footprint", "SolderJumper-2")).toBe(
      "(footprint SolderJumper-2)",
    );
  });

  it("keys the footprint index by the ids the lib table uses", async () => {
    // The editor finds a library's rows by the tail of its lib-table URI
    // (/mnt/pcbjam/<id>) and skips a footprint library the index does not have.
    const { source } = publishedCdn();
    const src = source();
    const index = JSON.parse((await src.getFpIndex!())!) as {
      libs: Record<string, Array<[string, number]>>;
    };
    const ids = (await src.listLibs("footprint")).map((l) => l.id);
    expect(Object.keys(index.libs).sort()).toEqual([...ids].sort());
    expect(index.libs["footprint-Jumper"]).toEqual([["SolderJumper-2", 2]]);
  });

  it("a first visit downloads every library once, and none after that", async () => {
    const { source, calls, libs } = publishedCdn();
    await source().presync!({});
    expect(bundleCalls(calls).sort()).toEqual(libs.map((l) => `/${l.id}/bundle`).sort());

    calls.length = 0;
    const again = source();
    await again.presync!({});
    expect(bundleCalls(calls)).toEqual([]);
    expect(await again.getItemBody("symbol-Device", "symbol", "R")).toBe("(symbol R)");
  });

  it("quotes what is still to download: the stored size of each library not here yet", async () => {
    const { source, byName, stored } = publishedCdn();
    const src = source();
    expect(await src.syncState!("symbol")).toEqual({
      total: 3,
      warm: 0,
      coldBytes: stored("symbol"),
      sizesKnown: true,
    });
    expect((await src.syncState!())!.coldBytes, "both kinds").toBe(stored());
    expect(stored(), "the compressed size, not the bundles' own").toBeLessThan(
      byName("symbol", "Device").bundle.byteLength,
    );

    await src.listItems("symbol-Device");
    expect(await src.syncState!("symbol")).toEqual({
      total: 3,
      warm: 1,
      coldBytes: stored("symbol") - Math.ceil(byName("symbol", "Device").bundle.byteLength / 40),
      sizesKnown: true,
    });
  });

  it("says the sum is a floor when a library that is not here yet has no size", async () => {
    const { source, byName, stored } = publishedCdn({ unpriced: ["symbol-Switch"] });
    const src = source();
    const priced = stored("symbol") - Math.ceil(byName("symbol", "Switch").bundle.byteLength / 40);
    expect(await src.syncState!("symbol")).toEqual({
      total: 3,
      warm: 0,
      coldBytes: priced,
      sizesKnown: false,
    });
    // Once that library is here, every one still missing has a size again.
    await src.listItems("symbol-Switch");
    expect((await src.syncState!("symbol"))!.sizesKnown).toBe(true);
  });

  it("opens a library from an address that names it, from before ids carried the kind", async () => {
    const { source, calls } = publishedCdn();
    const ids = async (scope: ReturnType<typeof scopedLibsSource>, kind?: string) =>
      (await scope.listLibs(kind)).map((l) => l.id);

    const device = scopedLibsSource(source(), "Device", { byName: true });
    expect(await ids(device, "symbol")).toEqual(["symbol-Device"]);
    expect(await ids(device, "footprint")).toEqual([]);
    await device.presync!({ kind: "symbol" });
    expect(bundleCalls(calls)).toEqual(["/symbol-Device/bundle"]);
    expect(await device.listItems("symbol-Device")).toEqual([{ kind: "symbol", name: "R" }]);

    // One name, two libraries: each editor lists, and downloads, the one of its kind.
    calls.length = 0;
    const jumper = scopedLibsSource(source(), "Jumper", { byName: true });
    expect(await ids(jumper, "symbol")).toEqual(["symbol-Jumper"]);
    expect(await ids(jumper, "footprint")).toEqual(["footprint-Jumper"]);
    await jumper.presync!({ kind: "footprint" });
    expect(bundleCalls(calls)).toEqual(["/footprint-Jumper/bundle"]);

    // An id is an id first.
    expect(await ids(scopedLibsSource(source(), "footprint-Jumper", { byName: true }))).toEqual([
      "footprint-Jumper",
    ]);

    // A name no library has: nothing listed, nothing fetched for it.
    calls.length = 0;
    const gone = scopedLibsSource(source(), "NoSuchLibrary", { byName: true });
    expect(await ids(gone)).toEqual([]);
    await gone.presync!({ kind: "symbol" });
    expect(calls.filter((c) => c.includes("NoSuchLibrary"))).toEqual([]);

    // Other sources keep the exact match.
    expect(await ids(scopedLibsSource(source(), "Device"))).toEqual([]);
  });
});
