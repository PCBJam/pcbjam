import { decodeLibPack, libPackKey } from "@pcbjam/shared";

/**
 * The library packs of a CDN snapshot (the demo's libs, cdn-source.ts): a
 * `fetch` for the per-library sync stacks that answers `<base>/<libId>/bundle`
 * from one pack download for the whole kind.
 *
 * The per-library bundles are stored uncompressed (~500 MB for the full KiCad
 * set); a pack holds the same bundles, byte for byte, behind brotli (a few MB).
 * It is the platform's official-library pack format (lib-pack-fetch.ts), with
 * the snapshot's tag as the version id.
 *
 * Decoded, a pack is hundreds of MB, so it is not kept: it is dropped once
 * every library that was missing has been served, or after `idleMs` without a
 * request. A later cold library asks `plan` again.
 *
 * `plan` answering null, a library the pack does not hold, and any failure fall
 * through to the per-library request. A pack that failed to load is not tried
 * again in this session.
 */

/** One kind's pack, as `pack.json` lists it (scripts/deploy/lib/libs-snapshot.ts). */
export interface CdnPackInfo {
  file: string;
  /** Stored size: what the browser downloads. */
  bytes: number;
  /** Decoded size: the bundles of every library in it. */
  rawBytes: number;
  libs: number;
}

/** `pack.json`, next to the top manifest. */
export interface CdnPacksFile {
  schema: number;
  tag: string;
  packs: Partial<Record<string, CdnPackInfo>>;
}

export const CDN_PACK_SCHEMA = 1;

export interface CdnPackPlan {
  url: string;
  /** The version id the pack's index carries: the snapshot's tag. */
  versionId: string;
  /** Libraries not in the browser yet. The pack is dropped once each was served. */
  pending: readonly string[];
}

export interface CdnLibPackOptions {
  /** `<cdn>/libs/kicad/<tag>`: the bundles are `<baseDir>/<libId>/bundle`. */
  baseDir: string;
  /** The pack a library belongs to (its kind); null when none holds it. */
  groupOf(libId: string): Promise<string | null>;
  /** Whether one group's pack beats per-library requests right now. */
  plan(group: string): Promise<CdnPackPlan | null>;
  idleMs?: number;
  log?: (msg: string) => void;
}

interface OpenPack {
  bundles: Map<string, Uint8Array>;
  versionId: string;
  pending: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_IDLE_MS = 30_000;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function withCdnLibPack(baseFetch: typeof fetch, opts: CdnLibPackOptions): typeof fetch {
  const { groupOf, plan, idleMs = DEFAULT_IDLE_MS, log = () => {} } = opts;
  const bundleUrl = new RegExp(`^${escapeRegExp(opts.baseDir)}/([^/?]+)/bundle(?:\\?|$)`);
  const open = new Map<string, OpenPack>();
  const loading = new Map<string, Promise<OpenPack | null>>();
  const broken = new Set<string>();

  const drop = (group: string, pack: OpenPack, why: string): void => {
    if (pack.timer) clearTimeout(pack.timer);
    pack.timer = null;
    if (open.get(group) !== pack) return;
    open.delete(group);
    log(`[libpack] ${group} pack released (${why})`);
  };

  const touch = (group: string, pack: OpenPack): void => {
    if (pack.timer) clearTimeout(pack.timer);
    pack.timer = idleMs > 0 ? setTimeout(() => drop(group, pack, "idle"), idleMs) : null;
    // Node only (unit tests): a pending timer must not hold the process open.
    (pack.timer as { unref?: () => void } | null)?.unref?.();
  };

  const load = async (group: string): Promise<OpenPack | null> => {
    let p: CdnPackPlan | null;
    try {
      p = await plan(group);
    } catch {
      return null; // could not tell (a manifest blip): the next request asks again
    }
    if (!p) return null;
    try {
      const t0 = performance.now();
      // Served with Content-Encoding: br, so this is the decoded pack.
      const r = await baseFetch(p.url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const bundles = decodeLibPack(new Uint8Array(await r.arrayBuffer()));
      const pack: OpenPack = {
        bundles,
        versionId: p.versionId,
        pending: new Set(p.pending),
        timer: null,
      };
      open.set(group, pack);
      touch(group, pack);
      log(
        `[libpack] ${group}: ${bundles.size} libraries from one pack ` +
          `in ${Math.round(performance.now() - t0)} ms`,
      );
      return pack;
    } catch (err) {
      broken.add(group);
      log(`[libpack] ${group} pack unavailable (${(err as Error).message}); per-library bundles`);
      return null;
    }
  };

  const packFor = (group: string): Promise<OpenPack | null> => {
    const have = open.get(group);
    if (have) return Promise.resolve(have);
    let p = loading.get(group);
    if (!p) {
      // One download for every request that arrives while it runs.
      p = load(group).finally(() => loading.delete(group));
      loading.set(group, p);
    }
    return p;
  };

  const libIdOf = (url: string): string | null => {
    const m = bundleUrl.exec(url);
    if (!m) return null;
    try {
      return decodeURIComponent(m[1]!);
    } catch {
      return null;
    }
  };

  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const libId = (init?.method ?? "GET").toUpperCase() === "GET" ? libIdOf(url) : null;
    if (libId) {
      const group = await groupOf(libId).catch(() => null);
      const pack = group && !broken.has(group) ? await packFor(group) : null;
      const bundle = pack?.bundles.get(libPackKey(libId, pack.versionId));
      if (group && pack && bundle) {
        pack.pending.delete(libId);
        if (pack.pending.size === 0) drop(group, pack, "every library served");
        else touch(group, pack);
        // A view into the pack's ArrayBuffer (never shared memory).
        return new Response(bundle as Uint8Array<ArrayBuffer>, {
          headers: { "Content-Type": "application/octet-stream" },
        });
      }
    }
    return baseFetch(input, init);
  };
}
