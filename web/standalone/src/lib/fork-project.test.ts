import { afterEach, describe, expect, it, vi } from "vitest";
import { setCopyContext } from "./copy-context";
import { decodeForkAnswer, forkLanding, forkUrl, readCopyFiles, requestFork } from "./fork-project";

const COPY = { id: "p1", scope: "bob", slug: "blinky", name: "Blinky", visibility: "public" };
const SOURCE = { scope: "alice", slug: "blinky" };
const BRANCH = { id: "bbbbbbbb-0000-4000-8000-000000000002", label: "branch-b", kind: "branch" as const, generation: 3, isDefault: false };

afterEach(() => setCopyContext(null));

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("decodeForkAnswer", () => {
  it("reads a made copy", () => {
    expect(decodeForkAnswer(201, { project: COPY, skipped: ["fw/app.hex"], storageFull: true })).toEqual({
      ok: true,
      copy: { scope: "bob", slug: "blinky", name: "Blinky", visibility: "public" },
      skipped: ["fw/app.hex"],
      storageFull: true,
    });
    // A backend from before the storage note: the copy just did not fill anything.
    expect(decodeForkAnswer(201, { project: { ...COPY, visibility: "private" }, skipped: [] })).toMatchObject({
      ok: true,
      copy: { visibility: "private" },
      storageFull: false,
    });
  });

  it("does not take a 201 it cannot read for a copy", () => {
    expect(decodeForkAnswer(201, null)).toMatchObject({ ok: false, refusal: { kind: "error" } });
    expect(decodeForkAnswer(201, { project: { slug: "x" } })).toMatchObject({ ok: false, refusal: { kind: "error" } });
    // The copy exists: the visitor has to know that trying again makes another one.
    const unread = decodeForkAnswer(201, null);
    expect(!unread.ok && unread.refusal.kind === "error" && unread.refusal.message).toContain("second copy");
  });

  it("tells a missing working copy from a project that is gone", () => {
    expect(decodeForkAnswer(404, { message: "project not found" })).toEqual({
      ok: false,
      refusal: { kind: "gone", workingCopy: false },
    });
    expect(decodeForkAnswer(404, { message: "unknown working copy" })).toEqual({
      ok: false,
      refusal: { kind: "gone", workingCopy: true },
    });
    expect(decodeForkAnswer(404, null)).toMatchObject({ refusal: { kind: "gone", workingCopy: false } });
  });

  it("tells the refusals apart", () => {
    const kind = (status: number, body: unknown = { message: "m" }) => {
      const a = decodeForkAnswer(status, body);
      return a.ok ? "ok" : a.refusal.kind;
    };
    expect(kind(401)).toBe("signed-out");
    expect(kind(404)).toBe("gone");
    expect(kind(409)).toBe("name-taken");
    expect(kind(413)).toBe("too-large");
    expect(kind(403, { message: "m", code: "private_project_limit" })).toBe("private-limit");
    expect(kind(403, { message: "m", code: "team_read_only" })).toBe("storage-full");
    expect(kind(403, { message: "m", code: "people_limit" })).toBe("people-limit");
    // No code: no username yet, or no right to write to the own space.
    expect(kind(403, { message: "Choose a username first" })).toBe("forbidden");
    expect(kind(403, { message: "m", code: "something_new" })).toBe("forbidden");
    expect(kind(500)).toBe("error");
    expect(kind(502, null)).toBe("error");
  });

  it("keeps the backend's own sentence", () => {
    expect(decodeForkAnswer(403, { message: "Free includes 7 private projects.", code: "private_project_limit" })).toEqual({
      ok: false,
      refusal: { kind: "private-limit", message: "Free includes 7 private projects." },
    });
    expect(decodeForkAnswer(413, { message: "too many files to fork (612; max 500)" })).toEqual({
      ok: false,
      refusal: { kind: "too-large", message: "too many files to fork (612; max 500)" },
    });
  });
});

describe("requestFork", () => {
  it("always names the visibility, the entry point and the working copy of the session", async () => {
    setCopyContext({ copy: BRANCH, copies: [BRANCH] });
    const fetchImpl = vi.fn(async () => json(201, { project: COPY, skipped: [] }));
    const answer = await requestFork(SOURCE, "public", fetchImpl as unknown as typeof fetch);
    expect(answer.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(forkUrl(SOURCE));
    expect(url).toContain("/api/scopes/alice/projects/blinky/fork");
    expect(url).toContain(`copy=${BRANCH.id}`);
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("include");
    expect(JSON.parse(String(init.body))).toEqual({ visibility: "public", entryPoint: "editor" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("gives up on a request that gets no answer in time, and does not send it again", async () => {
    // A server that never answers; the request ends when its time is up.
    const hang = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
        }),
    );
    expect(await requestFork(SOURCE, "public", hang as unknown as typeof fetch, 20)).toEqual({
      ok: false,
      refusal: { kind: "no-answer" },
    });
    expect(hang).toHaveBeenCalledTimes(1);
  });

  it("tries once more when the name was taken in a race, and no more than that", async () => {
    const taken = () => json(409, { message: "a project with that name was just created; try again" });
    const second = vi
      .fn()
      .mockResolvedValueOnce(taken())
      .mockResolvedValueOnce(json(201, { project: { ...COPY, slug: "blinky-2" }, skipped: [] }));
    expect(await requestFork(SOURCE, "private", second as unknown as typeof fetch)).toMatchObject({
      ok: true,
      copy: { slug: "blinky-2" },
    });
    expect(second).toHaveBeenCalledTimes(2);

    const always = vi.fn(async () => taken());
    expect(await requestFork(SOURCE, "public", always as unknown as typeof fetch)).toEqual({
      ok: false,
      refusal: { kind: "name-taken" },
    });
    expect(always).toHaveBeenCalledTimes(2);
    // One time limit covers both tries: the second does not start the wait again.
    const signals = (always.mock.calls as unknown as [string, RequestInit][]).map(([, init]) => init.signal);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).toBe(signals[0]);
  });

  it("does not send a lost request again by itself", async () => {
    const lost = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await requestFork(SOURCE, "public", lost as unknown as typeof fetch)).toEqual({
      ok: false,
      refusal: { kind: "no-answer" },
    });
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("reads an answer without a body by its status", async () => {
    const bare = vi.fn(async () => new Response("", { status: 401 }));
    expect(await requestFork(SOURCE, "public", bare as unknown as typeof fetch)).toEqual({
      ok: false,
      refusal: { kind: "signed-out" },
    });
  });
});

describe("forkLanding", () => {
  const copy = { scope: "bob", slug: "blinky-2" };
  const files = [{ path: "blinky.kicad_sch" }, { path: "sheets/power stage.kicad_sch" }, { path: "blinky.kicad_pcb" }];

  it("opens the copy's editor on the file the session was opened on", () => {
    expect(forkLanding(copy, files, "sheets/power stage.kicad_sch", [], "eeschema")).toEqual({
      editorUrl: "/bob/projects/blinky-2/sheets/power%20stage.kicad_sch",
      pageUrl: "/bob/projects/blinky-2",
      missing: [],
      unread: false,
    });
  });

  it("names the tool in the address when the file does not say it", () => {
    const legacy = [{ path: "old/board.brd" }];
    // Opened with `?tool=pcbnew`: without it the copy's editor would not know the tool.
    expect(forkLanding(copy, legacy, "old/board.brd", [], "pcbnew").editorUrl).toBe(
      "/bob/projects/blinky-2/old/board.brd?tool=pcbnew",
    );
    // The usual case: the extension says it, the address stays plain.
    expect(forkLanding(copy, files, "blinky.kicad_pcb", [], "pcbnew").editorUrl).toBe("/bob/projects/blinky-2/blinky.kicad_pcb");
  });

  it("never opens a file the copy does not have", () => {
    // Left out by the fork.
    expect(forkLanding(copy, files.slice(0, 1), "blinky.kicad_pcb", ["blinky.kicad_pcb", "fw/app.hex"])).toEqual({
      editorUrl: null,
      pageUrl: "/bob/projects/blinky-2",
      missing: ["blinky.kicad_pcb", "fw/app.hex"],
      unread: false,
    });
    // Renamed in the original while the dialog was open.
    expect(forkLanding(copy, files, "old-name.kicad_sch", [])).toMatchObject({
      editorUrl: null,
      missing: ["old-name.kicad_sch"],
    });
  });

  it("names the files left out even when the file on screen is there", () => {
    expect(forkLanding(copy, files, "blinky.kicad_sch", ["fw/app.hex"])).toMatchObject({
      editorUrl: "/bob/projects/blinky-2/blinky.kicad_sch",
      missing: ["fw/app.hex"],
    });
  });

  it("goes to the project page when the copy's files could not be read, and says so", () => {
    expect(forkLanding(copy, null, "blinky.kicad_sch", [])).toEqual({
      editorUrl: null,
      pageUrl: "/bob/projects/blinky-2",
      missing: [],
      unread: true,
    });
  });

  it("goes to the project page without a word when no file was open", () => {
    // A session without a file (a bare tool): nothing is missing, nothing was unread.
    expect(forkLanding(copy, files, undefined, [], "pcbnew")).toEqual({
      editorUrl: null,
      pageUrl: "/bob/projects/blinky-2",
      missing: [],
      unread: false,
    });
    expect(forkLanding(copy, null, undefined, []).unread).toBe(false);
  });
});

describe("readCopyFiles", () => {
  const copy = { scope: "bob", slug: "blinky-2" };
  const ok = (body: unknown) => async () => ({ status: 200, body });

  it("reads the files and why the copy opens view-only, if it does", async () => {
    // The backend's two reasons, as it sends them.
    const full = { project: { readOnly: "storage" }, files: [{ path: "a.kicad_pcb" }, { nope: 1 }] };
    expect(await readCopyFiles(copy, 1000, ok(full))).toEqual({ files: [{ path: "a.kicad_pcb" }], readOnly: "storage" });
    expect(await readCopyFiles(copy, 1000, ok({ project: { readOnly: "plan" }, files: [] }))).toEqual({
      files: [],
      readOnly: "plan",
    });
    // No flag: it opens for editing. Anything else is not a reason this editor knows.
    expect(await readCopyFiles(copy, 1000, ok({ project: {}, files: [] }))).toEqual({ files: [], readOnly: null });
    expect((await readCopyFiles(copy, 1000, ok({ project: { readOnly: true }, files: [] })))?.readOnly).toBeNull();
  });

  it("is null for an answer that is no listing, a failure, or none in time", async () => {
    expect(await readCopyFiles(copy, 1000, async () => ({ status: 404, body: {} }))).toBeNull();
    expect(await readCopyFiles(copy, 1000, ok({ project: {} }))).toBeNull();
    expect(
      await readCopyFiles(copy, 1000, async () => {
        throw new TypeError("Failed to fetch");
      }),
    ).toBeNull();
    // A listing that never comes must not keep the visitor waiting.
    expect(await readCopyFiles(copy, 20, () => new Promise(() => {}))).toBeNull();
  });
});
