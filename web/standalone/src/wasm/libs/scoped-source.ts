import type { LibInfo, LibItemInfo, LibsSource } from "./source";

/**
 * Wrap a `LibsSource` so the editor sees exactly ONE library — the lib-table
 * gets a single row, instead of "browse all backend libs". Used to open a
 * specific backend library scoped to itself (HomePage → a lib chip).
 *
 * Read-only scope: `listItems`/`getItemBody` forward to the base for the target
 * lib; no `createLib`/`saveItemBody` is exposed (the editor opens this origin to
 * browse, not to write — matching today's read-only-origin behavior).
 */
export function scopedLibsSource(
  base: LibsSource,
  libId: string,
  opts?: {
    /**
     * When no library has the id `libId`, take it as a library NAME. For a
     * source whose ids once were the names: the demo's CDN snapshots before
     * their ids carried the kind (`/libs/Device` is `symbol-Device` now), so an
     * address saved back then still opens its library. A name that is both a
     * symbol and a footprint library (`Jumper`) scopes to both; each editor
     * lists only its own kind.
     */
    byName?: boolean;
  },
): LibsSource {
  let idsP: Promise<ReadonlySet<string>> | null = null;
  /** The ids this scope shows: none when the list was read and has no such
   *  library. Not kept when the list can't be had. */
  const scopedIds = (): Promise<ReadonlySet<string>> => {
    if (!opts?.byName) return Promise.resolve(new Set([libId]));
    return (idsP ??= (async () => {
      const all = await base.listLibs();
      if (all.some((l) => l.id === libId)) return new Set([libId]);
      return new Set(all.filter((l) => l.name === libId).map((l) => l.id));
    })().catch(() => {
      idsP = null;
      return new Set([libId]);
    }));
  };
  const scopedLibs = async (kind?: string): Promise<LibInfo[]> => {
    const [all, ids] = await Promise.all([base.listLibs(kind), scopedIds()]);
    return all.filter((l) => ids.has(l.id));
  };
  return {
    listLibs: scopedLibs,
    listItems(id: string): Promise<LibItemInfo[]> {
      return base.listItems(id);
    },
    getItemBody(id: string, kind: string, name: string): Promise<string | null> {
      return base.getItemBody(id, kind, name);
    },
    // Forward the bulk "fat list" only when the base supports it, so a scoped
    // single-lib view keeps the one-crossing hydrate (else the provider's slow
    // fallback applies).
    ...(base.getAllItems
      ? { getAllItems: (id: string) => base.getAllItems!(id) }
      : {}),
    // Pre-sync ONLY the scoped lib — NOT the base's whole catalog (that's what a
    // bare `base.presync()` would do). Opening the lib via listItems warms its
    // bundle into IDB. Gated on the base being cache-capable (it exposes presync);
    // per-item remote has no client cache to warm.
    ...(base.presync
      ? {
          presync: async (
            o?: Parameters<NonNullable<LibsSource["presync"]>>[0],
          ): Promise<void> => {
            // By id: just that lib, as ever. By name: the libs of the asked
            // kind that the scope shows (a name can be one of each kind).
            let ids: string[] = [libId];
            if (opts?.byName) {
              try {
                ids = (await scopedLibs(o?.kind)).map((l) => l.id);
              } catch {
                ids = [];
              }
            }
            o?.onProgress?.({ done: 0, total: ids.length, current: ids[0] ?? libId });
            for (const [i, id] of ids.entries()) {
              if (o?.signal?.aborted) return;
              try {
                await base.listItems(id);
              } catch {
                // best-effort: the lib still loads lazily on demand
              }
              if (o?.signal?.aborted) return;
              o?.onProgress?.({ done: i + 1, total: ids.length, current: id });
            }
          },
        }
      : {}),
  };
}
