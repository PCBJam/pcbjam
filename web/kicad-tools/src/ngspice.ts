/**
 * ngspice, headless: one deck in, the asked vectors out.
 *
 * The engine is ngspice_service, the module the editor's simulator runs in a Worker (the same
 * ngspice build, the same XSPICE code models): loaded here under Node and driven through the
 * same entry points. Nothing of the live engine is used, so a deck that needs a code part (a
 * chip running firmware) does not run here.
 *
 * `pcbjam-tools ngspice <request.json> <out.json>`: the request is one JSON file, so a job
 * stages one file and the run reads nothing else from disk.
 */
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { moduleDir } from "./modules.ts";

export interface NgspiceRequest {
  /** The deck's lines, the title first. */
  deck: string[];
  /** Files the deck includes, at the absolute paths the deck names them by. */
  files?: Array<{ path: string; text: string }>;
  /** Commands after the run (meas, let): each one's lines are in `log`. */
  after?: string[];
  /** Vectors to return, by name. Left out: every vector of the run's plot. */
  vectors?: string[];
  /** Wall time for the run itself, ms. */
  timeoutMs?: number;
  /** A run that computed more rows than this is refused (the answer would not fit). */
  maxRows?: number;
}

export interface NgspiceVector {
  name: string;
  /** Real values, or complex ones as two lists. A value that is not finite is null. */
  real?: Array<number | null>;
  re?: Array<number | null>;
  im?: Array<number | null>;
}

export interface NgspiceResult {
  ok: boolean;
  /** How it ended when not ok: the deck was refused, the run failed, or it ran out of time. */
  ended?: "deck" | "run" | "timeout" | "rows";
  error?: string;
  plot?: string;
  rows?: number;
  vectors: NgspiceVector[];
  /** Vectors asked for that the run does not have. */
  missing: string[];
  /** ngspice's own lines, the last 300. */
  log: string[];
  ms: number;
}

interface VecInfo { found: boolean; length: number; real?: Float64Array; comp?: Float64Array }
interface List { length: number; [i: number]: string }
interface Service {
  init(): number;
  circ(lines: string[], files: Array<{ path: string; text: string }>): number;
  command(cmd: string): number;
  getVecInfo(name: string): VecInfo;
  curPlot(): string;
  allVecs(plot: string): List;
  running(): boolean;
}
type Factory = (opts: Record<string, unknown>) => Promise<Service>;

const LOG_LINES = 300;
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const finite = (xs: Iterable<number>): Array<number | null> => Array.from(xs, (x) => (Number.isFinite(x) ? x : null));

/**
 * ngspice's words for a run that did not finish. A warning it recovered from (a singular
 * matrix it then solved another way) is not one: those stay in the log.
 */
const FAILED = /simulation\(s\) aborted|timestep too small|there aren't any circuits loaded|fatal error/i;

export async function runNgspice(req: NgspiceRequest): Promise<NgspiceResult> {
  const started = Date.now();
  const log: string[] = [];
  const say = (text: string | null) => {
    if (!text) return;
    // "stdout " and "stderr " are the engine's own prefixes on every line.
    log.push(text.replace(/^std(out|err) /, ""));
    if (log.length > LOG_LINES * 2) log.splice(0, log.length - LOG_LINES);
  };
  const done = (r: Partial<NgspiceResult> & { ok: boolean }): NgspiceResult => ({ vectors: [], missing: [], ...r, log: log.slice(-LOG_LINES), ms: Date.now() - started });

  if (!Array.isArray(req.deck) || !req.deck.length) return done({ ok: false, ended: "deck", error: "The request has no deck." });
  const dir = await moduleDir("ngspice_service");
  const require = createRequire(import.meta.url);
  const factory = require(join(dir, "ngspice_service.js")) as Factory;
  const mod = await factory({
    locateFile: (f: string) => join(dir, f),
    ngspiceEmit: (kind: number, text: string | null) => { if (kind === 0) say(text); },
    print: say,
    printErr: say,
  });
  if (mod.init() !== 0) return done({ ok: false, ended: "deck", error: "ngspice did not start." });
  if (mod.circ(req.deck, req.files ?? []) !== 0) {
    await pause(20);
    return done({ ok: false, ended: "deck", error: "ngspice refused the deck." });
  }
  await pause(0);
  // A deck ngspice could not read is still "loaded", with its complaint in the log.
  const refused = log.find((l) => /^Error on line|: no such (?:model|subcircuit)|unknown subckt|could not find (?:a valid )?model|Error: circuit not parsed/i.test(l));
  if (refused) return done({ ok: false, ended: "deck", error: refused });

  // In ngspice's own thread, so that a run that never ends can be stopped and said so.
  const limit = Math.min(Math.max(req.timeoutMs ?? 20_000, 1_000), 120_000);
  mod.command("bg_run");
  const until = Date.now() + limit;
  await pause(20);
  while (mod.running()) {
    if (Date.now() > until) {
      mod.command("bg_halt");
      await pause(50);
      return done({ ok: false, ended: "timeout", error: `The run was stopped after ${Math.round(limit / 1000)} s.` });
    }
    await pause(10);
  }
  await pause(0);
  const failed = log.find((l) => FAILED.test(l));
  const plot = mod.curPlot();
  if (failed || !plot || plot === "const") return done({ ok: false, ended: "run", error: failed ?? "The run produced nothing." });

  for (const cmd of req.after ?? []) {
    mod.command(cmd);
    await pause(0);
  }

  const have: string[] = [];
  const list = mod.allVecs(plot);
  for (let i = 0; i < list.length; i++) have.push(list[i] as string);
  const asked = req.vectors ?? have;
  const vectors: NgspiceVector[] = [];
  const missing: string[] = [];
  let rows = 0;
  const maxRows = req.maxRows ?? 200_000;
  for (const name of asked) {
    const v = mod.getVecInfo(name);
    if (!v.found) { missing.push(name); continue; }
    rows = Math.max(rows, v.length);
    if (v.length > maxRows) return done({ ok: false, ended: "rows", plot, rows: v.length, error: `The run computed ${v.length} rows, more than ${maxRows}: a shorter time or a larger step.` });
    if (v.comp) {
      const re: number[] = [], im: number[] = [];
      for (let i = 0; i + 1 < v.comp.length; i += 2) { re.push(v.comp[i] as number); im.push(v.comp[i + 1] as number); }
      vectors.push({ name, re: finite(re), im: finite(im) });
    } else vectors.push({ name, real: finite(v.real ?? []) });
  }
  return done({ ok: true, plot, rows, vectors, missing });
}

/** `pcbjam-tools ngspice <request.json> <out.json>`: 0 with an answer (ok or not), 2 on a bad call. */
export async function ngspiceCommand(requestPath: string | undefined, outPath: string | undefined): Promise<number> {
  if (!requestPath || !outPath) {
    process.stderr.write("usage: pcbjam-tools ngspice <request.json> <out.json>\n");
    return 2;
  }
  const req = JSON.parse(await readFile(requestPath, "utf8")) as NgspiceRequest;
  const result = await runNgspice(req);
  await writeFile(outPath, JSON.stringify(result));
  // What ended the run, not ngspice's words: those name nets and parts, and this line is kept as the job's summary.
  process.stderr.write(`pcbjam-tools: ngspice ${result.ok ? `ok, ${result.rows} rows` : `ended: ${result.ended}`} (${result.ms} ms)\n`);
  return 0;
}
