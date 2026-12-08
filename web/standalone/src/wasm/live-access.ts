/**
 * The live simulation, for somebody who is not the toolbar button or a widget on the sheet:
 * a plugin (`pcbjam.simulation.*`, ai-chat 0031 §4.4).
 *
 * The editor owns one live session (components/WasmTool.tsx). It registers it here, and the
 * plugin host reads and drives it through this file: whether it runs and what the run left
 * out, the controls a person can change, the values the sheet shows.
 *
 * The values a person set are kept here as well, so that the widgets on the sheet
 * (components/LiveLayer.tsx) and a plugin see and change the same ones: a switch a plugin
 * flips shows flipped.
 */
import { leftOutSentence, type DeckInput, type PreparedRun } from "@pcbjam/shared/sim-library";
import { createInputSender } from "./live-overlay";
import type { LiveReport, LiveSession, LiveSessionState } from "./live-session";

// ── what a person (or a plugin) set, per run ───────────────────────────────────────────────

export type SetValues = Readonly<Record<string, number>>;

interface Store {
  run: PreparedRun | null;
  values: SetValues;
  listeners: Set<() => void>;
  send: (vector: string, value: number) => void;
}
const stores = new WeakMap<LiveSession, Store>();
const NOTHING: SetValues = Object.freeze({});

function storeOf(session: LiveSession, onProblem?: (text: string) => void): Store {
  let store = stores.get(session);
  if (!store) {
    store = { run: null, values: NOTHING, listeners: new Set(), send: createInputSender((vector, value) => session.engine.setInput(vector, value), onProblem) };
    stores.set(session, store);
  }
  // A new run starts with its parts' own values.
  if (store.run !== session.run) {
    store.run = session.run;
    store.values = NOTHING;
  }
  return store;
}

/** The values set in the session's run, by the engine's name of each input. */
export function liveSetValues(session: LiveSession): SetValues {
  return storeOf(session).values;
}

export function onLiveSetValues(session: LiveSession, listener: () => void): () => void {
  const store = storeOf(session);
  store.listeners.add(listener);
  return () => store.listeners.delete(listener);
}

/** Set one input: kept for everybody who shows it, and sent to the engine. */
export function setLiveInput(session: LiveSession, vector: string, value: number, onProblem?: (text: string) => void): void {
  const store = storeOf(session, onProblem);
  if (store.values[vector] !== value) {
    store.values = { ...store.values, [vector]: value };
    for (const listener of [...store.listeners]) listener();
  }
  store.send(vector, value);
}

// ── the session the editor has ─────────────────────────────────────────────────────────────

interface Registered {
  session: LiveSession;
  /** Told of what a plugin did, in words for the person. */
  onAct?: (text: string) => void;
}
let registered: Registered | null = null;

/** The editor's live session, while there is one. Returns the way to take it away again. */
export function registerLiveSession(session: LiveSession, onAct?: (text: string) => void): () => void {
  const mine: Registered = { session, ...(onAct ? { onAct } : {}) };
  registered = mine;
  return () => {
    if (registered === mine) registered = null;
  };
}

export class LiveAccessError extends Error {}

function current(): Registered {
  if (!registered) throw new LiveAccessError("This editor has no live simulation (it needs an open schematic, and a simulation library set up for this site).");
  return registered;
}

// ── what a plugin gets ─────────────────────────────────────────────────────────────────────

export interface LiveStatus {
  state: LiveSessionState;
  outcome?: LiveReport["outcome"];
  problem?: string;
  leftOut: Array<{ ref: string; why: string }>;
  power: Array<{ net: string; volts: number }>;
  notes: string[];
}

export interface LiveControl {
  ref: string;
  control: string;
  part: string;
  kind: "momentary" | "toggle" | "range";
  value: number | "on" | "off" | "released" | "held";
  min?: number;
  max?: number;
}

export interface LiveReading {
  running: boolean;
  time?: number;
  values: Array<{ ref: string; part: string; signal: string; value: number; average: number }>;
  consoles: Array<{ ref: string; tail: string; problems: number }>;
  problem?: string;
}

/** How much of a chip's console a reading carries. */
export const CONSOLE_TAIL_CHARS = 2000;
export const PRESS_MAX_MS = 5000;
export const SETTLE_MAX_MS = 2000;

function statusOf(session: LiveSession): LiveStatus {
  const report = session.report;
  const run = session.run;
  return {
    state: session.state,
    ...(report ? { outcome: report.outcome } : {}),
    ...(report?.problem ? { problem: report.problem } : {}),
    leftOut: (report?.leftOut ?? []).map((l) => ({ ref: l.ref, why: leftOutSentence(l) })),
    power: (run?.power.byName ?? []).map((s) => ({ net: s.net, volts: s.volts })),
    notes: [
      ...(run?.power.noVolts ?? []).map((net) => `The supply wire ${net} has no source and its name states no voltage: it gets nothing.`),
      ...(run?.power.noPower ?? []).map((p) => `${p.ref} does nothing: nothing is connected to its supply pin${p.pins.length > 1 ? "s" : ""} ${p.pins.join(", ")}.`),
      ...(run?.notes ?? []),
    ],
  };
}

function controlOf(session: LiveSession, input: DeckInput, held = false): LiveControl {
  const spec = input.input;
  const now = liveSetValues(session)[input.vector] ?? input.initial;
  const base = { ref: input.ref, control: spec.name, part: input.partId, kind: spec.type };
  if (spec.type === "toggle") return { ...base, value: now === spec.on ? "on" : "off" };
  if (spec.type === "momentary") return { ...base, value: held || now === spec.held ? "held" : "released" };
  return { ...base, value: now, min: spec.min, max: spec.max };
}

const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new LiveAccessError("Cancelled."));
    const timer = setTimeout(done, ms);
    function done(): void {
      signal?.removeEventListener("abort", stop);
      resolve();
    }
    function stop(): void {
      clearTimeout(timer);
      reject(new LiveAccessError("Cancelled."));
    }
    signal?.addEventListener("abort", stop, { once: true });
  });

function runningRun(session: LiveSession): PreparedRun {
  if (session.state !== "running" || !session.run) throw new LiveAccessError("The live simulation is not running: start it first.");
  return session.run;
}

/** The plugin host's `simulation` option (plugin-platform, package-host.ts). */
export const liveAccess = {
  async status(): Promise<LiveStatus> {
    return statusOf(current().session);
  },

  async start(): Promise<LiveStatus> {
    const { session, onAct } = current();
    if (session.state === "idle") {
      onAct?.("started the live simulation");
      await session.play();
    }
    return statusOf(session);
  },

  async stop(): Promise<LiveStatus> {
    const { session, onAct } = current();
    if (session.state !== "idle") {
      onAct?.("stopped the live simulation");
      await session.stop();
    }
    return statusOf(session);
  },

  async controls(): Promise<LiveControl[]> {
    const { session } = current();
    return (session.run?.inputs ?? []).map((input) => controlOf(session, input));
  },

  async setControl(request: { ref: string; control?: string; value?: number | "on" | "off"; pressMs?: number }, signal?: AbortSignal): Promise<LiveControl> {
    const { session, onAct } = current();
    const run = runningRun(session);
    const ofRef = run.inputs.filter((i) => i.ref.toLowerCase() === request.ref.trim().toLowerCase());
    if (!ofRef.length) {
      const refs = [...new Set(run.inputs.map((i) => i.ref))];
      throw new LiveAccessError(`${request.ref} has nothing to set in this run.${refs.length ? ` Symbols with a control: ${refs.join(", ")}.` : " This circuit has no controls."}`);
    }
    const named = request.control === undefined ? ofRef : ofRef.filter((i) => i.input.name.toLowerCase() === request.control!.trim().toLowerCase());
    if (named.length !== 1) throw new LiveAccessError(`${ofRef[0]!.ref} has these controls: ${ofRef.map((i) => i.input.name).join(", ")}. Name one.`);
    const input = named[0]!;
    const spec = input.input;
    const set = (value: number): void => setLiveInput(session, input.vector, value);

    if (spec.type === "momentary") {
      if (request.pressMs === undefined) throw new LiveAccessError(`${input.ref} ${spec.name} is a push button: give pressMs (how long it is held).`);
      const ms = Math.min(Math.max(request.pressMs, 20), PRESS_MAX_MS);
      onAct?.(`pressed ${input.ref}${ofRef.length > 1 ? ` ${spec.name}` : ""} for ${ms} ms`);
      set(spec.held);
      try {
        await pause(ms, signal);
      } finally {
        set(spec.released);
      }
      return controlOf(session, input);
    }
    if (request.value === undefined) throw new LiveAccessError(`${input.ref} ${spec.name} is a ${spec.type === "toggle" ? 'switch: give value "on" or "off"' : `slider: give a value from ${spec.min} to ${spec.max}`}.`);
    if (spec.type === "toggle") {
      if (request.value !== "on" && request.value !== "off") throw new LiveAccessError(`${input.ref} ${spec.name} is a switch: its value is "on" or "off".`);
      set(request.value === "on" ? spec.on : spec.off);
      onAct?.(`switched ${input.ref}${ofRef.length > 1 ? ` ${spec.name}` : ""} ${request.value}`);
    } else {
      if (typeof request.value !== "number" || request.value < Math.min(spec.min, spec.max) || request.value > Math.max(spec.min, spec.max))
        throw new LiveAccessError(`${input.ref} ${spec.name} takes a number from ${spec.min} to ${spec.max}.`);
      set(request.value);
      onAct?.(`set ${input.ref}${ofRef.length > 1 ? ` ${spec.name}` : ""} to ${request.value}`);
    }
    return controlOf(session, input);
  },

  async read(request: { refs?: string[]; settleMs?: number } = {}, signal?: AbortSignal): Promise<LiveReading> {
    const { session } = current();
    if (request.settleMs) await pause(Math.min(request.settleMs, SETTLE_MAX_MS), signal);
    const wanted = request.refs?.length ? new Set(request.refs.map((r) => r.trim().toLowerCase())) : null;
    const want = (ref: string): boolean => !wanted || wanted.has(ref.toLowerCase());
    const consoles = session.console.chips.filter((c) => want(c.ref)).map((chip) => ({
      ref: chip.ref,
      tail: session.console.entries(chip.name).map((e) => (e.kind === "out" ? e.text : e.kind === "in" ? "" : `\n[${e.kind}] ${e.text}\n`)).join("").slice(-CONSOLE_TAIL_CHARS),
      problems: session.console.problems(chip.name),
    }));
    const run = session.run;
    if (session.state !== "running" || !run) return { running: false, values: [], consoles, ...(session.report?.problem ? { problem: session.report.problem } : {}) };
    // A fresh look, not the last one a widget happened to ask for.
    const frame = (await session.engine.frame()) ?? session.lastFrame;
    if (!frame) return { running: true, values: [], consoles };
    const index = new Map(frame.names.map((name, i) => [name.toLowerCase(), i]));
    const values = run.signals.filter((s) => want(s.ref)).flatMap((s) => {
      const i = index.get(s.vector.toLowerCase());
      return i === undefined ? [] : [{ ref: s.ref, part: s.partId, signal: s.name, value: frame.latest[i]!, average: frame.avg[i]! }];
    });
    return { running: frame.running, time: frame.t, values, consoles, ...(frame.problem ? { problem: frame.problem } : {}) };
  },
};
