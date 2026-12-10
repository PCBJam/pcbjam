import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { memStore, type LayerStore } from "@pcbjam/sync-client";
import {
  CDN_LIBS_SCHEMA,
  CDN_PACK_SCHEMA,
  cdnPackFile,
  encodeCdnPack,
  snapshotLib,
  type CdnLibKind,
  type CdnPacksFile,
  type SnapshotLib,
} from "../../../../../scripts/deploy/lib/libs-snapshot";
import { cdnLibsSource } from "./cdn-source";

/**
 * What publish-libs writes, read back through the demo's real libs source: the
 * snapshot layout (scripts/deploy/lib/libs-snapshot.ts) and its reader
 * (cdn-source.ts, cdn-lib-pack.ts) are pinned against each other here.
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

/** The objects publish-libs puts for EXTRACTED, served like the CDN serves them
 *  (a pack arrives decoded: the browser undoes Content-Encoding: br). */
function publishedCdn(opts: { packs?: boolean; packStatus?: number } = {}) {
  const libs = EXTRACTED.map((e) => snapshotLib(e, sha256hex));
  const objects = new Map<string, unknown>();
  const packs: CdnPacksFile["packs"] = {};
  for (const kind of ["symbol", "footprint"] as const) {
    const ofKind = libs.filter((l) => l.kind === kind);
    const raw = encodeCdnPack(ofKind, TAG);
    objects.set(`/${cdnPackFile(kind)}`, raw);
    // Stored brotli: a fraction of the bundles. Here, less than two bundles and
    // more than one, so the pack only pays off for two or more cold libs.
    const one = ofKind[0]!.bundle.byteLength;
    packs[kind] = {
      file: cdnPackFile(kind),
      bytes: Math.round(one * 1.5),
      rawBytes: raw.byteLength,
      libs: ofKind.length,
    };
  }
  if (opts.packs !== false) {
    objects.set("/pack.json", { schema: CDN_PACK_SCHEMA, tag: TAG, packs } satisfies CdnPacksFile);
  }
  for (const l of libs) {
    objects.set(`/${l.id}/manifest`, l.manifest);
    objects.set(`/${l.id}/bundle`, l.bundle);
  }
  objects.set("/manifest.json", {
    schema: CDN_LIBS_SCHEMA,
    tag: TAG,
    libs: libs.map((l) => ({ id: l.id, name: l.name, kind: l.kind, itemCount: l.itemCount })),
  });
  objects.set("/sizes.json", {
    schema: 1,
    tag: TAG,
    libs: Object.fromEntries(libs.map((l) => [l.id, l.bundle.byteLength])),
  });

  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const key = String(input).replace(BASE, "");
    calls.push(key);
    const obj = objects.get(key);
    if (obj === undefined) return { ok: false, status: 404 };
    if (key.startsWith("/pack-") && opts.packStatus) return { ok: false, status: opts.packStatus };
    return obj instanceof Uint8Array
      ? { ok: true, status: 200, arrayBuffer: async () => obj.slice().buffer }
      : { ok: true, status: 200, json: async () => obj };
  }) as unknown as typeof fetch;

  // The "browser's IndexedDB", shared by every source of one test.
  const stores = new Map<string, LayerStore>();
  const source = (o: { pack?: boolean } = {}) =>
    cdnLibsSource(MANIFEST_URL, {
      fetchImpl,
      pack: o.pack,
      storeFactory: (ns) => {
        let s = stores.get(ns);
        if (!s) stores.set(ns, (s = memStore()));
        return s;
      },
    });
  const byName = (kind: CdnLibKind, name: string): SnapshotLib =>
    libs.find((l) => l.kind === kind && l.name === name)!;
  return { source, calls, packs, libs, byName };
}

const bundleCalls = (calls: string[]) => calls.filter((c) => c.endsWith("/bundle"));
const packCalls = (calls: string[]) => calls.filter((c) => c.startsWith("/pack-"));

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

  it("a first visit downloads one pack per kind and no per-library bundle", async () => {
    const { source, calls, libs } = publishedCdn();
    const src = source();
    await src.presync!({});
    expect(packCalls(calls).sort()).toEqual(["/pack-footprint.bin", "/pack-symbol.bin"].sort());
    expect(bundleCalls(calls)).toEqual([]);
    // Every library is warm, with the bodies the per-library bundle holds.
    expect(await src.syncState!()).toEqual({
      total: libs.length,
      warm: libs.length,
      coldBytes: 0,
      sizesKnown: true,
    });
    expect(await src.getItemBody("symbol-Device", "symbol", "R")).toBe("(symbol R)");
  });

  it("quotes the pack's size as the download, not the bundles it replaces", async () => {
    const { source, packs } = publishedCdn();
    const src = source();
    expect(await src.syncState!("symbol")).toEqual({
      total: 3,
      warm: 0,
      coldBytes: packs.symbol!.bytes,
      sizesKnown: true,
    });
    expect((await src.syncState!("footprint"))!.coldBytes).toBe(packs.footprint!.bytes);
    expect((await src.syncState!())!.coldBytes, "both kinds: both packs").toBe(
      packs.symbol!.bytes + packs.footprint!.bytes,
    );
  });

  it("downloads a single missing library on its own when that is smaller than the pack", async () => {
    const { source, calls, byName } = publishedCdn();
    // Two of the three symbol libraries are already in the browser.
    const warm = source({ pack: false });
    await warm.listItems("symbol-Device");
    await warm.listItems("symbol-Jumper");
    calls.length = 0;

    const src = source();
    expect(await src.syncState!("symbol"), "priced as that one bundle").toEqual({
      total: 3,
      warm: 2,
      coldBytes: byName("symbol", "Switch").bundle.byteLength,
      sizesKnown: true,
    });
    expect(await src.listItems("symbol-Switch")).toEqual([{ kind: "symbol", name: "SW_Push" }]);
    expect(packCalls(calls)).toEqual([]);
    expect(bundleCalls(calls)).toEqual(["/symbol-Switch/bundle"]);
    expect((await src.syncState!("symbol"))!.warm).toBe(3);
  });

  it("falls back to per-library bundles when a pack does not load", async () => {
    const { source, calls } = publishedCdn({ packStatus: 500 });
    const src = source();
    await src.presync!({ kind: "symbol" });
    expect(packCalls(calls), "tried once").toEqual(["/pack-symbol.bin"]);
    expect(bundleCalls(calls).sort()).toEqual(
      ["/symbol-Device/bundle", "/symbol-Jumper/bundle", "/symbol-Switch/bundle"].sort(),
    );
    expect((await src.syncState!("symbol"))!.warm).toBe(3);
  });

  it("reads a snapshot without packs, and one with the packs switched off, per library", async () => {
    const none = publishedCdn({ packs: false });
    await none.source().presync!({ kind: "symbol" });
    expect(packCalls(none.calls)).toEqual([]);
    expect(bundleCalls(none.calls).length).toBe(3);

    const off = publishedCdn();
    await off.source({ pack: false }).presync!({ kind: "symbol" });
    expect(off.calls.includes("/pack.json"), "?libpack=0 does not even ask").toBe(false);
    expect(packCalls(off.calls)).toEqual([]);
    expect(bundleCalls(off.calls).length).toBe(3);
  });
});
