import { describe, expect, it } from "vitest";
import { openPart, partFromSearch } from "./open-part";

describe("partFromSearch", () => {
  it("reads LIBRARY:NAME for a part editor only", () => {
    expect(partFromSearch("footprint_editor", "?part=proj%3AREG_SOT-23-5&theme=light")).toEqual({ kind: "footprint", lib: "proj", name: "REG_SOT-23-5" });
    expect(partFromSearch("symbol_editor", "?part=Device:R")).toEqual({ kind: "symbol", lib: "Device", name: "R" });
    expect(partFromSearch("eeschema", "?part=Device:R")).toBeNull();
    expect(partFromSearch("symbol_editor", "?part=R")).toBeNull();
    expect(partFromSearch("symbol_editor", "")).toBeNull();
  });
});

describe("openPart", () => {
  const sleep = async () => {};
  it("tries again until the library has the part", async () => {
    const answers = ['{"ok":false,"code":"BUSY"}', '{"ok":true,"operation":1}', '{"ok":true,"operation":2}'];
    const status: Record<number, string> = { 1: '{"status":"error","code":"NOT_FOUND"}', 2: '{"status":"applied"}' };
    const calls: string[] = [];
    const mod = {
      kicadFootprintPartOpen: (lib: string, name: string) => (calls.push(`${lib}:${name}`), answers.shift()!),
      kicadPluginEditStatus: (op: number) => status[op]!,
    };
    expect(await openPart({ kind: "footprint", lib: "proj", name: "X" }, { module: () => mod, sleep, log: () => {} })).toBe("opened");
    expect(calls).toEqual(["proj:X", "proj:X", "proj:X"]);
  });
  it("stops on unsaved changes", async () => {
    const logged: string[] = [];
    const mod = { kicadSymbolPartOpen: () => '{"ok":false,"code":"MODIFIED"}', kicadPluginEditStatus: () => "{}" };
    expect(await openPart({ kind: "symbol", lib: "a", name: "b" }, { module: () => mod, sleep, log: (l) => logged.push(l) })).toBe("MODIFIED");
    expect(logged[0]).toContain("MODIFIED");
  });
  it("does nothing on an engine without the call", async () => {
    expect(await openPart({ kind: "symbol", lib: "a", name: "b" }, { module: () => ({}), sleep, log: () => {} })).toBe("NO_BINDING");
  });
});
