import { peekNamespaces, SyncStack, type SyncStackOptions } from "@pcbjam/sync-client";
import { mapLimit } from "@pcbjam/shared";
import type { LibInfo, LibItemInfo, LibsSource, LibsSyncState } from "./source";
import { createLibIndexStore, peekLookups, type LibIndexStore } from "./lib-index-store";
import {
  CDN_PACK_SCHEMA,
  withCdnLibPack,
  type CdnPackInfo,
  type CdnPackPlan,
  type CdnPacksFile,
} from "./cdn-lib-pack";

/**
 * A read-only, no-backend `LibsSource` that serves the FULL default KiCad symbol
 * + footprint set from immutable CDN snapshots (the demo's libs). Each lib is a
 * version-pinned r2-idb-sync **static origin** (docs/features/r2-idb-sync): the
 * editor opens it as a one-layer `SyncStack` that fetches one `bundle` cold and
 * serves list/get from a per-lib IndexedDB cache after that (0 fetches warm,
 * works offline). No resolve endpoint — the layer descriptor is built locally
 * from the lib id + tag, so there's no backend in the loop.
 *
 * Layout under the manifest's directory (`<cdn>/libs/kicad/<tag>/`):
 *   manifest.json            top index: every lib (id, name, kind, itemCount)
 *   fp-index.json            footprint index: per-lib [name, uniquePadCount]
 *   sizes.json               per-lib bundle byte counts (consent dialog; may
 *                            be absent on tags published before it existed)
 *   pack.json                the packs: per kind { file, bytes, rawBytes, libs }
 *   pack-<kind>.bin          every bundle of one kind in one brotli file
 *                            (cdn-lib-pack.ts; absent on tags published
 *                            before packs existed: per-lib bundles then)
 *   <libId>/manifest         per-lib SyncManifest (GET .../manifest)
 *   <libId>/bundle           per-lib bundle: manifest + all bodies (cold init)
 * Item paths inside a lib follow the `"<kind>/<name>"` scheme.
 *
 * A lib's `id` is opaque here (storage key, cache namespace, lib-table URI);
 * its `name` is the nickname. publish-libs makes the id unique across kinds
 * (`<kind>-<name>`): KiCad has 22 names that are both a symbol and a footprint
 * library, and tags published with the bare name as id hold only one of each.
 */

interface CdnLibEntry {
  id: string;
  name: string;
  kind: "symbol" | "footprint";
  itemCount?: number;
  description?: string | null;
}
interface CdnLibsManifest {
  schema: number;
  tag: string;
  libs: CdnLibEntry[];
}
interface CdnLibsSizes {
  schema: number;
  tag: string;
  libs: Record<string, number>;
}

export function cdnLibsSource(
  manifestUrl: string,
  // Test seam: inject fetch + an in-memory store (SyncStack defaults to real
  // fetch + IndexedDB). Production passes nothing.
  opts?: Pick<SyncStackOptions, "fetchImpl" | "storeFactory"> & {
    libIndex?: LibIndexStore;
    /** False: never use the packs (per-lib bundles, as before them). */
    pack?: boolean;
    /** How long an unused decoded pack is kept (cdn-lib-pack.ts). */
    packIdleMs?: number;
    log?: (msg: string) => void;
  },
): LibsSource {
  const baseDir = manifestUrl.replace(/\/[^/]*$/, ""); // <cdn>/libs/kicad/<tag>
  const fetchImpl = opts?.fetchImpl ?? fetch;
  // No published index on the CDN yet (libs 0028 section 6.4): every library is
  // indexed in the browser from its bodies, once, then served from IndexedDB.
  const libIndex = opts?.libIndex ?? createLibIndexStore({ fetchImpl });
  const settled = new Map<string, SyncStack>();
  const peeks = peekLookups();

  let manifestP: Promise<CdnLibsManifest> | null = null;
  let fpIndexP: Promise<string | null> | null = null;
  // The published index with its version added (the C++ side asks with it).
  let fpIndexV: { v: string; text: string } | null = null;
  /**
   * The publish-time footprint index, next to the top manifest (immutable,
   * ~100 KB compressed), as raw text. A missing index (a tag that predates it,
   * or a fetch error) resolves null and the editor skips those libraries; null
   * is NOT cached, so a transient failure retries on the next chooser use.
   */
  const publishedFpIndex = (): Promise<string | null> =>
    (fpIndexP ??= (async () => {
      const r = await fetchImpl(`${baseDir}/fp-index.json`);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`cdn fp-index ${r.status}`);
      return await r.text();
    })().catch(() => {
      fpIndexP = null;
      return null;
    }));
  const fetchManifest = async (): Promise<CdnLibsManifest> => {
    // Retry with backoff. Firefox can fail a cross-origin fetch issued in the
    // first moments after navigation under COEP (the lazy path runs seconds
    // later and succeeds); a short retry rides past that window. The pre-sync
    // warm-up, which fires this earliest, is what surfaced it.
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 200 * attempt));
      try {
        const r = await fetchImpl(manifestUrl, { cache: "no-store" });
        if (!r.ok)
          throw new Error(`cdn libs manifest ${r.status}: ${manifestUrl}`);
        return (await r.json()) as CdnLibsManifest;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  };
  const loadManifest = (): Promise<CdnLibsManifest> => {
    if (!manifestP) {
      // NEVER cache a rejection: a transient failure must not poison every later
      // listLibs/getItemBody — the next call retries from scratch.
      manifestP = fetchManifest().catch((e) => {
        manifestP = null;
        throw e;
      });
    }
    return manifestP;
  };

  // Per-lib bundle byte counts (sizes.json). Null when the tag predates the
  // file — syncState then reports sizesKnown: false. A resolved null is cached:
  // the consent gate reads this once, and a 404 is a stable answer.
  let sizesP: Promise<CdnLibsSizes | null> | null = null;
  const loadSizes = (): Promise<CdnLibsSizes | null> => {
    return (sizesP ??= (async () => {
      try {
        const r = await fetchImpl(`${baseDir}/sizes.json`, { cache: "no-store" });
        if (!r.ok) return null;
        return (await r.json()) as CdnLibsSizes;
      } catch {
        return null;
      }
    })());
  };

  // The snapshot's packs (pack.json). A 404 is a stable answer (a tag published
  // without packs) and is kept; any other failure is not, so a boot-time fetch
  // blip does not cost the session its packs.
  let packsP: Promise<CdnPacksFile | null> | null = null;
  const loadPacks = (): Promise<CdnPacksFile | null> => {
    if (opts?.pack === false) return Promise.resolve(null);
    return (packsP ??= (async () => {
      const r = await fetchImpl(`${baseDir}/pack.json`, { cache: "no-store" });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`cdn pack.json ${r.status}`);
      const file = (await r.json()) as CdnPacksFile;
      return file.schema === CDN_PACK_SCHEMA ? file : null;
    })().catch(() => {
      packsP = null;
      return null;
    }));
  };

  const namespaceOf = (tag: string, libId: string) => `kicad:${tag}:${libId}`;

  /** The libs among `libs` that are not in the browser yet. A read-only probe
   *  (never downloads) of the namespaces openStack uses, under the same default
   *  "sync:" IDB prefix as the SyncStack it fronts. */
  const coldLibs = async (m: CdnLibsManifest, libs: CdnLibEntry[]): Promise<CdnLibEntry[]> => {
    const peeked = await peekNamespaces(
      libs.map((l) => namespaceOf(m.tag, l.id)),
      opts?.storeFactory ? { storeFactory: opts.storeFactory } : undefined,
    );
    return libs.filter((l) => !peeked.get(namespaceOf(m.tag, l.id)));
  };

  /** The pack, when it is a smaller download than the per-lib bundles of these
   *  cold libs of its kind. Without sizes.json a lib counts as the pack's average. */
  const packWorthIt = (
    info: CdnPackInfo | undefined,
    cold: CdnLibEntry[],
    sizes: CdnLibsSizes | null,
  ): CdnPackInfo | null => {
    if (!info || cold.length === 0 || !/^[\w.-]+$/.test(info.file)) return null;
    const perLib = sizes
      ? cold.reduce((n, l) => n + (sizes.libs[l.id] ?? 0), 0)
      : (cold.length * info.rawBytes) / Math.max(1, info.libs);
    return perLib > info.bytes ? info : null;
  };

  const packGroupOf = async (libId: string): Promise<string | null> => {
    const packs = await loadPacks();
    if (!packs) return null;
    const lib = (await loadManifest()).libs.find((l) => l.id === libId);
    return lib && packs.packs[lib.kind] ? lib.kind : null;
  };
  const planPack = async (kind: string): Promise<CdnPackPlan | null> => {
    const m = await loadManifest();
    const [sizes, packs, cold] = await Promise.all([
      loadSizes(),
      loadPacks(),
      coldLibs(
        m,
        m.libs.filter((l) => l.kind === kind),
      ),
    ]);
    const info = packWorthIt(packs?.packs[kind], cold, sizes);
    return info
      ? { url: `${baseDir}/${info.file}`, versionId: m.tag, pending: cold.map((l) => l.id) }
      : null;
  };
  // What the per-lib stacks fetch through: a cold bundle comes out of its
  // kind's pack when that is the smaller download.
  const stackFetch =
    opts?.pack === false
      ? opts.fetchImpl
      : withCdnLibPack((input, init) => fetchImpl(input, init), {
          baseDir,
          groupOf: packGroupOf,
          plan: planPack,
          idleMs: opts?.packIdleMs,
          log: opts?.log,
        });

  // One lazily-opened SyncStack per lib (its IDB store is keyed by namespace, so
  // a lib is cached once and reused across opens).
  const stacks = new Map<string, Promise<SyncStack>>();
  const openStack = (libId: string): Promise<SyncStack> => {
    let p = stacks.get(libId);
    if (!p) {
      p = (async () => {
        const m = await loadManifest();
        const stack = new SyncStack({
          // Not `...opts` wholesale: the index store isn't a SyncStack option.
          fetchImpl: stackFetch,
          storeFactory: opts?.storeFactory,
          layers: [
            {
              namespace: namespaceOf(m.tag, libId),
              kind: "static",
              url: `${baseDir}/${encodeURIComponent(libId)}`,
              // The tag is in the URL and the namespace, and publish-libs
              // never republishes an existing tag — a stored snapshot IS
              // current, so warm opens skip the per-lib manifest GET.
              immutable: true,
            },
          ],
        });
        await stack.open();
        settled.set(libId, stack);
        return stack;
      })().catch((e) => {
        // Don't cache a failed open (e.g. an early-boot fetch blip) — the lazy
        // path must be able to retry this lib instead of inheriting the failure.
        stacks.delete(libId);
        throw e;
      });
      stacks.set(libId, p);
    }
    return p;
  };

  return {
    async listLibs(kind?: string): Promise<LibInfo[]> {
      const m = await loadManifest();
      return m.libs
        .filter((l) => !kind || l.kind === kind)
        .map((l) => ({
          id: l.id,
          name: l.name,
          description: l.description ?? null,
          type: "origin",
          itemCount: l.itemCount,
        }));
    },
    async listItems(libId: string): Promise<LibItemInfo[]> {
      const stack = await openStack(libId);
      return (await stack.list()).map((e) => splitPath(e.path));
    },
    async syncState(kind): Promise<LibsSyncState> {
      const m = await loadManifest();
      const libs = m.libs.filter((l) => !kind || l.kind === kind);
      const [sizes, packs, cold] = await Promise.all([
        loadSizes(),
        loadPacks(),
        coldLibs(m, libs),
      ]);
      // What a cold start downloads: per kind, its pack when planPack will pick
      // it, the per-lib bundles otherwise.
      let coldBytes = 0;
      let allPacked = cold.length > 0;
      for (const k of new Set(cold.map((l) => l.kind))) {
        const ofKind = cold.filter((l) => l.kind === k);
        const pack = packWorthIt(packs?.packs[k], ofKind, sizes);
        if (pack) {
          coldBytes += pack.bytes;
        } else {
          allPacked = false;
          for (const l of ofKind) coldBytes += sizes?.libs[l.id] ?? 0;
        }
      }
      return {
        total: libs.length,
        warm: libs.length - cold.length,
        coldBytes,
        sizesKnown: sizes !== null || allPacked,
      };
    },
    async presync(opts): Promise<void> {
      const { kind, concurrency = 8, onProgress, signal } = opts ?? {};
      let m: CdnLibsManifest;
      try {
        m = await loadManifest();
      } catch {
        // Best-effort warm-up: a manifest hiccup here (e.g. the early-boot
        // Firefox/COEP fetch blip) is non-fatal — skip quietly and let the lazy
        // path fetch on demand (loadManifest no longer caches the failure).
        return;
      }
      const libs = m.libs.filter((l) => !kind || l.kind === kind);
      const total = libs.length;
      let done = 0;
      onProgress?.({ done, total, current: "" });
      // Concurrency-limited: each openStack cold-fetches one bundle into IDB
      // (warm ⇒ a cheap manifest diff). Tolerate per-lib failures so one bad lib
      // doesn't abort the warm-up. Progress is reported on COMPLETION only —
      // with several libs in flight there is no single "current" one.
      await mapLimit(libs, concurrency, async (lib) => {
        if (signal?.aborted) return;
        try {
          await openStack(lib.id);
        } catch {
          // best-effort: the lib still loads lazily on demand
        }
        if (signal?.aborted) return;
        onProgress?.({ done: ++done, total, current: lib.name });
      });
    },
    async getAllItems(
      libId: string,
    ): Promise<Array<{ kind: string; name: string; body: Uint8Array }>> {
      // One bulk merged read of the whole lib (the IDB cache after cold bundle).
      // "Copy as-is": hand back the raw IDB bytes (no TextDecoder) so the provider
      // frames them and the bridge memcpy's them into wasm with no string/JSON
      // detour — the plugin slices them straight out of the wasm heap.
      const stack = await openStack(libId);
      return [...(await stack.readAll())].map(([path, bytes]) => {
        const { kind, name } = splitPath(path);
        return { kind, name, body: bytes };
      });
    },
    async getItemBody(
      libId: string,
      kind: string,
      name: string,
    ): Promise<string | null> {
      const stack = await openStack(libId);
      const bytes = await stack.read(`${kind}/${name}`);
      return bytes ? new TextDecoder().decode(bytes) : null;
    },
    async getLibIndex(libId, kind) {
      return libIndex.libIndex(await openStack(libId), kind);
    },
    peekLibIndex(libId, kind) {
      const stack = settled.get(libId);
      const known = stack ? libIndex.peek(stack, kind) : undefined;
      if (known !== undefined) return known;
      const key = `${kind}\t${libId}`;
      // The library didn't open a moment ago: no index, so the warm-up moves on.
      if (peeks.failed(key)) return null;
      peeks.start(key, () => openStack(libId).then((s) => libIndex.libIndex(s, kind)));
      return undefined;
    },
    async prepareLibIndexes(kind, signal): Promise<void> {
      try {
        const m = await loadManifest();
        await mapLimit(
          m.libs.filter((l) => l.kind === kind),
          4,
          async (l) => {
            if (signal?.aborted) return;
            await libIndex.libIndex(await openStack(l.id), kind).catch(() => null);
          },
        );
      } catch {
        // best-effort: the index is computed on first request instead
      }
    },
    async getFpIndex(arg): Promise<string | null> {
      // The published index carries no version: the tag is one (immutable).
      let knownV: string | undefined;
      try {
        knownV = arg ? (JSON.parse(arg) as { v?: string }).v : undefined;
      } catch {
        /* no version */
      }
      const text = await publishedFpIndex();
      if (!text) return null;
      if (!fpIndexV) {
        try {
          const parsed = JSON.parse(text) as { tag?: string };
          const v = `cdn:${parsed.tag ?? ""}`;
          fpIndexV = { v, text: JSON.stringify({ ...parsed, v }) };
        } catch {
          return text; // malformed: hand it over as is, the C++ side copes
        }
      }
      return knownV === fpIndexV.v ? "=" : fpIndexV.text;
    },
    // Read-only: no saveItemBody / createLib (the demo's default libs are fixed).
  };
}

/** Decode a `"<kind>/<name>"` namespace path into editor item terms. */
function splitPath(path: string): LibItemInfo {
  const i = path.indexOf("/");
  return i < 0
    ? { kind: path, name: "" }
    : { kind: path.slice(0, i), name: path.slice(i + 1) };
}
