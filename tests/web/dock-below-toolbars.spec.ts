import { test, expect, type Browser, type Locator, type Page } from '@playwright/test';
import { openOverlayMenu } from './overlay-menu';

// Two shared pages (one per editor), each a serial chain: the steps build on each other's
// state (a panel docked, then widened, then floated) and each editor boots once.
test.describe.configure({ mode: 'serial' });

/**
 * Docked panels below the top toolbars (overlay-system 0009, part A).
 *
 * In the schematic and the PCB editor the editor keeps the whole window and lays an empty
 * placeholder pane into its own layout for each docked side (kicadSetDockRoom). The top
 * toolbars and the message panel keep the window's width, so docking a panel hides no
 * toolbar button. The shell draws the panel on the placeholder.
 *
 * Every check compares with the placeholder's measured rectangle (kicadDockRoomState), not
 * with the drawing area's edge: side toolbars and KiCad's own panes lie between the two.
 */

const SCOPE = 'default';
const FRONTEND_URL = process.env.WEB_APP_URL ?? 'http://localhost:3048';

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface DockRoomPane {
  name: string;
  layer: number;
  shown: boolean;
  rect: Box | null;
}

interface DockRoomState {
  ok: boolean;
  left: Box | null;
  right: Box | null;
  /** Times the editor split a layer of its panes to make room (the PCB editor, once). */
  splits: number;
  panes: DockRoomPane[];
}

/** The engine's view: both placeholders and every pane, in px from #canvas's corner. */
async function dockRoom(page: Page): Promise<DockRoomState> {
  return page.evaluate(() => {
    const mod = (window as unknown as { Module?: { kicadDockRoomState?: () => string } }).Module;
    return JSON.parse(mod?.kicadDockRoomState?.() ?? '{"ok":false,"left":null,"right":null,"splits":0,"panes":[]}');
  });
}

/** A rectangle the engine reports, in page px. */
async function toPage(page: Page, rect: Box): Promise<Box> {
  const origin = await page.locator('#canvas').boundingBox();
  if (!origin) throw new Error('#canvas has no box');
  return { x: origin.x + rect.x, y: origin.y + rect.y, width: rect.width, height: rect.height };
}

async function paneRect(page: Page, name: string): Promise<Box | null> {
  const pane = (await dockRoom(page)).panes.find((p) => p.name === name);
  return pane?.rect ?? null;
}

async function boxOf(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('no box');
  return box;
}

const overlap = (a: Box, b: Box): Box | null => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
};

/** A toolbar tool by the first line of its tooltip, in page px. */
async function toolByTip(page: Page, tip: string): Promise<{ x: number; y: number } | null> {
  return page.evaluate((tip) => {
    const registry = (window as unknown as { wxElementRegistry?: { findAllRendered?: (o: object) => Array<{ tooltip?: string; centerX: number; centerY: number }> } }).wxElementRegistry;
    const tool = registry?.findAllRendered?.({ elementType: 'tool' }).find((e) => (e.tooltip ?? '').split('\n')[0].trim() === tip);
    return tool ? { x: tool.centerX, y: tool.centerY } : null;
  }, tip as string);
}

/** How many tools of the top toolbars are painted (a tool that is cut off is not). */
async function topToolCount(page: Page, toolbarsBottom: number): Promise<number> {
  return page.evaluate((bottom) => {
    const registry = (window as unknown as { wxElementRegistry?: { findAllRendered?: (o: object) => Array<{ centerY: number }> } }).wxElementRegistry;
    return (registry?.findAllRendered?.({ elementType: 'tool' }) ?? []).filter((e) => e.centerY < bottom).length;
  }, toolbarsBottom);
}

async function boot(browser: Browser, file: string, title: RegExp): Promise<Page> {
  const page = await browser.newPage({ baseURL: FRONTEND_URL, viewport: { width: 1440, height: 900 } });
  await page.goto(`/${SCOPE}/projects/demo/${file}`);
  await waitForEditor(page, title);
  return page;
}

async function waitForEditor(page: Page, title: RegExp) {
  await expect(page.locator('#canvas')).toBeVisible({ timeout: 180000 });
  await expect.poll(() => page.title(), { timeout: 120000, intervals: [1000] }).toMatch(title);
  // Boot and library overlays gone: geometry can be trusted.
  await expect(page.locator('div.inset-0.z-30')).toHaveCount(0, { timeout: 180000 });
  // The boot asked the editor and it said yes (spacer mode).
  await expect.poll(async () => (await dockRoom(page)).ok, { timeout: 30000 }).toBe(true);
}

async function openComments(page: Page) {
  await openOverlayMenu(page);
  await page.getByTestId('comment-panel-toggle').click();
  await expect(page.getByTestId('comments-panel')).toBeVisible();
}

async function dockComments(page: Page, to: 'left' | 'right' | 'float') {
  await page.getByTestId('comments-panel').getByTestId('panel-dock').click();
  await page.getByTestId(to === 'float' ? 'panel-float' : `panel-dock-${to}`).click();
}

/**
 * The docked panel lies exactly on the placeholder of `side`. The placeholder is read anew
 * with every look: the editor may lay itself out once more after the change that led here
 * (a toolbar getting its arrow), and the panel follows.
 */
async function expectOnPlaceholder(page: Page, side: 'left' | 'right') {
  await expect.poll(async () => (await dockRoom(page))[side] !== null, { timeout: 15000 }).toBe(true);
  let placeholder!: Box;
  await expect
    .poll(async () => {
      placeholder = await toPage(page, (await dockRoom(page))[side]!);
      const panel = await boxOf(page.getByTestId('comments-panel'));
      return (['x', 'y', 'width', 'height'] as const).every((k) => Math.abs(panel[k] - placeholder[k]) <= 1);
    }, { timeout: 15000, message: `the panel lies on the ${side} placeholder` })
    .toBe(true);
  return placeholder;
}

test.describe('schematic editor', () => {
  let page: Page;
  /** The drawing area before anything was docked. */
  let drawBefore: Box;
  let tools: number;
  let toolbarBottom: number;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(420_000); // cold load: wasm download + compile
    page = await boot(browser, 'demo.kicad_sch', /demo . Schematic Editor/i);
  });

  test.afterAll(async () => {
    await page?.close();
  });

  test('a panel docked right sits on the placeholder, below a top toolbar that keeps every button', async () => {
    const vp = page.viewportSize()!;
    const toolbar = (await paneRect(page, 'TopMainToolbar'))!;
    toolbarBottom = (await toPage(page, toolbar)).y + toolbar.height;
    drawBefore = (await paneRect(page, 'DrawFrame'))!;
    tools = await topToolCount(page, toolbarBottom);
    expect(tools, 'top toolbar tools on screen').toBeGreaterThan(20);

    await openComments(page);
    await dockComments(page, 'right');
    const placeholder = await expectOnPlaceholder(page, 'right');

    // The editor kept the whole window: its box is not narrowed, the bars span it.
    expect((await boxOf(page.locator('[data-wx-viewport]'))).width).toBe(vp.width);
    expect((await paneRect(page, 'TopMainToolbar'))!.width).toBe(toolbar.width);
    expect((await paneRect(page, 'MsgPanel'))!.width).toBe(toolbar.width);
    expect(await topToolCount(page, toolbarBottom), 'no top toolbar tool was cut off').toBe(tools);

    // Below the toolbar, above the message panel; the drawing area ends before it.
    const msg = await toPage(page, (await paneRect(page, 'MsgPanel'))!);
    expect(placeholder.y).toBeGreaterThanOrEqual(toolbarBottom);
    expect(placeholder.y + placeholder.height).toBeLessThanOrEqual(msg.y + 1);
    expect(placeholder.width).toBe(360);
    expect(placeholder.x + placeholder.width).toBe(vp.width);
    const draw = await toPage(page, (await paneRect(page, 'DrawFrame'))!);
    expect(draw.x + draw.width).toBeLessThanOrEqual(placeholder.x);
  });

  test('a KiCad dialog that reaches over the docked panel shows on top and takes the clicks there', async () => {
    const tool = await toolByTip(page, 'Schematic Setup...');
    expect(tool, 'the Schematic Setup tool').not.toBeNull();
    await page.mouse.click(tool!.x, tool!.y);

    const dialog = page.locator('#window-container > .window.toplevel').filter({ visible: true });
    await expect(dialog).toHaveCount(1, { timeout: 30000 });
    const panel = await boxOf(page.getByTestId('comments-panel'));
    const dialogBox = await boxOf(dialog);
    const covered = overlap(panel, dialogBox);
    expect(covered, 'the dialog reaches over the docked side at this window size').not.toBeNull();

    // Over the docked side, a point of the dialog goes to wx (its drawn surface falls through
    // to #canvas, its own controls are DOM); the rest of the panel stays the panel's.
    const at = (x: number, y: number) =>
      page.evaluate(([x, y]) => {
        const el = document.elementFromPoint(x, y);
        return { inPanel: !!el?.closest('[data-testid="comments-panel"], [data-dock-surface]'), id: el?.id ?? '' };
      }, [x, y] as const);
    const inside = await at(covered!.x + covered!.width / 2, covered!.y + covered!.height / 2);
    expect(inside.inPanel, 'the docked panel gives way under the dialog').toBe(false);
    const free = panel.y + panel.height - 20 > dialogBox.y + dialogBox.height
      ? await at(panel.x + panel.width - 20, panel.y + panel.height - 20)
      : await at(panel.x + panel.width - 20, panel.y + 20);
    expect(free.inPanel, 'the panel keeps the part no dialog covers').toBe(true);

    // The dialog's own Cancel button lies over the docked side: a click on it closes the dialog.
    const cancel = dialog.locator('button', { hasText: /^Cancel$/ });
    const cancelBox = await boxOf(cancel);
    expect(overlap(cancelBox, panel), 'Cancel is over the docked side').not.toBeNull();
    await cancel.click();
    await expect(dialog).toHaveCount(0, { timeout: 15000 });
    await expect.poll(() => page.getByTestId('comments-panel').evaluate((el) => (el as HTMLElement).style.clipPath)).toBe('');
  });

  test('dragging the inner edge widens the side, and the editor follows', async () => {
    const edge = await boxOf(page.getByTestId('dock-edge-right'));
    const startX = edge.x + edge.width / 2;
    const y = edge.y + edge.height / 2;
    await page.mouse.move(startX, y);
    await page.mouse.down();
    await page.mouse.move(startX - 100, y, { steps: 10 });
    await page.mouse.up();

    await expect.poll(async () => (await dockRoom(page)).right?.width, { timeout: 15000 }).toBe(460);
    await expectOnPlaceholder(page, 'right');
    expect(await topToolCount(page, toolbarBottom), 'still no top toolbar tool cut off').toBe(tools);
  });

  test('on a narrow window the session menu and its child menu open inside the window', async () => {
    // In a 900 px window the docked side takes the right half, and the session button, at
    // the drawing area's corner, is left of the window's middle. A menu opening left from
    // there (as from the window's corner) has no room for a child menu on its far side.
    await page.setViewportSize({ width: 900, height: 900 });
    await expectOnPlaceholder(page, 'right');
    const inside = async (testId: string) => {
      const box = await boxOf(page.getByTestId(testId));
      return box.x >= 0 && box.x + box.width <= 900;
    };

    await openOverlayMenu(page);
    expect(await inside('overlay-menu-panel'), 'the menu is inside the window').toBe(true);
    await page.getByTestId('overlay-menu-sub-panels').click();
    await expect(page.getByTestId('overlay-menu-sub-panels-panel')).toBeVisible();
    expect(await inside('overlay-menu-sub-panels-panel'), 'the child menu is inside the window').toBe(true);

    // Beside the menu (there is room on one side), not over it.
    const menu = await boxOf(page.getByTestId('overlay-menu-panel'));
    const child = await boxOf(page.getByTestId('overlay-menu-sub-panels-panel'));
    expect(child.x + child.width <= menu.x || child.x >= menu.x + menu.width, 'the child menu is beside the menu').toBe(true);

    await page.getByTestId('overlay-menu-fab').click();
    await expect(page.getByTestId('overlay-menu-panel')).toHaveCount(0);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expectOnPlaceholder(page, 'right');
  });

  test('floating the panel again gives the drawing area back', async () => {
    await dockComments(page, 'float');
    await expect.poll(async () => (await dockRoom(page)).right, { timeout: 15000 }).toBeNull();
    await expect.poll(async () => (await paneRect(page, 'DrawFrame'))?.width, { timeout: 15000 }).toBe(drawBefore.width);
  });
});

test.describe('PCB editor', () => {
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(420_000);
    page = await boot(browser, 'demo.kicad_pcb', /demo . PCB Editor/i);
  });

  test.afterAll(async () => {
    await page?.close();
  });

  test('a panel docked left sits under both toolbar rows, and KiCad\'s Properties pane opens beside it', async () => {
    await openComments(page);
    await dockComments(page, 'left');
    const placeholder = await expectOnPlaceholder(page, 'left');

    const aux = await toPage(page, (await paneRect(page, 'TopAuxToolbar'))!);
    expect(aux.width, 'the second toolbar row spans the window').toBe(page.viewportSize()!.width - 1);
    expect(placeholder.y, 'right under the second toolbar row').toBe(aux.y + aux.height);
    expect(placeholder.x).toBe(0);

    // KiCad keeps its Properties pane in the layer the placeholder needed (it is split, see
    // dock_room.h): the pane opens between the placeholder and the drawing area.
    const tool = await toolByTip(page, 'Properties');
    expect(tool, 'the Properties tool').not.toBeNull();
    await page.mouse.click(tool!.x, tool!.y);
    await expect.poll(async () => (await paneRect(page, 'PropertiesManager')) !== null, { timeout: 15000 }).toBe(true);
    const properties = await toPage(page, (await paneRect(page, 'PropertiesManager'))!);
    expect(properties.x, 'Properties starts after the docked side').toBeGreaterThanOrEqual(placeholder.x + placeholder.width);
    await expectOnPlaceholder(page, 'left');

    // The pane pushed KiCad's left toolbar (and the tool) to the right: look it up again.
    const moved = await toolByTip(page, 'Properties');
    expect(moved!.x, 'the left toolbar moved past the Properties pane').toBeGreaterThan(properties.x + properties.width);
    await page.mouse.click(moved!.x, moved!.y);
    await expect.poll(async () => paneRect(page, 'PropertiesManager'), { timeout: 15000 }).toBeNull();
  });

  test('a cold boot with the panel docked puts it on the placeholder', async () => {
    // the docking and the open panel are kept in this browser's storage
    await page.evaluate(() => {
      window.onbeforeunload = null;
    });
    await page.reload();
    await waitForEditor(page, /demo . PCB Editor/i);
    await expect(page.getByTestId('comments-panel')).toBeVisible({ timeout: 30000 });
    await expectOnPlaceholder(page, 'left');
  });

  test('Hide UI gives the docked side the whole height, and showing the UI puts it back', async () => {
    const vp = page.viewportSize()!;
    const before = (await dockRoom(page)).left!;
    await page.keyboard.press('Control+\\');
    await expect.poll(async () => (await dockRoom(page)).left?.y, { timeout: 15000 }).toBe(0);
    expect((await dockRoom(page)).left!.height).toBeGreaterThanOrEqual(vp.height - 2);
    await expectOnPlaceholder(page, 'left');

    await page.keyboard.press('Control+\\');
    await expect.poll(async () => (await dockRoom(page)).left, { timeout: 15000 }).toEqual(before);
    await expectOnPlaceholder(page, 'left');
  });

  test('the session button sits inside the drawing area\'s top right corner', async () => {
    const draw = await toPage(page, (await paneRect(page, 'DrawFrame'))!);
    await expect
      .poll(async () => {
        const fab = await boxOf(page.getByTestId('overlay-menu-fab'));
        return Math.abs(draw.x + draw.width - 12 - (fab.x + fab.width)) <= 2 && Math.abs(draw.y + 12 - fab.y) <= 2;
      }, { timeout: 15000 })
      .toBe(true);
  });

  test('the view-only layout counts no fault in the placeholder and keeps it through a toolbar rebuild', async () => {
    type Layout = { ok: boolean; faults: string[]; idleRepairs: number; themeApplies: number; repairFailed: boolean };
    const layout = () =>
      page.evaluate(() => JSON.parse((window as unknown as { Module: { kicadViewerLayoutState: () => string } }).Module.kicadViewerLayoutState()) as Layout);
    expect(await page.evaluate(() => (window as unknown as { Module: { kicadSetViewerLayout: () => unknown } }).Module.kicadSetViewerLayout())).toBe(true);
    await expect.poll(async () => (await layout()).ok, { timeout: 15000 }).toBe(true);
    const placeholder = (await dockRoom(page)).left;
    expect(placeholder).not.toBeNull();

    // A theme change rebuilds KiCad's toolbars while the layout is on.
    await page.evaluate(() => (window as unknown as { Module: { kicadSetColorTheme: (t: string) => unknown } }).Module.kicadSetColorTheme('dark'));
    await expect.poll(async () => (await layout()).themeApplies, { timeout: 15000 }).toBeGreaterThanOrEqual(1);
    const after = await layout();
    expect(after.faults).toEqual([]);
    expect(after.repairFailed).toBe(false);
    expect(after.idleRepairs, 'the idle check never had to repair the layout').toBe(0);
    expect((await dockRoom(page)).left).toEqual(placeholder);
    await expectOnPlaceholder(page, 'left');
  });
});

test.describe('PCB editor, with a pane moved outside the toolbars', () => {
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(420_000);
    page = await boot(browser, 'demo.kicad_pcb', /demo . PCB Editor/i);
  });

  test.afterAll(async () => {
    await page?.close();
  });

  test('the pane keeps the width it was dragged to when the first panel docks', async () => {
    // What a person does who drags the Appearance pane to the window's left edge and then
    // drags the pane's edge: a layer outside the toolbars, in a dock 437 px wide.
    const moved = await page.evaluate(() => {
      const mod = (window as unknown as { Module: { kicadDockRoomTestOuterPane: (name: string, width: number) => string } }).Module;
      return JSON.parse(mod.kicadDockRoomTestOuterPane('LayersManager', 437)) as { ok: boolean };
    });
    expect(moved.ok).toBe(true);

    const pane = async () => (await dockRoom(page)).panes.find((p) => p.name === 'LayersManager')!;
    await expect.poll(async () => (await pane()).rect?.x, { timeout: 15000, message: 'the pane is at the left edge' }).toBeLessThan(10);
    const before = await pane();
    // the pane fills its dock, less its own border
    expect(before.rect!.width).toBeGreaterThan(425);
    expect(before.rect!.width).toBeLessThanOrEqual(437);
    const splits = (await dockRoom(page)).splits;

    // The first docked side splits the toolbars' layer: all that is outside moves one layer out.
    await openComments(page);
    await dockComments(page, 'right');
    await expectOnPlaceholder(page, 'right');

    const after = await pane();
    expect((await dockRoom(page)).splits, 'the layer was split').toBe(splits + 1);
    expect(after.layer, 'the pane moved one layer out').toBe(before.layer + 1);
    expect(after.rect!.width, 'the pane kept its width').toBe(before.rect!.width);
    expect(after.rect!.x).toBe(before.rect!.x);
  });
});
