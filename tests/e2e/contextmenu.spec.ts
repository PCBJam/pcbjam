// Context-menu (DoPopupMenu) e2e — right-click pops a DOM popup, items route
// wxEVT_MENU back to the handler, and outside-click/Escape cancels.
import { test, expect, tryLoadApp, getCanvasBox } from './utils/fixtures';
import { findRenderedByType, clickMenuItem, clickByLabel, shotPath } from './utils/element-tracker';

async function rightClickCanvasCentre(page: import('@playwright/test').Page) {
  const box = await getCanvasBox(page);
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  await page.mouse.click(x, y, { button: 'right' });
  return { x, y };
}

async function popupItemCount(page: import('@playwright/test').Page): Promise<number> {
  const items = await findRenderedByType(page, 'menuitem', { parentId: 'popupmenu' });
  return items.length;
}

async function popupLabels(page: import('@playwright/test').Page): Promise<string[]> {
  const items = await findRenderedByType(page, 'menuitem', { parentId: 'popupmenu' });
  return items.map((i) => i.label);
}

/** The app's log lines that start with `prefix`, in the order they came. */
function logged(testLogger: { consoleLogs: string[] }, prefix: string): string[] {
  const mark = `[CTXMENU_EVENT] ${prefix}`;
  return testLogger.consoleLogs
    .filter((l) => l.includes(mark))
    .map((l) => l.slice(l.indexOf(mark) + '[CTXMENU_EVENT] '.length).trim());
}

// What the app reports of wx's books (see contextmenu_test.cpp): `current` is the popup menu
// wx takes to be open (this menu, another one, none), `invoking` the window the menu routes
// its commands to. Both must hold while a command runs and be gone once PopupMenu() is back:
// the menu is usually deleted right after, and every window's destructor reads `current`.
const OPEN = 'current=this invoking=frame';
const FORGOTTEN = 'current=null invoking=null';

test.describe('DOM-port context menu', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/standalone/contextmenu/contextmenu_test.html');
    expect(await tryLoadApp(page, 30000), 'context-menu app should load').toBe(true);
    await expect
      .poll(() => true, { timeout: 1000 })
      .toBe(true);
  });

  test('right-click opens the menu with the expected items', async ({ page, testLogger }) => {
    await rightClickCanvasCentre(page);

    // The popup builds its rows + registers them in a requestAnimationFrame.
    await expect.poll(() => popupItemCount(page), {
      timeout: 8000,
      message: 'context menu items should register',
    }).toBeGreaterThanOrEqual(4); // Cut, Snap to grid, Paste, More (separators excluded)

    const items = await findRenderedByType(page, 'menuitem', { parentId: 'popupmenu' });
    const labels = items.map((i) => i.label);
    expect(labels).toContain('Cut');
    expect(labels).toContain('Snap to grid');
    expect(labels).toContain('More');

    // The disabled "Paste" item registers but is not enabled.
    const paste = items.find((i) => i.label === 'Paste');
    expect(paste, 'Paste should be present').toBeTruthy();
    expect(paste!.enabled, 'Paste should be disabled').toBe(false);

    await page.screenshot({ path: shotPath(page, 'contextmenu-01-open.png'), fullPage: true });

    expect(testLogger.errors.filter((e) => !e.includes('favicon'))).toHaveLength(0);
  });

  test('choosing an item routes wxEVT_MENU to the handler', async ({ page, testLogger }) => {
    await rightClickCanvasCentre(page);
    await expect.poll(() => popupItemCount(page), { timeout: 8000 }).toBeGreaterThanOrEqual(4);

    expect(await clickMenuItem(page, 'Cut'), 'Cut should be clickable').toBe(true);

    await expect.poll(
      () => testLogger.consoleLogs.some((l) => l.includes('[CTXMENU_EVENT] Cut chosen')),
      { timeout: 8000, message: 'the Cut handler should fire' },
    ).toBe(true);

    // The popup is dismissed after a choice.
    await expect.poll(() => popupItemCount(page), { timeout: 4000 }).toBe(0);
  });

  test('a checkable item toggles and reports its new state', async ({ page, testLogger }) => {
    await rightClickCanvasCentre(page);
    await expect.poll(() => popupItemCount(page), { timeout: 8000 }).toBeGreaterThanOrEqual(4);

    expect(await clickMenuItem(page, 'Snap to grid')).toBe(true);
    await expect.poll(
      () => testLogger.consoleLogs.some((l) => l.includes('[CTXMENU_EVENT] Snap to grid ON')),
      { timeout: 8000, message: 'the check item should toggle ON' },
    ).toBe(true);
  });

  test('Escape cancels without firing a command', async ({ page, testLogger }) => {
    await rightClickCanvasCentre(page);
    await expect.poll(() => popupItemCount(page), { timeout: 8000 }).toBeGreaterThanOrEqual(4);

    const before = testLogger.consoleLogs.filter((l) => l.includes('chosen')).length;
    await page.keyboard.press('Escape');

    await expect.poll(() => popupItemCount(page), {
      timeout: 4000,
      message: 'Escape should dismiss the popup',
    }).toBe(0);

    const after = testLogger.consoleLogs.filter((l) => l.includes('chosen')).length;
    expect(after, 'no command should fire on cancel').toBe(before);
  });

  test('wx holds the menu while its command runs and forgets it when PopupMenu is back', async ({ page, testLogger }) => {
    await rightClickCanvasCentre(page);
    await expect.poll(() => popupItemCount(page), { timeout: 8000 }).toBeGreaterThanOrEqual(4);
    expect(await clickMenuItem(page, 'Cut')).toBe(true);

    await expect
      .poll(() => logged(testLogger, 'Cut chosen'), { timeout: 8000 })
      .toEqual([`Cut chosen (${OPEN})`]);
    await expect
      .poll(() => logged(testLogger, 'popup returned'), { timeout: 8000 })
      .toEqual([`popup returned: ${FORGOTTEN}`]);
  });

  test('wx forgets a menu that was dismissed', async ({ page, testLogger }) => {
    await rightClickCanvasCentre(page);
    await expect.poll(() => popupItemCount(page), { timeout: 8000 }).toBeGreaterThanOrEqual(4);
    await page.keyboard.press('Escape');

    await expect
      .poll(() => logged(testLogger, 'popup returned'), { timeout: 8000 })
      .toEqual([`popup returned: ${FORGOTTEN}`]);
    expect(logged(testLogger, 'Cut chosen')).toEqual([]);
  });

  test('a second menu keeps its window when the first call comes back under it', async ({ page, testLogger }) => {
    // The app opens one menu and, while that call is parked, a second one from an entry of its
    // own. The second replaces the first on the page, and the first call returns with the
    // second menu open: it must give up its own menu only.
    expect(await clickByLabel(page, 'Two menus')).toBe(true);
    await expect
      .poll(() => logged(testLogger, 'first returned'), { timeout: 8000 })
      .toEqual([`first returned: current=other invoking=null, second: ${OPEN}`]);
    await expect.poll(() => popupLabels(page), { timeout: 8000 }).toEqual(['Second item']);

    expect(await clickMenuItem(page, 'Second item')).toBe(true);
    await expect
      .poll(() => logged(testLogger, 'Second item chosen'), { timeout: 8000 })
      .toEqual([`Second item chosen (${OPEN})`]);
    await expect
      .poll(() => logged(testLogger, 'second returned'), { timeout: 8000 })
      .toEqual([`second returned: ${FORGOTTEN}`]);
    expect(logged(testLogger, 'First item chosen')).toEqual([]);
    await expect.poll(() => popupItemCount(page), { timeout: 4000 }).toBe(0);
  });

  test('a menu object opened again while its first call is parked keeps its window', async ({ page, testLogger }) => {
    // The same wxMenu in both calls (KiCad keeps some menus and pops them up again). The first
    // call comes back while the menu is open a second time: nothing may be taken from it, or
    // the pick below reaches no window.
    expect(await clickByLabel(page, 'Same menu twice')).toBe(true);
    await expect
      .poll(() => logged(testLogger, 'first returned'), { timeout: 8000 })
      .toEqual([`first returned: ${OPEN}, second: ${OPEN}`]);
    await expect.poll(() => popupLabels(page), { timeout: 8000 }).toEqual(['First item']);

    expect(await clickMenuItem(page, 'First item')).toBe(true);
    await expect
      .poll(() => logged(testLogger, 'First item chosen'), { timeout: 8000 })
      .toEqual([`First item chosen (${OPEN})`]);
    await expect
      .poll(() => logged(testLogger, 'second returned'), { timeout: 8000 })
      .toEqual([`second returned: ${FORGOTTEN}`]);
    await expect.poll(() => popupItemCount(page), { timeout: 4000 }).toBe(0);
  });
});
