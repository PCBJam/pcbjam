import {
  USER_HEADER,
  type ModelLibDescriptor,
  type ProjectWithFiles,
  type SyncManifest,
  type SyncStackDescriptor,
  type ProjectAccess,
} from "@pcbjam/shared";
import { API_BASE_URL, userSlug } from "./config";
import { fileCacheProjectKey, setCopyContext, withCopyParam } from "./copy-context";
import { fileCacheValidator, pruneProjectFileCache } from "./project-file-cache";

/**
 * The ONE editor boot round-trip (load-path-rework 0001 §6):
 * `GET /api/scopes/:scope/projects/:project/boot` composes everything the
 * editor otherwise collects across four serial API calls — identity, the
 * project + files + access, the visible-lib DTOs, the batch-resolved sync
 * stacks, and the project sync-namespace manifest with its digest. Every
 * piece is OPTIONAL downstream: an absent payload (older backend, demo
 * gallery, local store) leaves each consumer on its individual endpoint,
 * so this can only ever remove requests, never break a boot.
 */

/** Wire lib DTO — the `GET /libs` shape, structurally (no contract import). */
export interface BootLibDto {
  id: string;
  name: string;
  description?: string | null;
  type: string;
  /** Origin identity kind ('symbol' | 'footprint' | 'model3d'); absent on
   *  non-origin libs and on older backends. */
  kind?: string | null;
  itemCount?: number;
  sync?: { namespace: string; bytes: number | null } | null;
}

/**
 * The server's viewer rule (closed `routes/boot.ts` `isModel3dOnlyLib`),
 * applied CLIENT-side: a session that locked itself (mobile 0002 view /
 * comment mode on a writer) received the writer's full catalog, but renders
 * from the file's embedded symbols/footprints and can never place a part —
 * the symbol/footprint catalog is the bulk of a cold boot's download and
 * dead weight for it. Keep only the 3D-model origins (sparse: manifest now,
 * bodies on demand) so the 3D viewer still resolves `(model …)` refs.
 * Idempotent on a payload the server already narrowed. `modelLibs` passes
 * through: a locked writer has none, and its team-lib models then resolve
 * nowhere (the catalog is gone) — the same as before libs 0027.
 */
export function narrowBootForViewer(boot: BootPayload): BootPayload {
  const libs = boot.libs.filter((l) => l.type === "origin" && l.kind === "model3d");
  const keep = new Set(libs.map((l) => l.id));
  const stacks: BootPayload["stacks"] = {};
  for (const [id, stack] of Object.entries(boot.stacks)) {
    if (keep.has(id)) stacks[id] = stack;
  }
  return { ...boot, libs, stacks };
}

export interface BootPayload extends ProjectWithFiles {
  me: unknown;
  access?: ProjectAccess;
  libs: BootLibDto[];
  stacks: Record<string, SyncStackDescriptor | null>;
  /** View-only sessions (libs 0027): the team libraries the boards reference,
   *  each as a sparse layer serving only the referenced models. Absent for
   *  writers and on older backends. */
  modelLibs?: ModelLibDescriptor[];
  /** The project scope's overlay list (libs 0030): which team overlays have
   *  content, so the empty ones are answered locally. Absent for viewers,
   *  when boot's time cap fired, and on older backends. */
  mirrors?: import("@/wasm/libs/mirror-list-fetch").PreloadedMirrorList;
  /** Fork on edit: this visitor may take a copy of the project from inside
   *  the editor (lib/fork-offer.ts). Absent for everyone else and on backends
   *  that do not know it. Read it with `readForkOffer`. */
  forkOffer?: import("./fork-offer").ForkOfferPayload;
  projectSync: { manifest: SyncManifest; digest: string };
}

/** Null on ANY failure (404 = older backend / non-boot source) — callers fall
 *  back to the individual endpoints. */
export async function fetchBootPayload(
  scope: string,
  slug: string,
): Promise<BootPayload | null> {
  try {
    const res = await fetch(
      withCopyParam(
        `${API_BASE_URL}/api/scopes/${encodeURIComponent(scope)}/projects/${encodeURIComponent(slug)}/boot`,
      ),
      { credentials: "include", headers: { [USER_HEADER]: userSlug() } },
    );
    if (!res.ok) return null;
    const body = (await res.json()) as BootPayload;
    if (!body?.project || !Array.isArray(body.files)) return null;
    // Bind the session to the copy the backend resolved (git-integration
    // 0004) BEFORE the cache prune below keys itself by copy.
    setCopyContext(body);
    // Fresh listing = fresh cache truth (same prune the remote source's
    // getProject performs) — the boot payload replaces that call.
    const valid = new Map<string, string>();
    for (const f of body.files) {
      const v = fileCacheValidator(f);
      if (v) valid.set(f.path, v);
    }
    void pruneProjectFileCache(fileCacheProjectKey(body.project.id), valid);
    return body;
  } catch {
    return null;
  }
}
