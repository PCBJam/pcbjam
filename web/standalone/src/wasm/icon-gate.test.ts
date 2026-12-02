import { afterEach, describe, expect, it, vi } from "vitest";
import { iconArchiveGate } from "./icon-gate";

/** A download the test ends by hand. */
function download() {
  let arrive!: (bytes: Uint8Array) => void;
  let fail!: (err: unknown) => void;
  const promise = new Promise<Uint8Array>((resolve, reject) => {
    arrive = resolve;
    fail = reject;
  });
  return { promise, arrive, fail };
}

const LIMIT = 15_000;

describe("iconArchiveGate", () => {
  afterEach(() => vi.useRealTimers());

  it("lets the engine start at once when the archive is already there (the first visit)", async () => {
    const d = download();
    const lines: string[] = [];
    const gate = iconArchiveGate(d.promise, LIMIT, (l) => lines.push(l));
    expect(gate.bytes()).toBeNull();
    d.arrive(new Uint8Array([1, 2, 3]));
    await Promise.resolve();
    const waited = vi.fn();
    expect(await gate.beforeStart(waited)).toBe("ready");
    expect(waited).not.toHaveBeenCalled();
    expect(gate.bytes()).toEqual(new Uint8Array([1, 2, 3]));
    expect(lines).toEqual(["[boot] prefetched images.tar.gz (3 bytes)"]);
  });

  // The fault: the wasm comes from the browser's cache and is compiled before the archive is in.
  it("holds the start until the archive has arrived when the engine is ready first", async () => {
    vi.useFakeTimers();
    const d = download();
    const gate = iconArchiveGate(d.promise, LIMIT, () => {});
    const waited = vi.fn();
    let started: string | null = null;
    void gate.beforeStart(waited).then((end) => (started = end));
    await vi.advanceTimersByTimeAsync(LIMIT - 1);
    expect(waited).toHaveBeenCalledTimes(1);
    expect(started).toBeNull();
    d.arrive(new Uint8Array(8));
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toBe("ready");
    expect(gate.bytes()?.length).toBe(8);
    // The limit's timer is gone with the wait.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not wait for a download that has failed, and does not wait out one that fails meanwhile", async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const early = download();
    const gateA = iconArchiveGate(early.promise, LIMIT, (l) => lines.push(l));
    early.fail(new Error("HTTP 404"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await gateA.beforeStart()).toBe("failed");
    expect(gateA.bytes()).toBeNull();
    expect(lines).toEqual(["[boot] images.tar.gz prefetch failed: Error: HTTP 404"]);

    const late = download();
    const gateB = iconArchiveGate(late.promise, LIMIT, () => {});
    let started: string | null = null;
    void gateB.beforeStart().then((end) => (started = end));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(started).toBeNull();
    late.fail(new Error("network"));
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toBe("failed");
  });

  it("starts the engine without icons after the limit when the download never ends, and says so", async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const d = download();
    const gate = iconArchiveGate(d.promise, LIMIT, (l) => lines.push(l));
    let started: string | null = null;
    void gate.beforeStart().then((end) => (started = end));
    await vi.advanceTimersByTimeAsync(LIMIT - 1);
    expect(started).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toBe("timeout");
    expect(gate.bytes()).toBeNull();
    expect(lines.at(-1)).toBe("[boot] images.tar.gz did not arrive within 15000 ms: the engine starts without its icons");
    // An archive that arrives after the start is kept, but nothing writes it any more: KiCad read once.
    d.arrive(new Uint8Array(4));
    await vi.advanceTimersByTimeAsync(0);
    expect(await gate.beforeStart()).toBe("ready");
  });
});
