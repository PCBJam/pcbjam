import path from "node:path";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

/**
 * A board stored in an older KiCad format, opened in a collab room.
 *
 * The seed rewrites every item in the editor's form, but the room kept the
 * file's header: the old `(version …)` and the pre-10 net table over tracks
 * that name their net the new way. Most drift reports on production were this
 * mix (private docs: standalone-hardening/0010-prod-drift-triage.md).
 *
 * The header upgrade (shared `upgradeLayoutFormatToY`, run by drift-detect)
 * makes the room's header the editor's. Driven here through the real KiCad
 * WASM and the production connect + attach pair.
 */

type FS = {
  mkdirTree(p: string): void;
  writeFile(p: string, d: string): void;
  readFile(p: string, o: { encoding: "utf8" }): string;
};
type Mod = Record<string, (...a: never[]) => unknown>;

const BOOT_TIMEOUT = 150000;
const BUNDLE = path.resolve(__dirname, "../apps/kicad/collab-bundle-v2.js");
const SEG = "88888888-0000-0000-0000-0000000000a1";

// KiCad 9: the header version, the net table, a track naming its net by number.
const KICAD9_BOARD = `(kicad_pcb
\t(version 20241229)
\t(generator "pcbnew")
\t(generator_version "9.0")
\t(general (thickness 1.6))
\t(paper "A4")
\t(layers
\t\t(0 "F.Cu" signal)
\t\t(2 "B.Cu" signal)
\t\t(25 "Edge.Cuts" user)
\t)
\t(setup)
\t(net 0 "")
\t(net 1 "GND")
\t(segment (start 50.8 50.8) (end 101.6 50.8) (width 0.2) (layer "F.Cu") (net 1) (uuid "${SEG}"))
)
`;

async function bootOpen(page: Page, text: string, name: string): Promise<void> {
  await page.goto("/kicad/pcbnew-collab.html");
  await expect(page.locator("#canvas")).toBeVisible({ timeout: BOOT_TIMEOUT });
  await page.waitForFunction(() => !!window.wxElementRegistry, null, { timeout: BOOT_TIMEOUT });
  await page.waitForFunction(
    (fns) => {
      const m = (window as unknown as { Module?: Mod }).Module;
      return !!m && fns.every((f) => typeof m[f] === "function");
    },
    ["kicadOpenFile", "kicadCollabSnapshotItems", "kicadCollabApplyItems", "kicadSaveBoard", "kicadCollabBusy"],
    { timeout: BOOT_TIMEOUT },
  );
  await page.waitForFunction(
    () =>
      !!window.wxElementRegistry &&
      window.wxElementRegistry
        .findAll({ visible: true })
        .some((e) => /Frame$/.test(e.typeName) || (e.name || "").endsWith("Frame")),
    null,
    { timeout: BOOT_TIMEOUT },
  );
  await page.evaluate(
    ({ text, name }) => {
      const w = window as unknown as { FS: FS; Module: { kicadOpenFile(p: string): unknown } };
      try {
        w.FS.mkdirTree("/home/kicad/documents");
      } catch {
        /* exists */
      }
      const p = `/home/kicad/documents/${name}.kicad_pcb`;
      w.FS.writeFile(p, text);
      w.Module.kicadOpenFile(p);
    },
    { text, name },
  );
  await expect.poll(() => page.title(), { timeout: 30000 }).toMatch(new RegExp(name, "i"));
  await page.addScriptTag({ path: BUNDLE });
}

const idle = (page: Page) =>
  page.waitForFunction(
    () => !(window as unknown as { Module: { kicadCollabBusy(): boolean } }).Module.kicadCollabBusy(),
    null,
    { timeout: 15000 },
  );

type V2 = {
  start(m: unknown, win: unknown, o: unknown): Promise<void>;
  renderActiveDoc(): string;
  driftReport(f: string, p: string): { updated: string[]; layoutChanged: boolean } | null;
  upgradeFormat(f: string, p: string): boolean;
};
const v2 = <T>(page: Page, fn: (k: V2) => T | Promise<T>): Promise<T> =>
  page.evaluate(
    (src) => {
      const w = window as unknown as { KicadCollabV2: V2 };
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      return new Function("k", `return (${src})(k)`)(w.KicadCollabV2) as never;
    },
    fn.toString(),
  ) as Promise<T>;

const modelText = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const w = window as unknown as { FS: FS; Module: Mod };
    const out = "/home/kicad/documents/_dump.kicad_pcb";
    (w.Module.kicadSaveBoard as (p: string) => unknown)(out);
    return w.FS.readFile(out, { encoding: "utf8" });
  });

test("a KiCad 9 board's room header is upgraded to the editor's format, and still opens", async ({ page, context }) => {
  test.setTimeout(BOOT_TIMEOUT * 3);
  const name = `fmt-${Date.now()}`;
  await bootOpen(page, KICAD9_BOARD, name);
  await page.evaluate(
    async (o) => {
      const w = window as unknown as { KicadCollabV2: V2; Module: unknown };
      await w.KicadCollabV2.start(w.Module, window, o);
    },
    { room: name, seedText: KICAD9_BOARD },
  );
  await idle(page);

  // The mix this fix is about: the old header and net table over a track in the new form.
  const before = await v2(page, (k) => k.renderActiveDoc());
  expect(before).toContain("(version 20241229)");
  expect(before).toMatch(/\(net 1 "GND"\)/);
  expect(before).toMatch(/\(segment[^]*\(net "GND"\)/);
  const reported = await v2(page, (k) => k.driftReport("kicadSaveBoard", "/home/kicad/documents/_drift.kicad_pcb"));
  expect(reported).toMatchObject({ updated: [], layoutChanged: true });

  expect(await v2(page, (k) => k.upgradeFormat("kicadSaveBoard", "/home/kicad/documents/_fmt.kicad_pcb"))).toBe(true);

  // The room now says what the editor saves: nothing left to report, nothing left to upgrade.
  expect(await v2(page, (k) => k.driftReport("kicadSaveBoard", "/home/kicad/documents/_drift.kicad_pcb"))).toBeNull();
  expect(await v2(page, (k) => k.upgradeFormat("kicadSaveBoard", "/home/kicad/documents/_fmt.kicad_pcb"))).toBe(false);
  const after = await v2(page, (k) => k.renderActiveDoc());
  const editorVersion = /\(version (\d+)\)/.exec(await modelText(page))![1];
  expect(Number(editorVersion)).toBeGreaterThan(20241229);
  expect(after).toContain(`(version ${editorVersion})`);
  expect(after).not.toMatch(/\(net \d+ "/);
  expect(after).toMatch(/\(segment[^]*\(net "GND"\)/);

  // The file rebuilt from the room opens in a fresh editor with the track still on GND.
  const second = await context.newPage();
  await bootOpen(second, after, `${name}-reopen`);
  const reopened = await modelText(second);
  expect(reopened).toMatch(/\(segment[^]*\(net "GND"\)/);
  expect(reopened).toContain(SEG);
});
