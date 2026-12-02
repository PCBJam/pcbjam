import { test, expect } from '@playwright/test';

/**
 * The editor starts with its toolbar icons, whichever of its two downloads ends first.
 *
 * KiCad reads its icons once, at its start, from one archive (images.tar.gz). The shell's boot
 * downloads it beside the engine and writes it into the engine's file system in preRun. With
 * the engine in the browser's cache, the engine used to be ready first: it started without the
 * archive, KiCad showed an error box, and every toolbar button was a question mark until the
 * next reload. The start of a compiled engine now waits for the archive
 * (web/standalone/src/wasm/icon-gate.ts).
 *
 * A test starts with an empty cache, where the archive always arrives first. So this one holds
 * the archive's answer until the page says that the engine is compiled: the order the fault
 * needed, made on purpose and without a sleep.
 */

/** Scope segment for the demo project (the reference backend serves it for any). */
const SCOPE = 'default';
/** Where the boot writes the archive (RESOURCE_PATH in web/standalone/src/wasm/constants.ts). */
const ARCHIVE = '/workspace/build-wasm/sysroot/share/kicad/resources/images.tar.gz';

type BootWindow = Window & {
  __engineCompiled?: boolean;
  FS?: { analyzePath(path: string): { exists: boolean } };
};

test('a compiled engine does not start before the icon archive has arrived', async ({ page }) => {
  test.setTimeout(300_000);

  // The page says when the engine's wasm is compiled. Only the shell's boot compiles wasm on
  // the page itself (the other engines run in workers). The result is passed on as it is, and
  // so is a failure.
  await page.addInitScript(() => {
    const w = window as Window & { __engineCompiled?: boolean };
    const mark = <T>(made: Promise<T>): Promise<T> =>
      made.then((result) => {
        w.__engineCompiled = true;
        return result;
      });
    const streaming = WebAssembly.instantiateStreaming;
    WebAssembly.instantiateStreaming = (source, imports) => mark(streaming(source, imports));
    const buffered = WebAssembly.instantiate as (
      bytes: BufferSource,
      imports?: WebAssembly.Imports,
    ) => Promise<WebAssembly.WebAssemblyInstantiatedSource>;
    (WebAssembly as { instantiate: unknown }).instantiate = (bytes: BufferSource, imports?: WebAssembly.Imports) =>
      mark(buffered(bytes, imports));
  });

  // The archive's answer waits until the test lets it go.
  let letGo!: () => void;
  const held = new Promise<void>((resolve) => (letGo = resolve));
  let asked = 0;
  await page.route('**/images.tar.gz', async (route) => {
    asked += 1;
    await held;
    await route.continue();
  });

  await page.goto(`/${SCOPE}/projects/demo/demo.kicad_sch`);

  // The engine is compiled, and the archive has not arrived.
  await expect
    .poll(() => page.evaluate(() => (window as BootWindow).__engineCompiled === true), {
      message: 'the engine never finished compiling',
      timeout: 180_000,
    })
    .toBe(true);
  expect(asked, 'the boot asked for the icon archive').toBeGreaterThan(0);
  // preRun makes the canvas and then writes the archive: an engine that had started would
  // have its canvas by now.
  await expect(page.locator('#canvas')).toHaveCount(0);

  letGo();
  await expect(page.locator('#canvas')).toBeVisible({ timeout: 120_000 });
  await expect
    .poll(() => page.title(), { message: 'the schematic never opened', timeout: 120_000, intervals: [1000] })
    .toMatch(/^demo\b.*Schematic Editor/i);
  // The archive is where KiCad looks for it.
  expect(
    await page.evaluate((path) => (window as BootWindow).FS?.analyzePath(path).exists === true, ARCHIVE),
    'images.tar.gz is in the engine file system',
  ).toBe(true);
});
