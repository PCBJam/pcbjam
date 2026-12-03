import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadSessionIdentity,
  seedSessionIdentity,
  resetSessionIdentityForTest,
  sessionFeature,
  sessionIdentity,
} from "./session-identity";

function mockMe(body: unknown, ok = true) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue({
    ok,
    json: () => Promise.resolve(body),
  } as Response);
}

afterEach(() => {
  vi.restoreAllMocks();
  resetSessionIdentityForTest();
});

describe("loadSessionIdentity", () => {
  it("resolves the session user (name preferred, slug as id)", async () => {
    const f = mockMe({ user: { slug: "alice", name: "Alice A", email: "a@x.y" } });
    expect(await loadSessionIdentity("http://api")).toEqual({
      slug: "alice",
      name: "Alice A",
      email: "a@x.y",
    });
    expect(sessionIdentity()).toEqual({
      slug: "alice",
      name: "Alice A",
      email: "a@x.y",
    });
    expect(f).toHaveBeenCalledWith("http://api/api/me", {
      credentials: "include",
    });
  });

  it("falls back to email, then slug, for the display name", async () => {
    mockMe({ user: { slug: "bob", name: "", email: "bob@x.y" } });
    expect(await loadSessionIdentity("http://api")).toEqual({
      slug: "bob",
      name: "bob@x.y",
      email: "bob@x.y",
    });
  });

  it("is null for anonymous sessions ({user: null})", async () => {
    mockMe({ user: null, authMode: "open" });
    expect(await loadSessionIdentity("http://api")).toBeNull();
    expect(sessionIdentity()).toBeNull();
  });

  it("is null when the endpoint is missing (example backend / demo)", async () => {
    mockMe({ error: "not found" }, false);
    expect(await loadSessionIdentity("http://api")).toBeNull();
  });

  it("is null on network failure and never throws", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    expect(await loadSessionIdentity("http://api")).toBeNull();
  });

  it("fetches once — concurrent and later callers share the flight", async () => {
    const f = mockMe({ user: { slug: "alice", name: "A", email: "" } });
    await Promise.all([
      loadSessionIdentity("http://api"),
      loadSessionIdentity("http://api"),
    ]);
    await loadSessionIdentity("http://api");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("a seeded boot payload makes loadSessionIdentity a no-fetch resolved flight", async () => {
    const f = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("must not fetch"));
    seedSessionIdentity({ user: { slug: "boots", name: "Boot User" } });
    expect(await loadSessionIdentity("http://api")).toEqual({
      slug: "boots",
      name: "Boot User",
      email: undefined,
    });
    expect(sessionIdentity()?.slug).toBe("boots");
    expect(f).not.toHaveBeenCalled();
  });
});

describe("sessionFeature", () => {
  it("reads the backend's per-session toggles; anything else is off", async () => {
    mockMe({ user: null, features: { heldSheets: true, bigRooms: false, mcp: "yes" } });
    expect(sessionFeature("heldSheets")).toBe(false);
    await loadSessionIdentity("http://api");
    expect(sessionFeature("heldSheets")).toBe(true);
    expect(sessionFeature("bigRooms")).toBe(false);
    expect(sessionFeature("mcp")).toBe(false);
    expect(sessionFeature("unknown")).toBe(false);
  });

  it("reads `plugins` and `tutorials` beside the map as features: the deployment runs them (no toggles since 2026-12-03)", async () => {
    mockMe({ user: null, features: {}, plugins: true, tutorials: true });
    await loadSessionIdentity("http://api");
    expect(sessionFeature("plugins")).toBe(true);
    expect(sessionFeature("tutorials")).toBe(true);
    resetSessionIdentityForTest();
    mockMe({ user: null, features: {}, plugins: false, tutorials: "yes" });
    await loadSessionIdentity("http://api");
    expect(sessionFeature("plugins")).toBe(false);
    expect(sessionFeature("tutorials")).toBe(false);
  });

  it("is seeded from the boot payload; backends without /api/me leave it off", async () => {
    seedSessionIdentity({ user: { slug: "carol" }, features: {}, plugins: true });
    expect(sessionFeature("plugins")).toBe(true);
    resetSessionIdentityForTest();
    mockMe(null, false);
    await loadSessionIdentity("http://api");
    expect(sessionFeature("plugins")).toBe(false);
  });
});
