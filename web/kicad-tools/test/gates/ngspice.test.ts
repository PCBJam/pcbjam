/**
 * `pcbjam-tools ngspice` (ai-chat 0031): the answers the backend's simulate job reads.
 * Skips without an ngspice_service build beside kicad_tools.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { REPO, run } from "./harness.ts";
import type { NgspiceRequest, NgspiceResult } from "../../src/ngspice.ts";

const wasmDir = process.env.KICAD_TOOLS_WASM_DIR || path.join(REPO, "output");
const HAVE = existsSync(path.join(wasmDir, "ngspice_service.js"));
const tmp = mkdtempSync(path.join(tmpdir(), "ngspice-gate-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function ngspice(name: string, req: NgspiceRequest): NgspiceResult {
  const input = path.join(tmp, `${name}.json`);
  const output = path.join(tmp, `${name}.out.json`);
  writeFileSync(input, JSON.stringify(req));
  expect(run(["ngspice", input, output]).code).toBe(0);
  return JSON.parse(readFileSync(output, "utf8")) as NgspiceResult;
}
const vec = (r: NgspiceResult, name: string) => r.vectors.find((v) => v.name === name)!;
const RC = ["rc", "V1 in 0 PULSE(0 1 0 1u 1u 1 2)", "R1 in out 1k", "C1 out 0 1u"];

describe.skipIf(!HAVE)("pcbjam-tools ngspice", () => {
  it("runs a transient, takes a measure and says which asked vector is not there", () => {
    const r = ngspice("tran", {
      deck: [...RC, ".save v(out)", ".tran 10u 5m", ".end"],
      after: ["meas tran half WHEN v(out)=0.5"],
      vectors: ["time", "out", "half", "nosuch"],
    });
    expect(r).toMatchObject({ ok: true, plot: "tran1", missing: ["nosuch"] });
    expect(vec(r, "time").real!.at(-1)).toBeCloseTo(5e-3, 6);
    expect(vec(r, "out").real!.at(-1)).toBeCloseTo(1 - Math.exp(-5), 2); // five time constants
    expect(vec(r, "half").real![0]).toBeCloseTo(1e-3 * Math.LN2, 4);
  });

  it("gives an AC run's values as real and imaginary parts", () => {
    const r = ngspice("ac", { deck: ["ac", "V1 in 0 AC 1", "R1 in out 1k", "C1 out 0 1u", ".ac dec 5 10 10k", ".end"] });
    expect(r.ok).toBe(true);
    const out = vec(r, "out");
    expect(out.re).toHaveLength(16);
    // far above the corner (159 Hz) the output is small and lags by a quarter turn
    expect(Math.hypot(out.re!.at(-1)!, out.im!.at(-1)!)).toBeLessThan(0.02);
  });

  it("reads an included file from the request, and has the XSPICE code models", () => {
    const r = ngspice("op", {
      deck: ["op", "V1 in 0 2", ".include /job/m.lib", "D1 in k dm", "R1 k 0 1k", "A1 in aout gainblk", ".model gainblk gain(gain=3)", "R2 aout 0 1k", ".op", ".end"],
      files: [{ path: "/job/m.lib", text: ".model dm d(is=1e-14)\n" }],
    });
    expect(r.ok).toBe(true);
    expect(vec(r, "aout").real![0]).toBeCloseTo(6, 6);
    expect(vec(r, "k").real![0]).toBeGreaterThan(1);
  });

  it("says a deck ngspice cannot read, in ngspice's words", () => {
    const r = ngspice("bad", { deck: ["bad", "V1 in 0 5", "X1 in 0 nosuch", ".op", ".end"] });
    expect(r).toMatchObject({ ok: false, ended: "deck" });
    expect(r.error).toMatch(/unknown subckt/);
  });

  it("stops a run at its time limit, and refuses one with too many rows", () => {
    const ladder = Array.from({ length: 100 }, (_, i) => [`R${i + 1} n${i} n${i + 1} 100`, `C${i + 1} n${i + 1} 0 10n`, `D${i + 1} n${i + 1} 0 dmod`]).flat();
    const slow = ngspice("slow", { deck: ["slow", "V1 n0 0 SIN(0 5 10k)", ...ladder, ".model dmod d(is=1e-14)", ".save v(n100)", ".tran 100n 10", ".end"], timeoutMs: 1500 });
    expect(slow).toMatchObject({ ok: false, ended: "timeout" });
    const many = ngspice("many", { deck: [...RC, ".save v(out)", ".tran 1u 5m", ".end"], maxRows: 1000 });
    expect(many).toMatchObject({ ok: false, ended: "rows" });
    expect(many.rows).toBeGreaterThan(1000);
  });
});
