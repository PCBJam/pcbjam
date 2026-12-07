import { test, expect, type Page } from '@playwright/test';

/**
 * A browser without JSPI (Safari before 27, older Chrome and Firefox). The
 * editor is a -sJSPI build: its glue runs `new WebAssembly.Suspending(...)`
 * at startup, which threw "undefined is not a constructor" in production
 * (Safari 26.5) and left the user on the loading screen until a generic
 * 90 s timeout. The device preflight must stop the boot with a reason the
 * user can act on, before any editor bundle is fetched.
 *
 * JSPI is masked with an init script; everything else is the real browser.
 * Cheap like mobile-mode-gate.spec.ts: only the "Try anyway" and the control
 * case reach the editor bundle, and neither waits for the editor to boot.
 */

const FILE = '/default/projects/demo/demo.kicad_pcb';
const JSPI_REASON = 'This browser is missing a feature the editor needs';
const DIALOG_TITLE = "This device can't run the editor";

async function maskJspi(page: Page): Promise<void> {
  await page.addInitScript(() => {
    delete (WebAssembly as { Suspending?: unknown }).Suspending;
  });
}

/** Every tool glue or wasm request (the runtime is served same-origin under /wasm/). */
function trackEditorBundle(page: Page): string[] {
  const paths: string[] = [];
  page.on('request', (r) => {
    const { pathname } = new URL(r.url());
    if (pathname.startsWith('/wasm/') && /\.(js|wasm)$/.test(pathname)) paths.push(pathname);
  });
  return paths;
}

test.describe('preflight: a browser without JSPI', () => {
  test('a project file is blocked before the editor bundle loads', async ({ page }) => {
    await maskJspi(page);
    const bundle = trackEditorBundle(page);
    await page.goto(FILE);

    await expect(page.getByText(DIALOG_TITLE)).toBeVisible();
    await expect(page.getByText(JSPI_REASON)).toBeVisible();
    await expect(page.getByText(/Safari 27, Firefox 153/)).toBeVisible();
    // The gate renders INSTEAD of the editor: nothing of it mounted or fetched.
    await expect(page.locator('#canvas')).toHaveCount(0);
    expect(bundle).toEqual([]);
  });

  test('"Try anyway" boots the editor, which then dies on the missing JSPI (the production error)', async ({ page }) => {
    await maskJspi(page);
    const bundle = trackEditorBundle(page);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(FILE);

    await page.getByRole('button', { name: 'Try anyway' }).click();
    await expect(page.getByText(DIALOG_TITLE)).toHaveCount(0);
    // The override is honored: the glue loads and throws exactly what Safari 26.5 threw.
    await expect.poll(() => bundle.some((p) => /\/kicad_editor\.js$/.test(p)), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => errors.join('\n'), { timeout: 60_000 }).toMatch(/Suspending/);
  });

  test('a tool started from the home page is blocked too', async ({ page }) => {
    await maskJspi(page);
    const bundle = trackEditorBundle(page);
    await page.goto('/');

    await page.getByRole('button', { name: 'PCB Calculator' }).click();
    await expect(page.getByText(DIALOG_TITLE)).toBeVisible();
    await expect(page.getByText(JSPI_REASON)).toBeVisible();
    await expect(page.locator('#canvas')).toHaveCount(0);
    expect(bundle).toEqual([]);
  });

  test('control: a browser with JSPI is not blocked', async ({ page }) => {
    const bundle = trackEditorBundle(page);
    await page.goto(FILE);

    // The boot has started (glue requested), and no JSPI reason was shown.
    await expect.poll(() => bundle.some((p) => /\/kicad_editor\.js$/.test(p)), { timeout: 60_000 }).toBe(true);
    await expect(page.getByText(JSPI_REASON)).toHaveCount(0);
  });
});
