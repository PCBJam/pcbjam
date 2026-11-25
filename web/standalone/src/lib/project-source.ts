import {
  DEMO_SCOPE,
  docToFile,
  isYdocResponse,
  type Project,
  type ProjectFile,
  type ProjectWithFiles,
  PROJECT_FILE_REVISION_HEADER,
  PROJECT_FILE_SOURCE_EDITOR_SAVE,
  PROJECT_FILE_SOURCE_HEADER,
  YDOC_CONTENT_TYPE,
  YDOC_PRELOAD_HEADER,
  sidecarKind,
  sidecarUpdateToFile,
  ydocUpdateToKicadDoc,
} from "@pcbjam/shared";
import { SAVE_COMMITTED, type SaveOutcome } from "../wasm/save-flow";
import {
  API_BASE_URL,
  LOCAL_PROJECTS_ENABLED,
  PROJECT_MANIFEST_URL,
  PROJECT_SOURCE_KIND,
  currentScope,
} from "./config";
import { client } from "./contract-client";
import { fileCacheProjectKey, withCopyParam } from "./copy-context";
import { idbProjectStore, type LocalProjectStore } from "./idb-project-store";
import {
  fileCacheValidator,
  isYdocValidator,
  pruneProjectFileCache,
  readCachedFileBytes,
  writeCachedFileBytes,
} from "./project-file-cache";
import {
  SOURCE_DESCRIPTORS,
  type SourceDescriptor,
  deterministicUuid,
} from "./project-source-shared";

/**
 * Where the standalone gets its PROJECTS. Every source implements this one
 * interface (so they're swappable) and self-describes via `descriptor`:
 *   - remote   → REST backend over the @pcbjam/shared contract (remote-rw).
 *   - static   → read-only example gallery from a CDN, no backend (remote-ro);
 *                Save downloads to local (`uploadFileBytes` absent).
 *   - local    → this browser's IndexedDB (idb-project-store.ts), writable.
 * The configured PROJECT_SOURCE_KIND picks the remote/gallery source; when
 * LOCAL_PROJECTS_ENABLED, the local IDB store is layered on top (a composite
 * that routes per slug) so loaded folders + saved work coexist with the gallery.
 * See docs/features/demo-deploy/.
 */
export interface UploadFileOptions {
  /**
   * The bytes are a save KiCad just wrote (the save hook), not a template or
   * an import: the backend is told so and may skip normalizing them.
   */
  editorSave?: boolean;
  /**
   * The bytes are a file KiCad generated (a Gerber, a drill file): they
   * supersede whatever the project holds, so a 409 adopts the server's
   * revision as the base and publishes once more instead of blocking.
   */
  generated?: boolean;
}

export interface ProjectSource {
  /** What this source is + whether saves persist (surfaced in the UI). */
  readonly descriptor: SourceDescriptor;
  /** No write-back target — the editor should download saves to local. */
  readonly readOnly: boolean;
  listProjects(): Promise<Project[]>;
  getProject(slug: string): Promise<ProjectWithFiles>;
  /**
   * `meta` is the file's row from the CURRENT project listing, when the caller
   * has one. It lets a source serve the bytes from its local body cache when
   * the listed version vouches for them (project-file-cache.ts); without it
   * every call is a plain fetch. Purely an optimization — callers may omit it.
   */
  fetchFileBytes(
    slug: string,
    relPath: string,
    meta?: ProjectFile,
    opts?: FetchFileOptions,
  ): Promise<Uint8Array>;
  /**
   * selfhost 0004 part 1: the doc room's state to apply before subscribing
   * (gzip over HTTP instead of the socket). Null = none (no state, the
   * backend predates it, or any error): connect without a preload. Only the
   * backend source has it.
   */
  fetchDocPreload?(slug: string, relPath: string): Promise<Uint8Array | null>;
  /**
   * Present only on writable sources; absent ⇒ read-only (download on save).
   * The outcome is the save lane's contract (findings D-1/D-2): only
   * `committed` promotes a queued successor; `conflict`/`unknown` block the
   * path until an authoritative reload.
   */
  uploadFileBytes?(
    slug: string,
    relPath: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
    opts?: UploadFileOptions,
  ): Promise<SaveOutcome>;
  /**
   * Observe one path's latest server revision without downloading its body.
   * This is diagnostic metadata only: it never rebases the in-memory model or
   * becomes a legal write precondition. Optional for non-CAS sources.
   */
  refreshFileRevision?(slug: string, relPath: string): Promise<void>;
  /**
   * Record that the in-memory model of `relPath` was built from `revision`
   * WITHOUT this source having served the bytes — the project sync namespace
   * stages plain files from one bundle (kicad-runner stageViaProjectSync), so
   * `fetchFileBytes` never sees them. Without this the first CAS PUT of such
   * a file goes out with expected revision 0 and 409s against any row that
   * was ever re-saved (e.g. `.kicad_pro` at revision 1 → "local base 0,
   * server 1"). The revision comes from the listing the namespace snapshot
   * was vouched against, so it IS the model's ancestry, not merely observed.
   */
  rememberBaseRevision?(slug: string, relPath: string, revision: number): void;
  /**
   * Latest server revision this source has SEEN for a path (listing, GET or
   * PUT response, or a file-change hint) — diagnostic/observed only, never a
   * write precondition. Undefined when the path was never observed.
   */
  observedRevision?(slug: string, relPath: string): number | undefined;
  /** Record an observed revision (e.g. from a `files` hint). Never rebases. */
  rememberObservedRevision?(slug: string, relPath: string, revision: number): void;
}

/** Options for one `fetchFileBytes` call. */
export interface FetchFileOptions {
  /**
   * Whether the bytes become the in-memory model's CAS ancestry (default true).
   * A sibling RESTAGE (files-watch: a peer's write lands in MEMFS) passes
   * false: the native editor does not reload such a file, so its next save
   * still publishes the OLD model — recording the peer's revision as the base
   * would let that stale save pass CAS and overwrite the peer (proposal 21
   * S5a). The revision is still recorded as observed.
   */
  adoptAsBase?: boolean;
}

// --- remote (REST backend over the shared contract) ---------------------------

function encodePath(relPath: string): string {
  return relPath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function remoteProjectSource(): ProjectSource {
  // The active scope is the URL's first segment (config.currentScope), read at
  // call time so a single source instance serves whatever scope is open.
  const projectsBase = () =>
    `${API_BASE_URL}/api/scopes/${encodeURIComponent(currentScope())}/projects`;
  // Every file request of the session names its working copy (`copy=`,
  // git-integration 0004) so a tab opened on a non-default copy reads and
  // writes THAT copy's rows; absent ⇒ the backend resolves the default.
  const fileUrl = (slug: string, relPath: string) =>
    withCopyParam(`${projectsBase()}/${encodeURIComponent(slug)}/files/${encodePath(relPath)}`);
  // CAS revision tracking (findings D-1): TWO maps because "revision I saw on
  // the server" and "revision my in-memory model was built from" are different
  // facts — conflating them let a fresh Ctrl+S after a conflict silently
  // overwrite the winner. Only `baseRevisions` is a legal write precondition.
  const baseRevisions = new Map<string, number>();
  const observedRevisions = new Map<string, number>();
  // Per-path tail of the in-flight CAS PUT chain (see uploadFileBytes).
  const uploadTails = new Map<string, Promise<void>>();
  const revisionKey = (slug: string, relPath: string) =>
    `${currentScope()}\u0000${slug}\u0000${relPath}`;
  const rememberObservedRevision = (
    slug: string,
    relPath: string,
    revision: number | undefined,
  ): void => {
    if (revision !== undefined && Number.isSafeInteger(revision) && revision >= 0) {
      observedRevisions.set(revisionKey(slug, relPath), revision);
    }
  };
  const rememberFiles = (slug: string, files: ProjectFile[]): void => {
    for (const file of files) {
      rememberObservedRevision(slug, file.path, file.revision);
    }
  };
  const rememberResponseRevision = (
    slug: string,
    relPath: string,
    response: Response,
  ): number | undefined => {
    const text = response.headers.get(PROJECT_FILE_REVISION_HEADER);
    if (text === null || !/^\d+$/.test(text)) return undefined;
    const value = Number(text);
    if (Number.isSafeInteger(value)) {
      observedRevisions.set(revisionKey(slug, relPath), value);
      return value;
    }
    return undefined;
  };
  return {
    descriptor: SOURCE_DESCRIPTORS["remote-rw"],
    readOnly: false,
    async listProjects() {
      const res = await client.listProjects({ params: { scope: currentScope() } });
      if (res.status !== 200) throw new Error("failed to list projects");
      return res.body;
    },
    async getProject(slug) {
      const res = await client.getProject({
        params: { scope: currentScope(), project: slug },
      });
      if (res.status === 404) throw new Error("project not found");
      if (res.status !== 200) throw new Error("failed to load project");
      rememberFiles(slug, res.body.files);
      // Fresh listing = fresh cache truth: drop cached bodies this listing no
      // longer vouches for (deleted paths, superseded revisions). Best-effort.
      const valid = new Map<string, string>();
      for (const f of res.body.files) {
        const v = fileCacheValidator(f);
        if (v) valid.set(f.path, v);
      }
      void pruneProjectFileCache(fileCacheProjectKey(res.body.project.id), valid);
      return res.body;
    },
    async fetchDocPreload(slug, relPath) {
      try {
        const res = await fetch(fileUrl(slug, relPath), {
          credentials: "include",
          headers: { accept: YDOC_CONTENT_TYPE, [YDOC_PRELOAD_HEADER]: "1" },
        });
        // 204 (no state) and a backend that answers with text both mean "none".
        if (res.status !== 200 || !isYdocResponse(res)) return null;
        const bytes = new Uint8Array(await res.arrayBuffer());
        return bytes.byteLength > 2 ? bytes : null;
      } catch {
        return null;
      }
    },
    async fetchFileBytes(slug, relPath, meta, opts) {
      const adopt = opts?.adoptAsBase !== false;
      // Serve from the browser-local body cache when the listing's version
      // vouches for it — a warm load then fetches only files that changed.
      const validator = meta ? fileCacheValidator(meta) : null;
      if (validator && meta) {
        const hit = await readCachedFileBytes(fileCacheProjectKey(meta.projectId), relPath, validator);
        if (hit) {
          // The cached body IS the listed row's body — its revision is the
          // ancestry the model is about to be built from.
          const listed = meta.revision;
          rememberObservedRevision(slug, relPath, listed);
          if (adopt && listed !== undefined && Number.isSafeInteger(listed) && listed >= 0) {
            baseRevisions.set(revisionKey(slug, relPath), listed);
          }
          return hit;
        }
      }
      // credentials: session-cookie auth (see contract-client.ts). The static
      // gallery fetches below stay credential-less — a CDN's wildcard CORS
      // rejects credentialed requests.
      //
      // Accept a ydoc (backend-wire.ts): for a file whose collab room has been
      // opened, the backend would otherwise re-derive the KiCad text on EVERY
      // download — a Y -> KicadDoc traversal plus an s-expr build that measured
      // ~2.0 s on a ~2300-item board and exceeded the Workers CPU limit in
      // production. We hold the same converters, so we ask for the raw update
      // and do it here, where CPU is free. A backend that doesn't negotiate
      // simply answers with text and the branch below never fires.
      const res = await fetch(fileUrl(slug, relPath), {
        credentials: "include",
        headers: { accept: `${YDOC_CONTENT_TYPE}, */*` },
      });
      if (!res.ok) throw new Error(`download failed (${res.status}): ${relPath}`);
      // These bytes become the in-memory model — their revision is the CAS
      // ancestry every later Ctrl+S publishes against (D-1: base, not merely
      // observed). Holds for the ydoc-materialized form too: the header still
      // names the row the doc supersedes, which is the row CAS guards.
      const responseRevision = rememberResponseRevision(slug, relPath, res);
      if (adopt && responseRevision !== undefined) {
        baseRevisions.set(revisionKey(slug, relPath), responseRevision);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      // A converted ydoc body may be cached ONLY under the ydoc-form validator
      // (blob fingerprint) — never under `revision:updatedAt`, whose row does
      // not move with collab edits. This re-guards the listing's hasYdoc: a
      // room created between listing and fetch answers as ydoc while the
      // validator is still the revision form, and stays uncached.
      const cacheYdocBody =
        validator !== null && meta !== undefined && isYdocValidator(validator);
      if (!isYdocResponse(res)) {
        // Plain body: correct for either validator form — for a ydoc-form one
        // this is the server-materialized fallback of the same cold blob.
        if (validator && meta) {
          void writeCachedFileBytes(fileCacheProjectKey(meta.projectId), relPath, validator, bytes);
        }
        return bytes;
      }
      try {
        // A project sidecar room (proposal 21 WP5) renders through its codec.
        const sidecarText = sidecarKind(relPath) ? sidecarUpdateToFile(relPath, bytes) : undefined;
        if (sidecarText === null) throw new Error(`empty sidecar room: ${relPath}`);
        const text = new TextEncoder().encode(
          sidecarText ?? docToFile(ydocUpdateToKicadDoc(bytes)),
        );
        // Cache the CONVERTED text: a warm load skips the download and the
        // (measured ~2s on big boards) ydoc→s-expr conversion both.
        if (cacheYdocBody && validator && meta) {
          void writeCachedFileBytes(fileCacheProjectKey(meta.projectId), relPath, validator, text);
        }
        return text;
      } catch (err) {
        // A ydoc we can't convert must not make the file undownloadable: retry
        // without negotiating and let the backend materialize it as before.
        const plain = await fetch(fileUrl(slug, relPath), { credentials: "include" });
        if (!plain.ok) {
          throw new Error(`download failed (${plain.status}): ${relPath} (${String(err)})`);
        }
        const plainRevision = rememberResponseRevision(slug, relPath, plain);
        if (adopt && plainRevision !== undefined) {
          baseRevisions.set(revisionKey(slug, relPath), plainRevision);
        }
        const materialized = new Uint8Array(await plain.arrayBuffer());
        // Caching the fallback under the blob tag ends the double-fetch for
        // stale unconvertible ydocs — one per tag instead of two per load.
        if (cacheYdocBody && validator && meta && !isYdocResponse(plain)) {
          void writeCachedFileBytes(fileCacheProjectKey(meta.projectId), relPath, validator, materialized);
        }
        return materialized;
      }
    },
    async refreshFileRevision(slug, relPath) {
      const res = await client.listFiles({
        params: { scope: currentScope(), project: slug },
      });
      if (res.status !== 200) throw new Error("failed to refresh file revision");
      const file = res.body.find((candidate) => candidate.path === relPath);
      rememberObservedRevision(slug, relPath, file?.revision);
    },
    rememberBaseRevision(slug, relPath, revision) {
      if (!Number.isSafeInteger(revision) || revision < 0) return;
      rememberObservedRevision(slug, relPath, revision);
      baseRevisions.set(revisionKey(slug, relPath), revision);
    },
    observedRevision(slug, relPath) {
      return observedRevisions.get(revisionKey(slug, relPath));
    },
    rememberObservedRevision(slug, relPath, revision) {
      rememberObservedRevision(slug, relPath, revision);
    },
    // Editor saves publish through the CAS PUT (findings D-3 client half): the
    // expected revision is the model's ANCESTRY (baseRevisions), never the
    // latest observed metadata — so a save issued after a conflict cannot
    // silently overwrite the winner. The multipart POST remains the bulk
    // import path only (deliberately unconditional; see files.ts route note).
    uploadFileBytes(slug, relPath, bytes, signal, opts) {
      // One write per path at a time, in call order. The expected revision is
      // read when a write STARTS, so a second writer of the same path in this
      // session publishes against the revision the first one committed. Two
      // concurrent writers would both read the same base and the later one
      // 409 against its own sibling: a subsheet created in-editor is
      // registered by the sheet-created hook (collab-start persistCreatedSheet)
      // while a Ctrl+S of the same file goes through the save lane, and both
      // went out as a create ("local base 0, server 1"). Call order is MEMFS
      // write order (both writers read the bytes synchronously before
      // calling), so the newest bytes still land last. A genuine peer's
      // revision never enters `baseRevisions`, so real conflicts still 409.
      const key = revisionKey(slug, relPath);
      const run = (uploadTails.get(key) ?? Promise.resolve()).then(async () => {
        const outcome = await putFile(slug, relPath, key, bytes, signal, opts);
        if (outcome.kind !== "conflict" || !opts?.generated) return outcome;
        // A generated file has no edits to lose: an earlier session's or a
        // peer's plot of the same board is simply older. The 409 recorded the
        // server's revision; publish over it once.
        const current = observedRevisions.get(key);
        if (current === undefined) return outcome;
        baseRevisions.set(key, current);
        return putFile(slug, relPath, key, bytes, signal, opts);
      });
      const tail = run.then(
        () => undefined,
        () => undefined,
      );
      uploadTails.set(key, tail);
      void tail.then(() => {
        if (uploadTails.get(key) === tail) uploadTails.delete(key);
      });
      return run;
    },
  };

  async function putFile(
    slug: string,
    relPath: string,
    key: string,
    bytes: Uint8Array,
    signal: AbortSignal | undefined,
    opts: UploadFileOptions | undefined,
  ): Promise<SaveOutcome> {
    // Retired while queued behind a sibling write: nothing was sent.
    if (signal?.aborted) {
      return { kind: "not-committed", message: `Save cancelled: ${relPath}` };
    }
    const expectedRevision = baseRevisions.get(key) ?? 0;
    let res: Response;
    try {
      res = await fetch(fileUrl(slug, relPath), {
        method: "PUT",
        body: bytes as BodyInit,
        credentials: "include",
        signal,
        headers: {
          "content-type": "application/octet-stream",
          [PROJECT_FILE_REVISION_HEADER]: String(expectedRevision),
          // KiCad wrote these bytes a moment ago: nothing to normalize.
          ...(opts?.editorSave ? { [PROJECT_FILE_SOURCE_HEADER]: PROJECT_FILE_SOURCE_EDITOR_SAVE } : {}),
        },
      });
    } catch {
      // Even an AbortError can arrive after the server published the CAS but
      // before this client received its acknowledgement. Hook retirement
      // ignores the result; a live caller must treat it as ambiguous.
      return {
        kind: "unknown",
        message: `Save state unknown: ${relPath} - reload or save a copy`,
      };
    }
    const responseRevision = rememberResponseRevision(slug, relPath, res);
    if (res.status === 409) {
      const conflict = (await res.json().catch(() => null)) as {
        current?: ProjectFile | null;
      } | null;
      rememberObservedRevision(slug, relPath, conflict?.current?.revision);
      const headerText = res.headers.get(PROJECT_FILE_REVISION_HEADER);
      const headerRevision =
        headerText !== null && /^\d+$/.test(headerText)
          ? Number(headerText)
          : NaN;
      const currentRevision =
        conflict?.current?.revision ??
        (Number.isSafeInteger(headerRevision) && headerRevision >= 0
          ? headerRevision
          : 0);
      return {
        kind: "conflict",
        message: `Save conflict: ${relPath} (local base ${expectedRevision}, server ${currentRevision}) - reload or merge, or save a copy`,
      };
    }
    if (!res.ok) {
      // These answers are produced before body publication. A generic 5xx
      // can happen after publication but before the response is encoded, so
      // its commit state is unknown and the hook must block the path.
      const prePublish = new Set([400, 401, 403, 404, 413, 415, 428]);
      return prePublish.has(res.status)
        ? {
            kind: "not-committed",
            message: `Save failed (${res.status}): ${relPath}`,
          }
        : {
            kind: "unknown",
            message: `Save state unknown (${res.status}): ${relPath} - reload or save a copy`,
          };
    }
    let savedRevision: number | undefined;
    try {
      const saved = (await res.json()) as Partial<ProjectFile>;
      if (
        Number.isSafeInteger(saved.revision) &&
        (saved.revision as number) >= 0
      ) {
        savedRevision = saved.revision;
        rememberObservedRevision(slug, relPath, savedRevision);
      }
    } catch {
      // A conforming response also carries the revision header, so malformed
      // JSON need not make an otherwise acknowledged commit ambiguous.
    }
    if (
      savedRevision !== undefined &&
      responseRevision !== undefined &&
      savedRevision !== responseRevision
    ) {
      return {
        kind: "unknown",
        message: `Save returned inconsistent revisions for ${relPath} - reload or save a copy`,
      };
    }
    const committedRevision = savedRevision ?? responseRevision;
    if (committedRevision === undefined) {
      return {
        kind: "unknown",
        message: `Save committed without a revision: ${relPath} - reload or save a copy`,
      };
    }
    if (committedRevision <= expectedRevision) {
      return {
        kind: "unknown",
        message: `Save returned a non-advancing revision for ${relPath} - reload or save a copy`,
      };
    }
    baseRevisions.set(key, committedRevision);
    return SAVE_COMMITTED;
  }
}

// --- static (read-only gallery: manifest + file bytes on a CDN) ---------------

interface StaticManifestFile {
  path: string;
  size?: number;
}
interface StaticManifestProject {
  slug: string;
  name: string;
  description?: string;
  files: StaticManifestFile[];
}
interface StaticManifest {
  schema: number;
  tag: string;
  builtAt?: string;
  projects: StaticManifestProject[];
}

function contentTypeFor(path: string): string {
  if (/\.(kicad_\w+|net|csv|pos|drl|gbr)$/i.test(path))
    return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

function staticProjectSource(manifestUrl: string): ProjectSource {
  // Directory that holds the manifest — file bytes live at <dir>/<slug>/<path>.
  const baseDir = manifestUrl.replace(/\/[^/]*$/, "");
  let manifestP: Promise<StaticManifest> | null = null;
  const load = () =>
    (manifestP ??= (async () => {
      const res = await fetch(manifestUrl, { cache: "no-store" });
      if (!res.ok) throw new Error(`gallery manifest ${res.status}: ${manifestUrl}`);
      return (await res.json()) as StaticManifest;
    })());

  const toProject = (p: StaticManifestProject, ts: string): Project => ({
    id: deterministicUuid(`project:${p.slug}`),
    // The curated gallery lives under the reserved `demo` scope.
    scope: DEMO_SCOPE,
    slug: p.slug,
    name: p.name,
    createdAt: ts,
    updatedAt: ts,
  });
  const toFile = (
    p: StaticManifestProject,
    f: StaticManifestFile,
    ts: string,
  ): ProjectFile => ({
    id: deterministicUuid(`file:${p.slug}/${f.path}`),
    projectId: deterministicUuid(`project:${p.slug}`),
    path: f.path,
    size: f.size ?? 0,
    contentType: contentTypeFor(f.path),
    createdAt: ts,
    updatedAt: ts,
  });

  const find = async (slug: string) => {
    const m = await load();
    const p = m.projects.find((x) => x.slug === slug);
    if (!p) throw new Error(`project not found: ${slug}`);
    return { m, p };
  };

  return {
    descriptor: SOURCE_DESCRIPTORS["remote-ro"],
    readOnly: true,
    async listProjects() {
      const m = await load();
      const ts = m.builtAt ?? new Date(0).toISOString();
      return m.projects.map((p) => toProject(p, ts));
    },
    async getProject(slug) {
      const { m, p } = await find(slug);
      const ts = m.builtAt ?? new Date(0).toISOString();
      return { project: toProject(p, ts), files: p.files.map((f) => toFile(p, f, ts)) };
    },
    async fetchFileBytes(slug, relPath) {
      const url = `${baseDir}/${encodeURIComponent(slug)}/${encodePath(relPath)}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`download failed (${res.status}): ${relPath}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    // No uploadFileBytes ⇒ read-only; the editor downloads saves to local.
  };
}

// --- composite (local IDB layered over a remote/gallery source) ---------------

/**
 * Routes each call to the LOCAL store or the REMOTE/gallery `primary` by which
 * one owns the slug, so browser-saved projects and the read-only gallery share
 * one `/p/:slug` namespace. A locally-stored slug always wins (local list is
 * deduped). `descriptorFor(slug)` answers which kind a given project is, for the
 * UI; reads/writes fall through to `primary` for anything not in IDB.
 */
function compositeProjectSource(
  local: LocalProjectStore,
  primary: ProjectSource,
): ProjectSource {
  const route = async (slug: string): Promise<ProjectSource> =>
    (await local.hasProject(slug)) ? local : primary;
  return {
    descriptor: local.descriptor,
    readOnly: false,
    async listProjects() {
      const [a, b] = await Promise.all([
        local.listProjects(),
        primary.listProjects().catch(() => [] as Project[]),
      ]);
      const localSlugs = new Set(a.map((p) => p.slug));
      return [...a, ...b.filter((p) => !localSlugs.has(p.slug))];
    },
    getProject: (slug) => route(slug).then((s) => s.getProject(slug)),
    fetchFileBytes: (slug, p, meta, opts) =>
      route(slug).then((s) => s.fetchFileBytes(slug, p, meta, opts)),
    uploadFileBytes: async (slug, p, bytes, signal, opts) => {
      const s = await route(slug);
      if (s.uploadFileBytes) return s.uploadFileBytes(slug, p, bytes, signal, opts);
      // Read-only gallery project being edited → download (api.ts also guards).
      throw new ReadOnlyProjectError(slug);
    },
    refreshFileRevision: async (slug, p) => {
      const s = await route(slug);
      await s.refreshFileRevision?.(slug, p);
    },
    rememberBaseRevision: (slug, p, revision) => {
      void route(slug).then((s) => s.rememberBaseRevision?.(slug, p, revision));
    },
    // Composite reads route asynchronously; the observed getter is sync, so
    // it answers from whichever source already routed this slug (primary
    // first — local projects never carry server revisions).
    observedRevision: (slug, p) => primary.observedRevision?.(slug, p),
    rememberObservedRevision: (slug, p, revision) => {
      void route(slug).then((s) => s.rememberObservedRevision?.(slug, p, revision));
    },
  };
}

/** Thrown by a composite write to a read-only project; api.ts maps it to a
 *  browser download (the gallery's save-to-local behavior). */
export class ReadOnlyProjectError extends Error {
  constructor(slug: string) {
    super(`project is read-only: ${slug}`);
    this.name = "ReadOnlyProjectError";
  }
}

// --- selection ----------------------------------------------------------------

let cachedPrimary: ProjectSource | null = null;
let cachedLocal: LocalProjectStore | null = null;
let cachedActive: ProjectSource | null = null;

function primarySource(): ProjectSource {
  if (cachedPrimary) return cachedPrimary;
  cachedPrimary =
    PROJECT_SOURCE_KIND === "static" && PROJECT_MANIFEST_URL
      ? staticProjectSource(PROJECT_MANIFEST_URL)
      : remoteProjectSource();
  return cachedPrimary;
}

/**
 * The browser-local IDB project store, when enabled for this deployment
 * (LOCAL_PROJECTS_ENABLED) — used by the home page to import folders + manage
 * saved projects. `null` when the feature is off (then loaded folders use the
 * in-page File System Access flow instead).
 */
export function localProjectStore(): LocalProjectStore | null {
  if (!LOCAL_PROJECTS_ENABLED) return null;
  return (cachedLocal ??= idbProjectStore());
}

/** The active project source for this deployment (memoized). When the local IDB
 *  store is enabled it's a composite over the configured remote/gallery source. */
export function projectSource(): ProjectSource {
  if (cachedActive) return cachedActive;
  const local = localProjectStore();
  cachedActive = local
    ? compositeProjectSource(local, primarySource())
    : primarySource();
  return cachedActive;
}

/** The configured remote/gallery list only (excludes browser-local projects) —
 *  the home page shows local + gallery as separate, clearly-labeled sections. */
export function listPrimaryProjects(): Promise<Project[]> {
  return primarySource().listProjects();
}

/** Which source kind owns `slug` — for showing/describing it in the UI. */
export async function descriptorForSlug(slug: string): Promise<SourceDescriptor> {
  const local = localProjectStore();
  if (local && (await local.hasProject(slug))) return local.descriptor;
  return primarySource().descriptor;
}
