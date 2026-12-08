import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Page, type Route } from '@playwright/test';
import { openSimulationMenu } from './overlay-menu';
import { clickByLabel, clickMenuBarItem, clickMenuItemByText, waitForRegistry, waitUntil } from '../e2e/utils/element-tracker';
import { parseSexpr, printSexpr, type SNode } from '../../web/pcbjam-shared/src/sexpr';
import { ESP32S3, mergedImage } from '../../web/standalone/src/wasm/test-utils/esp-images';

/**
 * A simulated Arduino board on its way to a real board: KiCad's ERC and Update PCB give the
 * same result before and after the board is given its firmware.
 *
 * Running a simulation writes nothing into the schematic. Picking a firmware for a board does:
 * its symbol gets the field PCBJam.SimSettings ("firmware=blink.hex"), one edit of the
 * schematic (web/standalone/src/wasm/chip-firmware.ts). This file makes sure that field
 * changes nothing else a user who goes on to make the board would get. KiCad copies a symbol's
 * fields onto its footprint, ours too: Update PCB lists "Update U1 fields." and puts the field
 * on the footprint, hidden. That is all it changes.
 *
 * Two parts:
 *
 *   - KiCad without a browser (output/kicad_tools.js), for each of the four boards: the
 *     schematic with the firmware written by the app's own writer (withFirmware) against the
 *     schematic as it was. ERC finds the very same problems, the netlist differs by the field
 *     only, and Update PCB places the board's own footprint with each pad on its net, on an
 *     empty board and on one that has the board already. On the second, its only action is
 *     U1's fields, and the footprint is the same one, unchanged but for the hidden field.
 *   - The browser, for the Uno R3: the same as the user does it. ERC, the firmware picked in
 *     the Simulation parts list, ERC again; the saved schematic differs by the field only.
 *     Then the PCB page: Update PCB from the schematic as it was, then from the schematic with
 *     the firmware.
 *
 * The schematics are the live-simulation boards' own (tests/fixtures/demo/live-sim): the
 * same circuit (a button on D2, LEDs on D8 and D13, a reset button) on KiCad's Uno R3, Uno R2,
 * Nano 2.x and Nano ESP32 symbols, each with the footprint its symbol names. The reference
 * backend serves those footprints (Module in web/backend/src/extract/extract-libs.ts), from
 * web/backend/.libs, which the part without a browser reads too.
 *
 * The browser's library is the test's own (the e2e build points VITE_SIM_LIBRARY_URL at
 * /e2e-sim-library): a board part for the symbol, with the setting that names its firmware.
 * Nothing runs, so no emulator is served. The test answers the firmware's upload, so nothing
 * is written into the fixture folder; the edits stay in the page.
 *
 * Update PCB in the browser reads the schematic staged next to the board in MEMFS: on the
 * demo's board the test writes the schematic there that the schematic page saved (as in
 * update-pcb-identical-footprints.spec.ts). The demo's own footprints stay on the board; the
 * test reads only the one of the Arduino board's symbol.
 */

const SCOPE = 'default';
const SNAPSHOT = '0123456789ab';
const SCRATCH = '/tmp/live-sim-board-pcb';
const FIXTURES = path.join(__dirname, '..', 'fixtures');
const KICAD_TOOLS = path.resolve(__dirname, '../../output/kicad_tools.js');
/** The reference backend's footprints (web/backend/src/extract/ensure-example-libs.ts). */
const MODULE_LIB = path.resolve(__dirname, '../../web/backend/.libs/Module');
/** The uuid of the Arduino board's symbol in each schematic. */
const BOARD_UUID = 'f0000000-1111-4000-8000-000000000001';
const SETTINGS = 'PCBJam.SimSettings';

type W = Window & {
  Module: { kicadSaveSchematic(p: string): void; kicadSaveBoard(p: string): void; kicadSimSymbols(): string };
  FS: {
    readFile(p: string, o: { encoding: 'utf8' }): string;
    writeFile(p: string, data: string): void;
    readdir(p: string): string[];
    mkdirTree(p: string): void;
    analyzePath(p: string): { exists: boolean };
  };
  __pcbjamOverlay?: {
    resolve(target: string): { rect: Rect } | null;
    onEditorEvent(cb: (e: EditorEvent) => void): () => void;
    openDialog(cls: string): { ptr: string } | null;
  };
  __editorEvents?: EditorEvent[];
};
type Rect = { x: number; y: number; width: number; height: number };
type EditorEvent = { type: string; kind?: string; errors?: number; warnings?: number };

// --- the boards ----------------------------------------------------------------

interface Board {
  title: string;
  file: string;
  symbol: string;
  footprint: string;
  /** The test library's part for the symbol: its chip and the file kind it takes. */
  part: { id: string; chip: string; ext: '.hex' | '.bin'; pins: Record<string, string> };
  firmware: { name: string; bytes: Buffer };
  /** The pads the circuit uses, by number, and the net each is on: the label or supply its pin is wired to. */
  nets: Record<string, string>;
}

const HEX_328 = fs.readFileSync(path.join(FIXTURES, 'sim-live', 'uno-demo', 'firmware.hex'));
const HEX_168 = fs.readFileSync(path.join(FIXTURES, 'sim-live', 'uno-demo', 'firmware-atmega168.hex'));
const UNO_PINS = { RESET: '3', P5V: '5', VSS: '6', D2: '17', D8: '23', D13: '28' };
const UNO_NETS = { '3': 'RST', '5': '+5V', '6': 'GND', '17': 'BTN', '23': 'LED', '28': 'BEAT' };

const UNO_R3: Board = {
  title: 'Uno R3', file: 'uno.kicad_sch', symbol: 'MCU_Module:Arduino_UNO_R3', footprint: 'Module:Arduino_UNO_R3',
  part: { id: 'e2e-uno-r3', chip: 'atmega328p', ext: '.hex', pins: UNO_PINS },
  firmware: { name: 'blink.hex', bytes: HEX_328 }, nets: UNO_NETS,
};

const BOARDS: Board[] = [
  UNO_R3,
  {
    title: 'Uno R2', file: 'uno-r2.kicad_sch', symbol: 'MCU_Module:Arduino_UNO_R2', footprint: 'Module:Arduino_UNO_R2',
    part: { id: 'e2e-uno-r2', chip: 'atmega328p', ext: '.hex', pins: UNO_PINS },
    firmware: { name: 'blink.hex', bytes: HEX_328 }, nets: UNO_NETS,
  },
  {
    title: 'Nano 2.x', file: 'nano-v2.kicad_sch', symbol: 'MCU_Module:Arduino_Nano_v2.x', footprint: 'Module:Arduino_Nano',
    part: { id: 'e2e-nano-v2', chip: 'atmega168', ext: '.hex', pins: { RESET: '3', P5V: '27', VSS: '4', D2: '5', D8: '11', D13: '16' } },
    firmware: { name: 'blink.hex', bytes: HEX_168 },
    nets: { '3': 'RST', '4': 'GND', '5': 'BTN', '11': 'LED', '16': 'BEAT', '27': '+5V' },
  },
  {
    title: 'Nano ESP32', file: 'nano-esp32.kicad_sch', symbol: 'MCU_Module:Arduino_Nano_ESP32', footprint: 'Module:Arduino_Nano',
    part: { id: 'e2e-nano-esp32', chip: 'esp32s3', ext: '.bin', pins: { RESET: '3', P5V: '27', VSS: '29', D2: '5', D8: '11', D13: '16' } },
    firmware: { name: 'blink.bin', bytes: Buffer.from(mergedImage({ chip: ESP32S3 })) },
    nets: { '3': 'RST', '5': 'BTN', '11': 'LED', '16': 'BEAT', '27': '+5V', '29': 'GND' },
  },
];

// --- KiCad's files, read as s-expressions ----------------------------------------------

const unquote = (atom: SNode | undefined) => (typeof atom === 'string' ? atom.replace(/^"(.*)"$/s, '$1') : '');
const isList = (n: SNode | undefined): n is SNode[] => Array.isArray(n);
const child = (n: SNode[], head: string) => n.find((c): c is SNode[] => isList(c) && c[0] === head);
const children = (n: SNode[], head: string) => n.filter((c): c is SNode[] => isList(c) && c[0] === head);

/** Our field, as a schematic or a board writes it (property "NAME" ...) or a netlist does (field|property (name "NAME") ...). */
function isSettings(n: SNode): boolean {
  if (!isList(n) || (n[0] !== 'property' && n[0] !== 'field')) return false;
  return unquote(n[1]) === SETTINGS || unquote(child(n, 'name')?.[1]) === SETTINGS;
}

/** `node` without our field anywhere in it, and how many there were. */
function withoutSettings(node: SNode): { node: SNode; removed: number } {
  if (!isList(node)) return { node, removed: 0 };
  let removed = 0;
  const kept: SNode[] = [];
  for (const c of node) {
    if (isSettings(c)) removed++;
    else {
      const inner = withoutSettings(c);
      removed += inner.removed;
      kept.push(inner.node);
    }
  }
  return { node: kept, removed };
}

/** The placed symbol (a top-level `symbol` of the sheet) with `uuid`. */
function placedSymbol(sheet: SNode[], uuid: string): SNode[] {
  const found = children(sheet, 'symbol').filter((s) => unquote(child(s, 'uuid')?.[1]) === uuid);
  expect(found, `one placed symbol ${uuid}`).toHaveLength(1);
  return found[0]!;
}

/** A field's text and whether KiCad draws it, by name. */
function fieldsOf(node: SNode[]): Record<string, { text: string; hidden: boolean }> {
  const fields: Record<string, { text: string; hidden: boolean }> = {};
  for (const p of children(node, 'property')) {
    const hide = child(p, 'hide') ?? child(child(p, 'effects') ?? [], 'hide');
    fields[unquote(p[1])] = { text: unquote(p[2]), hidden: !!hide && unquote(hide[1]) !== 'no' };
  }
  return fields;
}

interface Placed {
  /** The footprint as the board has it. */
  node: SNode[];
  lib: string;
  uuid: string;
  /** Pad number and its net ('' for none), in the footprint's order. */
  pads: [string, string][];
  fields: Record<string, { text: string; hidden: boolean }>;
}

/** The footprints of the Arduino board's symbol on a board (the ones whose path ends with its uuid). */
function boardFootprints(boardText: string): Placed[] {
  const board = parseSexpr(boardText)[0] as SNode[];
  return children(board, 'footprint')
    .filter((f) => unquote(child(f, 'path')?.[1]).endsWith(BOARD_UUID))
    .map((f) => ({
      node: f,
      lib: unquote(f[1]),
      uuid: unquote(child(f, 'uuid')?.[1]),
      pads: children(f, 'pad').map((p): [string, string] => {
        const net = child(p, 'net');
        return [unquote(p[1]), net ? unquote(net[net.length - 1]) : ''];
      }),
      fields: fieldsOf(f),
    }));
}

/** A net as a label names it: KiCad puts the sheet's path before a local label's name. */
const netName = (net: string) => net.replace(/^\//, '');

/** Each pad the circuit uses is on the net its pin is wired to. */
function expectNets(placed: Placed, board: Board): void {
  const pads = new Map(placed.pads);
  for (const [pad, net] of Object.entries(board.nets)) expect(netName(pads.get(pad) ?? ''), `pad ${pad}`).toBe(net);
}

// --- the test's library ----------------------------------------------------------

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex');

/** The snapshot's files: a board part for each board's symbol, with the setting that names its firmware. */
function libraryFiles(boards: Board[]): Record<string, string> {
  const index = { schema: 1, version: SNAPSHOT, parts: [] as unknown[], emulators: [] as unknown[] };
  const files: Record<string, string> = { 'current.json': JSON.stringify({ schema: 1, version: SNAPSHOT }) };
  for (const board of boards) {
    const { id, chip, ext, pins } = board.part;
    const avr = ext === '.hex';
    const fits = [{ symbol: board.symbol, pins }];
    const manifest = JSON.stringify({
      schema: 1, id, version: 1, title: `Test ${board.title}`, description: '', fits,
      pins: Object.keys(pins),
      settings: [{ name: 'firmware', label: 'Firmware file', default: `firmware${ext}`, accept: `^[A-Za-z0-9_.+-]+\\${ext}$` }],
      digital: { kind: 'emulator', emulator: avr ? 'avr8js' : 'esp32sim', chip, orderParam: 'IRR', pads: {} },
    });
    files[`${SNAPSHOT}/parts/${id}/part.json`] = manifest;
    index.parts.push({
      id, version: 1, title: `Test ${board.title}`, description: '', fits, pins: Object.keys(pins),
      code: true, emulator: avr ? 'avr8js' : 'esp32sim',
      files: [{ name: 'part.json', sha256: sha256(manifest), bytes: Buffer.byteLength(manifest) }],
    });
  }
  files[`${SNAPSHOT}/index.json`] = JSON.stringify(index);
  return files;
}

async function serveLibrary(page: Page, boards: Board[]): Promise<void> {
  const files = libraryFiles(boards);
  await page.route('**/e2e-sim-library/**', (route: Route) => {
    const rel = new URL(route.request().url()).pathname.replace(/^\/e2e-sim-library\//, '');
    const body = files[rel];
    return body === undefined
      ? route.fulfill({ status: 404, body: 'not found' })
      : route.fulfill({ status: 200, contentType: 'application/json', body });
  });
}

/** Answers the project's save of one file (the fixture folder stays as it is). Returns what was sent. */
async function takeSave(page: Page, name: string): Promise<Buffer[]> {
  const sent: Buffer[] = [];
  await page.route(`**/projects/demo/files/${name}*`, (route) => {
    const request = route.request();
    const cors = {
      'access-control-allow-origin': request.headers()['origin'] ?? '*',
      'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'PUT, OPTIONS',
      'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '*',
      'access-control-expose-headers': 'x-pcbjam-file-revision',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (request.method() !== 'PUT') return route.fulfill({ status: 404, headers: cors, body: 'not found' });
    sent.push(request.postDataBuffer() ?? Buffer.alloc(0));
    return route.fulfill({
      status: 200,
      headers: { ...cors, 'x-pcbjam-file-revision': String(sent.length) },
      contentType: 'application/json',
      body: JSON.stringify({ path: name, revision: sent.length }),
    });
  });
  return sent;
}

// --- the schematic page: ERC and the firmware ------------------------------------

async function bootEditor(page: Page, file: string, title: RegExp): Promise<void> {
  // ?overlayDemo=1: the overlay's handle, whose editor events say what ERC found
  await page.goto(`/${SCOPE}/projects/demo/${file}?overlayDemo=1`);
  await expect(page.locator('#canvas')).toBeVisible({ timeout: 180000 });
  await waitForRegistry(page, 150000);
  await expect.poll(() => page.title(), { timeout: 150000, intervals: [1000] }).toMatch(title);
  await page.waitForFunction(() => !!(window as unknown as W).__pcbjamOverlay, null, { timeout: 60000 });
  await expect(page.locator('div.absolute.inset-0.z-30')).toHaveCount(0, { timeout: 180000 });
}

const center = (r: Rect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

async function resolved(page: Page, target: string): Promise<Rect> {
  let rect: Rect | null = null;
  await expect
    .poll(async () => (rect = await page.evaluate((t) => (window as unknown as W).__pcbjamOverlay!.resolve(t)?.rect ?? null, target)), {
      timeout: 60000,
      message: `${target} resolves`,
    })
    .not.toBeNull();
  return rect!;
}

/** wx WASM runs posted follow-ups on the next input event: poll while nudging the mouse. */
async function pumpUntil<T>(page: Page, read: () => Promise<T>, message: string, timeout = 60000): Promise<void> {
  const canvas = (await page.locator('#canvas').boundingBox())!;
  const at = { x: canvas.x + canvas.width * 0.85, y: canvas.y + canvas.height * 0.85 };
  let probe = 0;
  await expect
    .poll(
      async () => {
        await page.mouse.move(at.x + (probe % 5) * 3, at.y + (probe % 3) * 3);
        probe++;
        return read();
      },
      { timeout, intervals: [500], message },
    )
    .toBeTruthy();
}

const dialogOpen = (page: Page, cls: string) => page.evaluate((c) => !!(window as unknown as W).__pcbjamOverlay!.openDialog(c), cls);
const lastErc = (page: Page) =>
  page.evaluate(() => ((window as unknown as W).__editorEvents ?? []).filter((e) => e.type === 'checkFinished' && e.kind === 'erc').pop() ?? null);

/** Runs ERC as the user does (its window, Run ERC, Close) and gives what it found. */
async function runErc(page: Page): Promise<{ errors: number; warnings: number }> {
  await page.evaluate(() => {
    const w = window as unknown as W;
    if (!w.__editorEvents) w.__pcbjamOverlay!.onEditorEvent((e) => w.__editorEvents!.push(e));
    w.__editorEvents = [];
  });
  const erc = await resolved(page, 'tool:eeschema.InspectionTool.runERC');
  await page.mouse.click(center(erc).x, center(erc).y);
  await pumpUntil(page, () => dialogOpen(page, 'DIALOG_ERC'), 'the ERC window opens');
  const run = await resolved(page, 'dialog:DIALOG_ERC/control:button:Run ERC');
  await page.mouse.click(center(run).x, center(run).y);
  await pumpUntil(page, () => lastErc(page), 'ERC reports what it found', 120000);
  const found = (await lastErc(page))!;
  // Close, again while the window is still there: a click can come before the window takes clicks
  await expect
    .poll(
      async () => {
        if (!(await dialogOpen(page, 'DIALOG_ERC'))) return true;
        const close = await resolved(page, 'dialog:DIALOG_ERC/control:button:Close');
        await page.mouse.click(center(close).x, center(close).y);
        return false;
      },
      { timeout: 60000, intervals: [1000], message: 'the ERC window closes' },
    )
    .toBe(true);
  return { errors: found.errors!, warnings: found.warnings! };
}

/** What the editor reports as a symbol's settings field: null when the symbol has none. */
function settingsField(page: Page, ref: string): Promise<string | null> {
  return page.evaluate((ref) => {
    const symbols = (JSON.parse((window as unknown as W).Module.kicadSimSymbols()) as { symbols: { ref: string; fields: Record<string, string> }[] }).symbols;
    return symbols.find((s) => s.ref === ref)?.fields['PCBJam.SimSettings'] ?? null;
  }, ref);
}

/** Picks the board's firmware on its line of the Simulation parts list, as the user does. */
async function pickFirmware(page: Page, board: Board): Promise<void> {
  const sent = await takeSave(page, board.firmware.name);
  await openSimulationMenu(page);
  await page.getByTestId('sim-parts-panel-toggle').click();
  await expect(page.getByTestId('sim-parts-panel')).toBeVisible();
  await page.getByTestId('overlay-menu-fab').click();
  await expect(page.getByTestId('overlay-menu-panel')).toHaveCount(0);
  await expect(page.getByTestId('sim-parts-panel')).toHaveAttribute('data-status', 'ready', { timeout: 30000 });
  await expect(page.locator('[data-testid="sim-part-row"][data-ref="U1"]')).toHaveAttribute('data-state', 'live');

  const line = page.locator('[data-testid="sim-part-firmware"][data-ref="U1"]');
  await expect(line).toHaveAttribute('data-name', `firmware${board.part.ext}`);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByTestId('sim-part-firmware-choose').click()]);
  await chooser.setFiles({ name: board.firmware.name, mimeType: 'application/octet-stream', buffer: board.firmware.bytes });
  await expect(line).toHaveAttribute('data-name', board.firmware.name, { timeout: 30000 });
  await expect(line).toHaveAttribute('data-busy', 'no');
  await expect(page.getByTestId('sim-part-firmware-error')).toHaveCount(0);
  expect(sent).toHaveLength(1);
  expect(await settingsField(page, 'U1')).toBe(`firmware=${board.firmware.name}`);

  // the list sits where the ERC window opens
  await page.getByTestId('sim-parts-panel-close').click();
  await expect(page.getByTestId('sim-parts-panel')).toHaveCount(0);
}

/** The schematic as the editor would save it. */
function schematicText(page: Page): Promise<string> {
  return page.evaluate((dir) => {
    const w = window as unknown as W;
    if (!w.FS.analyzePath(dir).exists) w.FS.mkdirTree(dir);
    w.Module.kicadSaveSchematic(`${dir}/board.kicad_sch`);
    return w.FS.readFile(`${dir}/board.kicad_sch`, { encoding: 'utf8' });
  }, SCRATCH);
}

// --- the PCB page: Update PCB --------------------------------------------------------

/** Puts a schematic where Update PCB reads it: the file staged next to the demo's board. */
async function stageSchematic(page: Page, text: string): Promise<void> {
  await page.evaluate((sch) => {
    const w = window as unknown as W;
    const root = '/home/kicad/documents/kicad';
    const hit = w.FS.readdir(root)
      .filter((d) => d !== '.' && d !== '..')
      .map((v) => `${root}/${v}/projects/demo/demo.kicad_sch`)
      .find((p) => w.FS.analyzePath(p).exists);
    if (!hit) throw new Error(`staged demo.kicad_sch not found under ${root}`);
    w.FS.writeFile(hit, sch);
  }, text);
}

type Shown = { typeName?: string; label?: string; name?: string; enabled?: boolean };
type Registry = { wxElementRegistry?: { findAll?: (o: { visible: boolean }) => Shown[] } };

/** Tools, Update PCB from Schematic, Update PCB, Close: as the user does. */
async function updatePcb(page: Page): Promise<void> {
  expect(await clickMenuBarItem(page, 'Tools'), 'the Tools menu opens').toBe(true);
  await clickMenuItemByText(page, 'Update PCB from Schematic');
  await waitUntil(
    page,
    () => {
      const visible = (window as unknown as Registry).wxElementRegistry?.findAll?.({ visible: true }) ?? [];
      return visible.some((e) => e.typeName === 'wxDialog') && visible.some((e) => /Changes to Be Applied/i.test(`${e.label ?? ''} ${e.name ?? ''}`));
    },
    'the Update PCB window',
    { timeout: 120000 },
  );
  expect(await clickByLabel(page, 'Update PCB', { visible: true, exact: true }), 'Update PCB').toBe(true);
  // KiCad turns the button off once the changes are on the board
  await waitUntil(
    page,
    () => {
      const visible = (window as unknown as Registry).wxElementRegistry?.findAll?.({ visible: true }) ?? [];
      return visible.some((e) => e.label === 'Update PCB' && /Button/.test(e.typeName ?? '') && e.enabled === false);
    },
    'Update PCB applied the changes',
    { timeout: 120000 },
  );
  expect(await clickByLabel(page, 'Close', { visible: true, exact: true }), 'Close').toBe(true);
}

/** The board as pcbnew would save it. */
function boardText(page: Page): Promise<string> {
  return page.evaluate((dir) => {
    const w = window as unknown as W;
    if (!w.FS.analyzePath(dir).exists) w.FS.mkdirTree(dir);
    w.Module.kicadSaveBoard(`${dir}/board.kicad_pcb`);
    return w.FS.readFile(`${dir}/board.kicad_pcb`, { encoding: 'utf8' });
  }, SCRATCH);
}

// --- KiCad without a browser ---------------------------------------------------------

/** Runs kicad_tools; `ok` are the exit codes that are no failure (ERC exits 1 when it finds anything). */
function kicadTools(args: string[], ok = [0]): void {
  const run = spawnSync(process.execPath, [KICAD_TOOLS, ...args], { encoding: 'utf8', timeout: 120000 });
  if (run.error) throw run.error;
  if (!ok.includes(run.status ?? -1)) throw new Error(`kicad_tools ${args[0]} exited ${run.status}: ${run.stderr.slice(-2000)}`);
}

/** What ERC finds on a schematic, one line per violation: rule, severity and the items it names. */
function erc(sch: string, out: string): string[] {
  kicadTools(['--erc', '--json', sch, out], [0, 1]);
  type Violation = { type: string; severity: string; items: { description: string; uuid: string }[] };
  const report = JSON.parse(fs.readFileSync(out, 'utf8')) as { sheets: { violations: Violation[] }[] };
  return report.sheets
    .flatMap((sheet) => sheet.violations)
    .map((v) => [v.type, v.severity, ...v.items.map((i) => `${i.description} @ ${i.uuid}`)].join(' | '))
    .sort();
}

/** The netlist KiCad hands to Update PCB, without its `design` part (the date and the file). */
function netlist(sch: string, out: string): SNode[] {
  kicadTools(['--netlist', sch, out]);
  return (parseSexpr(fs.readFileSync(out, 'utf8'))[0] as SNode[]).filter((c) => !(isList(c) && c[0] === 'design'));
}

type Report = { severity: string; text: string }[];

/** Update PCB from a netlist onto a copy of `board`: what it reports, and the board after. */
function updatePcbHeadless(board: string, net: string, footprints: string, out: string): { report: Report; board: string } {
  const answer = `${out}.json`;
  kicadTools(['--update-from-netlist', '--footprints', footprints, '--answer', answer, board, net, out]);
  return { report: (JSON.parse(fs.readFileSync(answer, 'utf8')) as { report: Report }).report, board: fs.readFileSync(out, 'utf8') };
}

const EMPTY_BOARD = '(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "10.0"))\n';

// --- the tests -----------------------------------------------------------------------

test.describe('live simulation: a board with its firmware, KiCad without a browser', () => {
  for (const board of BOARDS) test(`${board.title}: the firmware field changes neither ERC, the netlist nor the board but for itself`, () => {
    // Nothing here opens a page: once is enough, in the project `npm run test:web` and CI both run.
    test.skip(test.info().project.name !== 'web-firefox', 'runs once, in web-firefox');
    test.setTimeout(300000);
    // The app's own writer, loaded here: it needs the web packages, which CI installs after it
    // lists the tests (tools/lint-ci-coverage.ts loads every spec file). require(), as import()
    // takes Node's ESM loader, which cannot read the shared package.
    const { withFirmware } = require('../../web/standalone/src/wasm/chip-firmware') as typeof import('../../web/standalone/src/wasm/chip-firmware');
    const dir = test.info().outputPath('kicad');
    fs.mkdirSync(dir, { recursive: true });

    // The footprint, from the reference backend's libraries, where --footprints looks for it.
    const [nick, name] = board.footprint.split(':') as [string, string];
    const source = path.join(MODULE_LIB, `${name}.kicad_mod`);
    expect(fs.existsSync(source), `${source}: the reference backend provisions it (ensure-example-libs)`).toBe(true);
    const footprints = path.join(dir, 'footprints');
    fs.mkdirSync(path.join(footprints, `${nick}.pretty`), { recursive: true });
    fs.copyFileSync(source, path.join(footprints, `${nick}.pretty`, `${name}.kicad_mod`));

    // The schematic as it is, and with the firmware as the app writes it.
    const sheet = parseSexpr(fs.readFileSync(path.join(FIXTURES, 'demo', 'live-sim', board.file), 'utf8'))[0] as SNode[];
    const symbol = placedSymbol(sheet, BOARD_UUID);
    const given = parseSexpr(withFirmware(printSexpr(symbol), board.firmware.name))[0] as SNode[];
    expect(fieldsOf(given)[SETTINGS]?.text).toBe(`firmware=${board.firmware.name}`);
    const back = withoutSettings(given);
    expect(back.removed, 'one field added').toBe(1);
    expect(printSexpr(back.node), 'the symbol is as it was but for the field').toBe(printSexpr(symbol));
    const plain = printSexpr(sheet);
    const edited = printSexpr(sheet.map((c) => (c === symbol ? given : c)));

    // One file, written twice: KiCad names the schematic's file on the board.
    const sch = path.join(dir, 'board.kicad_sch');
    fs.writeFileSync(sch, plain);
    const ercBefore = erc(sch, path.join(dir, 'erc-plain.json'));
    const netPlain = path.join(dir, 'plain.net');
    const plainNetlist = netlist(sch, netPlain);
    fs.writeFileSync(sch, edited);
    const ercAfter = erc(sch, path.join(dir, 'erc-edited.json'));
    const netEdited = path.join(dir, 'edited.net');
    const editedNetlist = netlist(sch, netEdited);

    expect(ercBefore.length, 'ERC looked at the circuit').toBeGreaterThan(0);
    expect(ercAfter, 'ERC finds the very same with the firmware').toEqual(ercBefore);

    const trimmed = withoutSettings(editedNetlist);
    expect(trimmed.removed, 'the netlist carries the field').toBeGreaterThan(0);
    expect(printSexpr(trimmed.node), 'the netlist is the same but for the field').toBe(printSexpr(plainNetlist));

    const empty = path.join(dir, 'empty.kicad_pcb');
    fs.writeFileSync(empty, EMPTY_BOARD);

    // A user who picks the firmware before the first Update PCB: the board is placed as without it.
    const fresh = updatePcbHeadless(empty, netEdited, footprints, path.join(dir, 'fresh.kicad_pcb'));
    expect(fresh.report.filter((r) => r.severity === 'error' && /\bU1\b/.test(r.text)), 'no error about the board').toEqual([]);
    const [placedFresh, ...moreFresh] = boardFootprints(fresh.board);
    expect(moreFresh, 'one footprint for the board').toHaveLength(0);
    expect(placedFresh!.lib, "the symbol's own footprint").toBe(board.footprint);
    expect(placedFresh!.fields['Reference']?.text).toBe('U1');
    expectNets(placedFresh!, board);
    expect(placedFresh!.fields[SETTINGS], 'the field is copied, and not drawn').toEqual({ text: `firmware=${board.firmware.name}`, hidden: true });

    // A user who placed the board before: Update PCB again, with the firmware.
    const first = updatePcbHeadless(empty, netPlain, footprints, path.join(dir, 'first.kicad_pcb'));
    const [placed, ...more] = boardFootprints(first.board);
    expect(more, 'one footprint for the board').toHaveLength(0);
    expect(placed!.lib, "the symbol's own footprint").toBe(board.footprint);
    expectNets(placed!, board);
    expect(placed!.fields[SETTINGS]).toBeUndefined();

    const firstBoard = path.join(dir, 'first.kicad_pcb');
    const again = updatePcbHeadless(firstBoard, netEdited, footprints, path.join(dir, 'again.kicad_pcb'));
    expect(again.report.filter((r) => r.severity === 'action').map((r) => r.text), "Update PCB's only change").toEqual(['Updated U1 fields.']);
    const [updated, ...moreUpdated] = boardFootprints(again.board);
    expect(moreUpdated, 'still one footprint for the board').toHaveLength(0);
    expect(updated!.uuid, 'the same footprint').toBe(placed!.uuid);
    expect(updated!.fields[SETTINGS], 'the field is copied, and not drawn').toEqual({ text: `firmware=${board.firmware.name}`, hidden: true });
    const rest = withoutSettings(updated!.node);
    expect(rest.removed).toBe(1);
    expect(printSexpr(rest.node), 'the footprint is as it was but for the field').toBe(printSexpr(placed!.node));
  });
});

test.describe('live simulation: a board with its firmware goes through ERC and Update PCB as before', () => {
  test(`${UNO_R3.title}: picking the firmware changes neither ERC nor the board but for the field`, async ({ page }) => {
    test.setTimeout(600000);
    const board = UNO_R3;
    await serveLibrary(page, [board]);

    // The schematic page: ERC, the firmware, ERC again.
    await bootEditor(page, `live-sim/${board.file}`, /Schematic Editor/i);
    expect(await settingsField(page, 'U1'), 'the board has no settings yet').toBeNull();
    const plain = await schematicText(page);
    const before = await runErc(page);
    await pickFirmware(page, board);
    const after = await runErc(page);
    test.info().annotations.push({ type: 'ERC', description: `before ${JSON.stringify(before)}, after ${JSON.stringify(after)}` });
    expect(after, 'ERC finds the same with the firmware picked').toEqual(before);
    const withFirmware = await schematicText(page);
    const savedBefore = parseSexpr(plain)[0] as SNode[];
    const savedAfter = parseSexpr(withFirmware)[0] as SNode[];
    expect(fieldsOf(placedSymbol(savedAfter, BOARD_UUID))[SETTINGS]?.text).toBe(`firmware=${board.firmware.name}`);
    const back = withoutSettings(savedAfter);
    expect(back.removed, 'one field added').toBe(1);
    expect(printSexpr(back.node), 'the saved schematic is as it was but for the field').toBe(printSexpr(savedBefore));

    // The PCB page: Update PCB from each.
    await bootEditor(page, 'demo.kicad_pcb', /PCB Editor/i);
    expect(boardFootprints(await boardText(page)), 'the board is not on the demo board yet').toEqual([]);

    await stageSchematic(page, plain);
    await updatePcb(page);
    let placed: Placed[] = [];
    await expect.poll(async () => (placed = boardFootprints(await boardText(page))).length, { message: 'Update PCB put the board on the PCB', timeout: 60000 }).toBe(1);
    const first = placed[0]!;
    expect(first.lib, "the symbol's own footprint").toBe(board.footprint);
    expect(first.fields['Reference']?.text).toBe('U1');
    expectNets(first, board);
    expect(first.fields[SETTINGS], 'no settings on the board before').toBeUndefined();

    await stageSchematic(page, withFirmware);
    await updatePcb(page);
    const now = boardFootprints(await boardText(page));
    expect(now, 'still one footprint for the board').toHaveLength(1);
    const second = now[0]!;
    expect(second.uuid, 'the same footprint').toBe(first.uuid);
    // KiCad copies a symbol's fields to its footprint, ours too, hidden (board_netlist_updater.cpp),
    // as it does with any field a user adds. Nothing else changes, but where the footprint is:
    // KiCad gives a footprint the first Update PCB adds to the mouse, to be put down with a
    // click, and the test's next clicks do that. (Without a browser the place is compared too.)
    expect(second.fields[SETTINGS], 'the field is copied, and not drawn').toEqual({ text: `firmware=${board.firmware.name}`, hidden: true });
    const unplaced = (n: SNode) => printSexpr((n as SNode[]).filter((c) => !(isList(c) && c[0] === 'at')));
    expect(unplaced(withoutSettings(second.node).node), 'the footprint is as it was but for the field').toBe(unplaced(first.node));
  });
});
