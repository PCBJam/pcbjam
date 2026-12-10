import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeLibPack } from "@pcbjam/shared";
import { withCdnLibPack, type CdnPackPlan } from "./cdn-lib-pack";

const BASE = "https://cdn.test/libs/kicad/9.0.0";
const TAG = "9.0.0";
const text = (s: string) => new TextEncoder().encode(s);
const body = async (r: Response) => new TextDecoder().decode(new Uint8Array(await r.arrayBuffer()));

/** A CDN with one symbol pack holding `ids`; every other request is "network". */
function cdn(ids: string[], opts: { packStatus?: number; idleMs?: number } = {}) {
  const pack = encodeLibPack(
    ids.map((id) => ({ libId: id, versionId: TAG, name: id, bundle: text(`bundle ${id}`) })),
  );
  const calls: string[] = [];
  const baseFetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url.replace(BASE, ""));
    if (url === `${BASE}/pack-symbol.bin`) {
      return opts.packStatus
        ? new Response("no", { status: opts.packStatus })
        : new Response(pack as Uint8Array<ArrayBuffer>);
    }
    return new Response(`network ${url.replace(BASE, "")}`);
  }) as unknown as typeof fetch;
  // What the source decides: which libraries are still missing.
  let pending: string[] | null = ids;
  const plan = vi.fn(
    async (): Promise<CdnPackPlan | null> =>
      pending && { url: `${BASE}/pack-symbol.bin`, versionId: TAG, pending },
  );
  const f = withCdnLibPack(baseFetch, {
    baseDir: BASE,
    groupOf: async (id) => (ids.includes(id) ? "symbol" : null),
    plan,
    idleMs: opts.idleMs,
  });
  return { f, calls, plan, setPending: (p: string[] | null) => (pending = p) };
}

afterEach(() => vi.useRealTimers());

describe("withCdnLibPack", () => {
  it("answers every library of a kind from one pack download", async () => {
    const { f, calls, plan } = cdn(["symbol-A", "symbol-B"]);
    const [a, b] = await Promise.all([f(`${BASE}/symbol-A/bundle`), f(`${BASE}/symbol-B/bundle`)]);
    expect(await body(a)).toBe("bundle symbol-A");
    expect(await body(b)).toBe("bundle symbol-B");
    expect(calls, "the pack once, no per-library request").toEqual(["/pack-symbol.bin"]);
    expect(plan).toHaveBeenCalledTimes(1);
  });

  it("passes on what is not a packed library's bundle", async () => {
    const { f, calls } = cdn(["symbol-A"]);
    expect(await body(await f(`${BASE}/footprint-X/bundle`))).toBe("network /footprint-X/bundle");
    expect(await body(await f(`${BASE}/symbol-A/manifest`))).toBe("network /symbol-A/manifest");
    expect(await body(await f(`${BASE}/manifest.json`))).toBe("network /manifest.json");
    expect(await body(await f(`${BASE}/symbol-A/bundle`, { method: "HEAD" }))).toBe(
      "network /symbol-A/bundle",
    );
    expect(calls.includes("/pack-symbol.bin")).toBe(false);
  });

  it("asks per library when the plan says the pack is not worth it, and asks the plan again later", async () => {
    const { f, calls, plan, setPending } = cdn(["symbol-A", "symbol-B"]);
    setPending(null);
    expect(await body(await f(`${BASE}/symbol-A/bundle`))).toBe("network /symbol-A/bundle");
    setPending(["symbol-B"]);
    expect(await body(await f(`${BASE}/symbol-B/bundle`))).toBe("bundle symbol-B");
    expect(calls).toEqual(["/symbol-A/bundle", "/pack-symbol.bin"]);
    expect(plan).toHaveBeenCalledTimes(2);
  });

  it("a pack that fails to load is not tried again: per-library bundles", async () => {
    const { f, calls } = cdn(["symbol-A", "symbol-B"], { packStatus: 500 });
    expect(await body(await f(`${BASE}/symbol-A/bundle`))).toBe("network /symbol-A/bundle");
    expect(await body(await f(`${BASE}/symbol-B/bundle`))).toBe("network /symbol-B/bundle");
    expect(calls).toEqual(["/pack-symbol.bin", "/symbol-A/bundle", "/symbol-B/bundle"]);
  });

  it("drops the decoded pack once every missing library was served", async () => {
    const { f, calls, plan, setPending } = cdn(["symbol-A", "symbol-B"]);
    setPending(["symbol-A"]);
    expect(await body(await f(`${BASE}/symbol-A/bundle`))).toBe("bundle symbol-A");
    // Released: the next cold library plans again, and downloads again (from
    // the browser's HTTP cache in real life).
    setPending(["symbol-B"]);
    expect(await body(await f(`${BASE}/symbol-B/bundle`))).toBe("bundle symbol-B");
    expect(plan).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(["/pack-symbol.bin", "/pack-symbol.bin"]);
  });

  it("drops an unused pack after the idle time, and keeps it while it is used", async () => {
    vi.useFakeTimers();
    const { f, calls, plan } = cdn(["symbol-A", "symbol-B", "symbol-C"], { idleMs: 1000 });
    expect(await body(await f(`${BASE}/symbol-A/bundle`))).toBe("bundle symbol-A");
    await vi.advanceTimersByTimeAsync(900);
    expect(await body(await f(`${BASE}/symbol-B/bundle`))).toBe("bundle symbol-B");
    await vi.advanceTimersByTimeAsync(900);
    expect(plan, "still the first pack: each use restarts the idle time").toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(await body(await f(`${BASE}/symbol-C/bundle`))).toBe("bundle symbol-C");
    expect(plan).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(["/pack-symbol.bin", "/pack-symbol.bin"]);
  });
});
