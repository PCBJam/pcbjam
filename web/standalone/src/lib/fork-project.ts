import { projectPath, toolForFile, USER_HEADER, type Tool } from "@pcbjam/shared";
import { API_BASE_URL, APP_URL, userSlug } from "./config";
import { client } from "./contract-client";
import { withCopyParam } from "./copy-context";
import { redirectTargetFor } from "./redirect";

/**
 * Fork on edit: the fork request and where the visitor lands afterwards.
 *
 * The fork route belongs to the hosted backend and is not in the shared
 * contract this editor is typed against, so the request is a plain
 * credentialed fetch with its own reading of the answer. The route's default
 * visibility is private; the editor's default is public, so the visibility is
 * always sent.
 */

export type ForkVisibility = "public" | "private";

/** How long the fork request may take. A copy is made inside the request
 *  (seconds, as a rule); past this the visitor gets the "no answer" state
 *  back and is not left with a loader that cannot be closed. */
export const FORK_REQUEST_TIMEOUT_MS = 120_000;
/** How long the copy's file list may take before the copy opens on its project page. */
export const COPY_LISTING_TIMEOUT_MS = 15_000;

/** Why no copy was made. `message` is the backend's own sentence, when it sent one. */
export type ForkRefusal =
  | { kind: "private-limit"; message: string }
  | { kind: "storage-full"; message: string }
  | { kind: "people-limit"; message: string }
  /** A 403 without a code: no username yet, or no right to write to the own space. */
  | { kind: "forbidden"; message: string }
  | { kind: "signed-out" }
  /** The project is no longer public, or gone. `workingCopy`: the project is
   *  there, the working copy on screen is not (archived meanwhile). */
  | { kind: "gone"; workingCopy: boolean }
  | { kind: "too-large"; message: string }
  /** Another project took the name in the same moment. */
  | { kind: "name-taken" }
  /** The request or its answer was lost; the copy may or may not exist. */
  | { kind: "no-answer" }
  | { kind: "error"; message: string };

export interface ForkedCopy {
  scope: string;
  slug: string;
  name: string;
  visibility: ForkVisibility;
}

export type ForkAnswer =
  | {
      ok: true;
      copy: ForkedCopy;
      /** Source files that could not be read and were left out of the copy. */
      skipped: string[];
      /** The copy filled the visitor's storage: it exists, and opens view-only. */
      storageFull: boolean;
    }
  | { ok: false; refusal: ForkRefusal };

function messageOf(body: unknown, fallback: string): string {
  const m = (body as { message?: unknown } | null)?.message;
  return typeof m === "string" && m ? m : fallback;
}

/** Read the fork route's answer. */
export function decodeForkAnswer(status: number, body: unknown): ForkAnswer {
  if (status === 201) {
    const b = body as { project?: Record<string, unknown>; skipped?: unknown; storageFull?: unknown } | null;
    const p = b?.project;
    if (p && typeof p.scope === "string" && typeof p.slug === "string") {
      return {
        ok: true,
        copy: {
          scope: p.scope,
          slug: p.slug,
          name: typeof p.name === "string" ? p.name : p.slug,
          visibility: p.visibility === "private" ? "private" : "public",
        },
        skipped: Array.isArray(b?.skipped) ? b.skipped.filter((s): s is string => typeof s === "string") : [],
        storageFull: b?.storageFull === true,
      };
    }
    return {
      ok: false,
      refusal: {
        kind: "error",
        message:
          "Your copy was made, but the answer could not be read. Look for it in your projects. Trying again makes a second copy.",
      },
    };
  }
  const refuse = (refusal: ForkRefusal): ForkAnswer => ({ ok: false, refusal });
  if (status === 401) return refuse({ kind: "signed-out" });
  if (status === 404) return refuse({ kind: "gone", workingCopy: /working copy/i.test(messageOf(body, "")) });
  if (status === 409) return refuse({ kind: "name-taken" });
  if (status === 413) return refuse({ kind: "too-large", message: messageOf(body, "This project is too large to fork.") });
  if (status === 403) {
    const code = (body as { code?: unknown } | null)?.code;
    const message = messageOf(body, "The fork was refused.");
    if (code === "private_project_limit") return refuse({ kind: "private-limit", message });
    if (code === "team_read_only") return refuse({ kind: "storage-full", message });
    if (code === "people_limit") return refuse({ kind: "people-limit", message });
    return refuse({ kind: "forbidden", message });
  }
  return refuse({ kind: "error", message: messageOf(body, `The server answered ${status}.`) });
}

/** The fork route of `source`, naming the working copy this session booted with. */
export function forkUrl(source: { scope: string; slug: string }): string {
  return withCopyParam(
    `${API_BASE_URL}/api/scopes/${encodeURIComponent(source.scope)}/projects/${encodeURIComponent(source.slug)}/fork`,
  );
}

/**
 * Ask the backend for a copy of `source` in the visitor's own space. A name
 * taken in a race is tried once more (the second try gets the next free
 * name). A lost answer, or none within `timeoutMs`, is NOT tried again here:
 * the visitor decides, and a second click then makes a second copy.
 */
export async function requestFork(
  source: { scope: string; slug: string },
  visibility: ForkVisibility,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = FORK_REQUEST_TIMEOUT_MS,
): Promise<ForkAnswer> {
  // One limit for the visitor's wait, the second try included.
  const signal = AbortSignal.timeout(timeoutMs);
  const send = async (): Promise<ForkAnswer> => {
    const res = await fetchImpl(forkUrl(source), {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", [USER_HEADER]: userSlug() },
      body: JSON.stringify({ visibility, entryPoint: "editor" }),
      signal,
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // An answer without a JSON body is read by its status alone.
    }
    return decodeForkAnswer(res.status, body);
  };
  try {
    const first = await send();
    return !first.ok && first.refusal.kind === "name-taken" ? await send() : first;
  } catch {
    return { ok: false, refusal: { kind: "no-answer" } };
  }
}

/** A project's page in the app (its own address on a hosted deploy). */
export function projectPageUrl(scope: string, slug: string): string {
  const path = projectPath(scope, slug);
  return redirectTargetFor(APP_URL, path) ?? path;
}

/** An app page that comes back to `source`'s project page afterwards (sign-in, choose a username). */
export function appPageUrl(page: "/login" | "/welcome", source: { scope: string; slug: string }): string {
  return `${APP_URL ?? ""}${page}?returnTo=${encodeURIComponent(projectPath(source.scope, source.slug))}`;
}

/** The app's plan page: the plan, the storage in use and the way to Pro. */
export function billingUrl(): string {
  return `${APP_URL ?? ""}/settings/billing`;
}

/** Where the visitor goes once the copy exists. */
export interface ForkLanding {
  /** The copy's editor on the file the session was opened on; null when the
   *  copy does not have that file, or the session had none. */
  editorUrl: string | null;
  /** The copy's project page. */
  pageUrl: string;
  /** Files the copy does not have: left out by the fork, or the file on screen. */
  missing: string[];
  /** A file was open, and the copy's file list could not be read. */
  unread: boolean;
}

/**
 * Work out the landing from the copy's file list. The editor is only offered
 * for a file the copy really has: the fork can leave files out, and the file
 * on screen can have been renamed in the original while the dialog was open.
 * `files` null = the list could not be read; the project page is then the
 * only safe place.
 */
export function forkLanding(
  copy: { scope: string; slug: string },
  files: readonly { path: string }[] | null,
  wanted: string | undefined,
  skipped: readonly string[],
  /** The tool the session ran. Named in the address when the file does not say it (`?tool=`). */
  tool?: Tool,
): ForkLanding {
  const has = !!wanted && !!files?.some((f) => f.path === wanted);
  const missing = new Set(skipped);
  if (wanted && files && !has) missing.add(wanted);
  // The copy's own editor: its default working copy, as a fresh session.
  const address = has ? projectPath(copy.scope, copy.slug, wanted) : null;
  return {
    editorUrl: address && tool && toolForFile(wanted!) !== tool ? `${address}?tool=${encodeURIComponent(tool)}` : address,
    pageUrl: projectPageUrl(copy.scope, copy.slug),
    missing: [...missing].sort(),
    unread: !!wanted && files === null,
  };
}

/** What the copy's own listing says about it. */
export interface CopyListing {
  files: { path: string }[];
  /** Why the copy opens view-only for its owner: the team's storage is full,
   *  or another limit of its plan. Null when it opens for editing. */
  readOnly: "storage" | "plan" | null;
}

/** The copy's listing, or null when it could not be read within `timeoutMs`. */
export async function readCopyFiles(
  copy: { scope: string; slug: string },
  timeoutMs: number = COPY_LISTING_TIMEOUT_MS,
  read: () => Promise<{ status: number; body: unknown }> = () =>
    client.getProject({ params: { scope: copy.scope, project: copy.slug } }),
): Promise<CopyListing | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    const res = await Promise.race([read(), late]);
    if (!res || res.status !== 200) return null;
    const body = res.body as { files?: unknown; project?: { readOnly?: unknown } } | null;
    if (!Array.isArray(body?.files)) return null;
    const files = body.files.filter((f): f is { path: string } => typeof (f as { path?: unknown } | null)?.path === "string");
    // The hosted backend's flag ("storage" | "plan"); the shared contract does not name it.
    const flag = body.project?.readOnly;
    return { files, readOnly: flag === "storage" || flag === "plan" ? flag : null };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
