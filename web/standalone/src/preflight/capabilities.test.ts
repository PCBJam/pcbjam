import { afterEach, describe, expect, it, vi } from "vitest";
import { probeCapabilities } from "./capabilities";

// The editor is a JSPI build: without WebAssembly.Suspending its glue throws
// "undefined is not a constructor (evaluating 'new WebAssembly.Suspending(original)')"
// at startup (Safari 26.5 in production). The preflight must block before that.

const fatalCodes = () => probeCapabilities().fatal.map((f) => f.code);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("probeCapabilities: JSPI", () => {
  it("is fatal when WebAssembly has no Suspending/promising (Safari before 27)", () => {
    vi.stubGlobal("WebAssembly", { Module: function () {}, Memory: function () {} });
    expect(fatalCodes()).toContain("no-jspi");
    expect(probeCapabilities().info.jspi).toBe(false);
  });

  it("is fatal when only one of the two JSPI entry points exists", () => {
    vi.stubGlobal("WebAssembly", { Suspending: function () {} });
    expect(fatalCodes()).toContain("no-jspi");
    vi.stubGlobal("WebAssembly", { promising: () => {} });
    expect(fatalCodes()).toContain("no-jspi");
  });

  it("is fatal when an entry point is present but not a function", () => {
    vi.stubGlobal("WebAssembly", { Suspending: true, promising: () => {} });
    expect(fatalCodes()).toContain("no-jspi");
    vi.stubGlobal("WebAssembly", { Suspending: function () {}, promising: {} });
    expect(fatalCodes()).toContain("no-jspi");
  });

  it("passes when the browser has JSPI", () => {
    vi.stubGlobal("WebAssembly", { Suspending: function () {}, promising: () => {} });
    expect(fatalCodes()).not.toContain("no-jspi");
    expect(probeCapabilities().info.jspi).toBe(true);
  });

  it("leaves a browser without WebAssembly to no-wasm alone", () => {
    vi.stubGlobal("WebAssembly", undefined);
    const codes = fatalCodes();
    expect(codes).toContain("no-wasm");
    expect(codes).not.toContain("no-jspi");
  });
});
