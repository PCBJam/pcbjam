import { afterEach, describe, expect, it, vi } from "vitest";
import type { PreparedRun } from "@pcbjam/shared/sim-library";

vi.mock("./ngspice-live-worker.js?raw", () => ({ default: "" }));
vi.mock("./esp32sim-adapter.js?raw", () => ({ default: "" }));
vi.mock("./wasm-assets", () => ({ resolveWasmBase: async () => "http://wasm.test" }));

import { liveAccess, liveSetValues, onLiveSetValues, registerLiveSession, LiveAccessError } from "./live-access";
import type { LiveFrame } from "./live-engine";
import type { LiveSession, LiveSessionState } from "./live-session";

const run = {
  inputs: [
    { ref: "SW1", partId: "switch", input: { name: "position", type: "toggle", source: "Vsw", off: 0, on: 1, default: "off" }, vector: "v.xsw1.vsw", initial: 0 },
    { ref: "BTN1", partId: "button", input: { name: "press", type: "momentary", source: "Vb", released: 0, held: 1 }, vector: "v.xbtn1.vb", initial: 0 },
    { ref: "RV1", partId: "pot", input: { name: "wiper", type: "range", source: "Vw", min: 0, max: 100, default: 50 }, vector: "v.xrv1.vw", initial: 50 },
    { ref: "RV1", partId: "pot", input: { name: "fine", type: "range", source: "Vf", min: -1, max: 1, default: 0 }, vector: "v.xrv1.vf", initial: 0 },
  ],
  signals: [{ ref: "D1", partId: "led", name: "light", vector: "v.xd1.vled#branch" }, { ref: "VM1", partId: "voltmeter", name: "reading", vector: "v.xvm1.vm#branch" }],
  power: { byName: [{ net: "+5V", volts: 5 }], noVolts: ["VCC"], assumed: [], noPower: [], unfed: [], sockets: [] },
  notes: [],
} as unknown as PreparedRun;

function session(state: LiveSessionState = "running") {
  const sent: Array<[string, number]> = [];
  const frame: LiveFrame = { t: 2.5, points: 10, load: 0, achieved: 1, lagging: false, running: true, problem: null, names: ["V.XD1.VLED#branch", "v.xvm1.vm#branch"], latest: Float64Array.of(0.01, 3.3), avg: Float64Array.of(0.008, 3.2) };
  const s = {
    state,
    run: state === "running" ? run : null,
    report: { outcome: state === "running" ? "running" : "stopped", leftOut: [{ ref: "U1", uuid: "u", sheet: "/", libId: "MCU:X", value: "X", reason: "no-part" }], about: [] },
    lastFrame: frame,
    engine: { setInput: async (vector: string, value: number) => { sent.push([vector, value]); }, frame: async () => frame },
    console: { chips: [{ name: "uno_1", ref: "U2" }], entries: () => [{ kind: "out", text: "hello\n" }, { kind: "problem", text: "reset" }], problems: () => 1 },
    play: vi.fn(async () => { s.state = "running"; s.run = run; }),
    stop: vi.fn(async () => { s.state = "idle"; s.run = null; }),
  };
  return { s: s as unknown as LiveSession & typeof s, sent };
}

let unregister = () => {};
afterEach(() => unregister());
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("live access (pcbjam.simulation.*)", () => {
  it("says there is no live simulation without a session", async () => {
    await expect(liveAccess.status()).rejects.toBeInstanceOf(LiveAccessError);
  });

  it("status: the state, what the run left out, the power by name", async () => {
    const { s } = session();
    unregister = registerLiveSession(s);
    const status = await liveAccess.status();
    expect(status).toMatchObject({ state: "running", outcome: "running", power: [{ net: "+5V", volts: 5 }] });
    expect(status.leftOut[0]).toMatchObject({ ref: "U1", why: expect.stringContaining("U1") });
    expect(status.notes[0]).toMatch(/VCC has no source/);
  });

  it("start and stop are Play and Stop, told to the person, and do nothing twice", async () => {
    const { s } = session("idle");
    const acts: string[] = [];
    unregister = registerLiveSession(s, (text) => acts.push(text));
    expect((await liveAccess.start()).state).toBe("running");
    await liveAccess.start();
    expect(s.play).toHaveBeenCalledTimes(1);
    expect((await liveAccess.stop()).state).toBe("idle");
    await liveAccess.stop();
    expect(s.stop).toHaveBeenCalledTimes(1);
    expect(acts).toEqual(["started the live simulation", "stopped the live simulation"]);
  });

  it("controls: each with its kind and its value now", async () => {
    const { s } = session();
    unregister = registerLiveSession(s);
    expect(await liveAccess.controls()).toEqual([
      { ref: "SW1", control: "position", part: "switch", kind: "toggle", value: "off" },
      { ref: "BTN1", control: "press", part: "button", kind: "momentary", value: "released" },
      { ref: "RV1", control: "wiper", part: "pot", kind: "range", value: 50, min: 0, max: 100 },
      { ref: "RV1", control: "fine", part: "pot", kind: "range", value: 0, min: -1, max: 1 },
    ]);
  });

  it("sets a switch and a slider: sent to the engine, and seen by the sheet's widgets", async () => {
    const { s, sent } = session();
    const acts: string[] = [];
    unregister = registerLiveSession(s, (text) => acts.push(text));
    let changes = 0;
    const off = onLiveSetValues(s, () => changes++);
    expect(await liveAccess.setControl({ ref: "sw1", value: "on" })).toMatchObject({ ref: "SW1", value: "on" });
    expect(await liveAccess.setControl({ ref: "RV1", control: "wiper", value: 75 })).toMatchObject({ value: 75 });
    await flush();
    expect(sent).toEqual([["v.xsw1.vsw", 1], ["v.xrv1.vw", 75]]);
    expect(liveSetValues(s)).toEqual({ "v.xsw1.vsw": 1, "v.xrv1.vw": 75 });
    expect(changes).toBe(2);
    expect(acts).toEqual(["switched SW1 on", "set RV1 wiper to 75"]);
    off();
  });

  it("holds a push button for the asked time, then releases it", async () => {
    const { s, sent } = session();
    unregister = registerLiveSession(s);
    const done = liveAccess.setControl({ ref: "BTN1", pressMs: 30 });
    await flush();
    expect(sent).toEqual([["v.xbtn1.vb", 1]]);
    expect(await done).toMatchObject({ ref: "BTN1", value: "released" });
    await flush();
    expect(sent).toEqual([["v.xbtn1.vb", 1], ["v.xbtn1.vb", 0]]);
  });

  it("refuses what the run does not have, and a value a control does not take", async () => {
    const { s } = session();
    unregister = registerLiveSession(s);
    await expect(liveAccess.setControl({ ref: "R9", value: "on" })).rejects.toThrow(/R9 has nothing to set.*SW1, BTN1, RV1/);
    await expect(liveAccess.setControl({ ref: "RV1", value: 5 })).rejects.toThrow(/these controls: wiper, fine/);
    await expect(liveAccess.setControl({ ref: "RV1", control: "wiper", value: 500 })).rejects.toThrow(/from 0 to 100/);
    await expect(liveAccess.setControl({ ref: "SW1", value: 1 })).rejects.toThrow(/"on" or "off"/);
    await expect(liveAccess.setControl({ ref: "BTN1", value: "on" })).rejects.toThrow(/push button: give pressMs/);
    await expect(liveAccess.setControl({ ref: "SW1", pressMs: 50 })).rejects.toThrow(/switch: give value/);
    const idle = session("idle");
    unregister();
    unregister = registerLiveSession(idle.s);
    await expect(liveAccess.setControl({ ref: "SW1", value: "on" })).rejects.toThrow(/not running: start it first/);
  });

  it("read: the shown values by symbol, the time and the consoles' tails", async () => {
    const { s } = session();
    unregister = registerLiveSession(s);
    expect(await liveAccess.read()).toEqual({
      running: true, time: 2.5,
      values: [{ ref: "D1", part: "led", signal: "light", value: 0.01, average: 0.008 }, { ref: "VM1", part: "voltmeter", signal: "reading", value: 3.3, average: 3.2 }],
      consoles: [{ ref: "U2", tail: "hello\n\n[problem] reset\n", problems: 1 }],
    });
    expect((await liveAccess.read({ refs: ["vm1"] })).values.map((v) => v.ref)).toEqual(["VM1"]);
  });

  it("read without a run still has the consoles of the last one", async () => {
    const { s } = session("idle");
    unregister = registerLiveSession(s);
    expect(await liveAccess.read()).toMatchObject({ running: false, values: [], consoles: [{ ref: "U2" }] });
  });
});
