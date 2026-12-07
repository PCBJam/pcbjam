import { test, expect, type Browser, type Page } from '@playwright/test';

// Two shared pages (one per editor), each a serial chain: the window sizes and the tool
// picked carry from one step to the next, and each editor boots once.
test.describe.configure({ mode: 'serial' });

/**
 * KiCad's toolbar overflow arrow (overlay-system 0009, part B).
 *
 * A toolbar shorter than its tools shows an arrow at its end; a click on it opens a menu
 * with the tools that are cut off. The bindings keep the arrow's slot (wx makes it only when
 * a toolbar is realized with the arrow on) and answer the arrow with their own menu, whose
 * pick works like a click (a tool that stays pressed is toggled first). See
 * wasm/bindings/toolbar_overflow.h.
 *
 * The element registry does not list the arrow, so its place comes from the engine
 * (kicadToolbarOverflowState) and the proof is the click and the menu it opens. What the menu
 * must list does not come from the engine's own fit test (the menu is built with it): it is
 * the toolbar's tools without the ones the registry saw painted (notPainted).
 */

const SCOPE = 'default';
const FRONTEND_URL = process.env.WEB_APP_URL ?? 'http://localhost:3048';

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CutTool {
  label: string;
  toggle: boolean;
  enabled: boolean;
  checked: boolean;
}

interface Tool {
  id: number;
  label: string;
}

interface ToolbarState {
  name: string;
  shown: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  fits: boolean;
  arrowOn: boolean;
  slot: boolean;
  hiddenControls: number;
  arrow: Box | null;
  /** Every tool in toolbar order, cut or not. */
  tools: Tool[];
  cut: CutTool[];
}

interface OverflowState {
  toolbars: ToolbarState[];
  switchedOn: number;
  realized: number;
  failed: number;
  /** Idle passes that put a realize off because the mouse was held. */
  deferred: number;
  menus: number;
  picks: number;
  lastMenu: string[];
  lastPick: string;
  /** wx still names a popup menu as the open one. */
  popupHeld: boolean;
}

async function overflowState(page: Page): Promise<OverflowState> {
  return page.evaluate(() => {
    const mod = (window as unknown as { Module?: { kicadToolbarOverflowState?: () => string } }).Module;
    return JSON.parse(mod?.kicadToolbarOverflowState?.() ?? '{"toolbars":[]}');
  });
}

async function toolbar(page: Page, name: string): Promise<ToolbarState> {
  const found = (await overflowState(page)).toolbars.find((t) => t.name === name && t.shown);
  if (!found) throw new Error(`no shown toolbar ${name}`);
  return found;
}

/** The toolbar shows a working arrow: tools are cut, the arrow is on and has its slot. */
async function expectArrow(page: Page, name: string) {
  await expect
    .poll(async () => {
      const t = await toolbar(page, name);
      return t.cut.length > 0 && t.arrowOn && t.slot && t.arrow !== null;
    }, { timeout: 15000, message: `${name} shows its overflow arrow` })
    .toBe(true);
}

/**
 * The right (or bottom) edge of each painted tool of the toolbar, by tool id, in #canvas px.
 * wx lists a tool in the element registry when it paints it, and takes the list back before
 * the next paint: a tool that is cut off is not in it.
 */
async function paintedTools(page: Page, t: ToolbarState): Promise<Array<{ id: number; right: number; bottom: number }>> {
  const ids = t.tools.map((tool) => tool.id);
  return page.evaluate(
    ([box, ids]) => {
      type Rendered = { userId?: number; screenX: number; screenY: number; width: number; height: number; centerX: number; centerY: number };
      const registry = (window as unknown as { wxElementRegistry: { findAllRendered: (o: object) => Rendered[] } }).wxElementRegistry;
      return registry
        .findAllRendered({ elementType: 'tool' })
        .filter((e) => e.centerX >= box.x && e.centerX < box.x + box.width && e.centerY >= box.y && e.centerY < box.y + box.height)
        .filter((e) => e.userId !== undefined && ids.includes(e.userId))
        .map((e) => ({ id: e.userId as number, right: e.screenX + e.width, bottom: e.screenY + e.height }));
    },
    [{ x: t.x, y: t.y, width: t.width, height: t.height }, ids] as const,
  );
}

/** The labels of the toolbar's tools that are not painted, in toolbar order. */
async function notPainted(page: Page, name: string): Promise<string[]> {
  const t = await toolbar(page, name);
  const painted = new Set((await paintedTools(page, t)).map((tool) => tool.id));
  return t.tools.filter((tool) => !painted.has(tool.id)).map((tool) => tool.label);
}

/** The menu's rows as the page shows them: label, checked, enabled. Separators left out. */
async function menuRows(page: Page) {
  return page.evaluate(() => {
    const menus = Array.from(document.querySelectorAll<HTMLElement>('.wx-menu-popup'));
    const menu = menus[menus.length - 1];
    if (!menu) return null;
    return Array.from(menu.children)
      .map((row) => row as HTMLElement)
      .filter((row) => (row.textContent ?? '').trim() !== '')
      .map((row) => {
        const text = row.textContent ?? '';
        return {
          label: text.replace(/^(✓ | {3})/, ''),
          checked: text.startsWith('✓'),
          enabled: !row.style.color,
        };
      });
  });
}

async function clickArrow(page: Page, name: string) {
  const arrow = (await toolbar(page, name)).arrow;
  if (!arrow) throw new Error(`${name} has no arrow`);
  const canvas = await page.locator('#canvas').boundingBox();
  if (!canvas) throw new Error('#canvas has no box');
  await page.mouse.click(canvas.x + arrow.x + arrow.width / 2, canvas.y + arrow.y + arrow.height / 2);
  await expect(page.locator('.wx-menu-popup')).toHaveCount(1, { timeout: 15000 });
}

/** The tag of the page element at a point given in #canvas px. */
async function elementAt(page: Page, x: number, y: number) {
  const canvas = await page.locator('#canvas').boundingBox();
  if (!canvas) throw new Error('#canvas has no box');
  return page.evaluate(([px, py]) => document.elementFromPoint(px, py)?.tagName ?? null, [canvas.x + x, canvas.y + y]);
}

/**
 * The middle of a button of a KiCad window, by its label, in page px. Null while there is
 * none. With `beside`, only a button in the same window as the element with that label.
 */
async function wxButton(page: Page, label: string, beside?: string): Promise<{ x: number; y: number } | null> {
  const canvas = await page.locator('#canvas').boundingBox();
  if (!canvas) throw new Error('#canvas has no box');
  const at = await page.evaluate(
    ([label, beside]) => {
      type Tracked = { label?: string; topLevelId?: string; screenX: number; screenY: number; width: number; height: number };
      const registry = (window as unknown as { wxElementRegistry: { findAll: (o: object) => Tracked[] } }).wxElementRegistry;
      const all = registry.findAll({ visible: true });
      const anchor = beside === null ? undefined : all.find((e) => e.label === beside);
      const button = all.find((e) => e.label === label && (beside === null || (anchor !== undefined && e.topLevelId === anchor.topLevelId)));
      return button ? { x: button.screenX + button.width / 2, y: button.screenY + button.height / 2 } : null;
    },
    [label, beside ?? null] as const,
  );
  return at ? { x: canvas.x + at.x, y: canvas.y + at.y } : null;
}

/** The middle of the title bar of one of KiCad's panes, by its title, in page px. */
async function paneCaption(page: Page, title: string): Promise<{ x: number; y: number }> {
  const canvas = await page.locator('#canvas').boundingBox();
  if (!canvas) throw new Error('#canvas has no box');
  const at = await page.evaluate((title) => {
    type Rendered = { label?: string; centerX: number; centerY: number };
    const registry = (window as unknown as { wxElementRegistry: { findAllRendered: (o: object) => Rendered[] } }).wxElementRegistry;
    const caption = registry.findAllRendered({ elementType: 'auipart', subType: 'caption' }).find((e) => e.label === title);
    return caption ? { x: caption.centerX, y: caption.centerY } : null;
  }, title);
  if (!at) throw new Error(`no pane titled ${title} is shown`);
  return { x: canvas.x + at.x, y: canvas.y + at.y };
}

/**
 * The toolbar's selectors as the page shows them: the boxes of the shown `<select>`s that
 * start inside the toolbar, in #canvas px, and whether each is the element at its own middle.
 */
async function selectors(page: Page, name: string): Promise<Array<Box & { hit: boolean }>> {
  const t = await toolbar(page, name);
  return page.evaluate((box) => {
    const canvas = document.getElementById('canvas')!.getBoundingClientRect();
    return Array.from(document.querySelectorAll('select'))
      .filter((el) => getComputedStyle(el).display !== 'none')
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          x: r.x - canvas.x,
          y: r.y - canvas.y,
          width: r.width,
          height: r.height,
          hit: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el,
        };
      })
      .filter((r) => r.x >= box.x && r.x < box.x + box.width && r.y >= box.y && r.y < box.y + box.height);
  }, { x: t.x, y: t.y, width: t.width, height: t.height });
}

async function closeMenu(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.locator('.wx-menu-popup')).toHaveCount(0, { timeout: 15000 });
}

async function boot(browser: Browser, file: string, title: RegExp, size: { width: number; height: number }) {
  const page = await browser.newPage({ baseURL: FRONTEND_URL, viewport: size });
  await page.goto(`/${SCOPE}/projects/demo/${file}`);
  await expect(page.locator('#canvas')).toBeVisible({ timeout: 180000 });
  await expect.poll(() => page.title(), { timeout: 120000, intervals: [1000] }).toMatch(title);
  await expect(page.locator('div.inset-0.z-30')).toHaveCount(0, { timeout: 180000 });
  return page;
}

test.describe('schematic editor', () => {
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(420_000); // cold load: wasm download + compile
    page = await boot(browser, 'demo.kicad_sch', /demo . Schematic Editor/i, { width: 1100, height: 620 });
  });

  test.afterAll(async () => {
    await page?.close();
  });

  test('a top toolbar too long for the window shows the arrow, and its menu lists exactly the cut tools', async () => {
    await expectArrow(page, 'TopMainToolbar');
    const before = await overflowState(page);
    const cut = (await toolbar(page, 'TopMainToolbar')).cut;

    await clickArrow(page, 'TopMainToolbar');
    const rows = await menuRows(page);
    expect(rows?.length, 'the menu has rows').toBeGreaterThan(0);
    // Exactly the tools the toolbar does not paint (a pending paint may still be on its way).
    await expect.poll(() => notPainted(page, 'TopMainToolbar'), { timeout: 15000 }).toEqual(rows?.map((r) => r.label));
    expect(rows?.map((r) => r.enabled)).toEqual(cut.map((t) => t.enabled));

    // A dismissed menu sends nothing, and wx does not keep the menu that is gone.
    await closeMenu(page);
    const after = await overflowState(page);
    expect(after.menus).toBe(before.menus + 1);
    expect(after.picks).toBe(before.picks);
    expect(after.popupHeld, 'wx forgot the closed menu').toBe(false);
  });

  test('a plain button picked from the menu does what a click on it does', async () => {
    // The checker's window has a button no other window has.
    expect(await wxButton(page, 'Run ERC'), 'the checker is closed').toBeNull();
    const before = await overflowState(page);

    await clickArrow(page, 'TopMainToolbar');
    await page.locator('.wx-menu-popup > div', { hasText: 'Electrical Rules Checker' }).first().click();
    await expect(page.locator('.wx-menu-popup')).toHaveCount(0);

    await expect.poll(() => wxButton(page, 'Run ERC'), { timeout: 30000, message: 'the checker opened' }).not.toBeNull();
    const after = await overflowState(page);
    expect(after.picks, 'sent once').toBe(before.picks + 1);
    expect(after.lastPick).toBe('Electrical Rules Checker');

    const close = await wxButton(page, 'Close', 'Run ERC');
    expect(close, "the checker's Close button").not.toBeNull();
    await page.mouse.click(close!.x, close!.y);
    await expect.poll(() => wxButton(page, 'Run ERC'), { timeout: 15000, message: 'the checker closed' }).toBeNull();
  });

  test('a tool that stays pressed, picked from the menu, starts like a click and ends with Escape', async () => {
    // The window is low enough that the right toolbar's drawing tools are cut.
    await expectArrow(page, 'RightToolbar');
    const tool = (await toolbar(page, 'RightToolbar')).cut.filter((t) => t.toggle && t.enabled && !t.checked).pop();
    expect(tool, 'an unpressed drawing tool among the cut ones').toBeDefined();

    await clickArrow(page, 'RightToolbar');
    await page.locator('.wx-menu-popup > div', { hasText: tool!.label }).first().click();
    await expect(page.locator('.wx-menu-popup')).toHaveCount(0);

    // The tool is active: pressed in the toolbar, and the next menu shows it checked.
    await expect
      .poll(async () => (await toolbar(page, 'RightToolbar')).cut.find((t) => t.label === tool!.label)?.checked, { timeout: 15000 })
      .toBe(true);
    const picked = await overflowState(page);
    expect(picked.lastPick).toBe(tool!.label);
    expect(picked.popupHeld, 'wx forgot the menu after the pick').toBe(false);
    await clickArrow(page, 'RightToolbar');
    expect((await menuRows(page))?.find((r) => r.label === tool!.label)?.checked).toBe(true);
    await closeMenu(page);

    // Escape on the canvas ends the tool, as after a click on its button.
    const canvas = (await page.locator('#canvas').boundingBox())!;
    await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
    await page.keyboard.press('Escape');
    await expect
      .poll(async () => (await toolbar(page, 'RightToolbar')).cut.find((t) => t.label === tool!.label)?.checked, { timeout: 15000 })
      .toBe(false);
  });

  test('the arrow goes when the window is wide enough and comes back when it is narrow again', async () => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await expect
      .poll(async () => {
        const t = await toolbar(page, 'TopMainToolbar');
        return t.fits && !t.arrowOn && t.cut.length === 0;
      }, { timeout: 15000 })
      .toBe(true);

    await page.setViewportSize({ width: 1100, height: 620 });
    await expectArrow(page, 'TopMainToolbar');
  });

  test('a rebuild while the toolbar fits drops the slot, and a narrower window gets the arrow back', async () => {
    // The bug as staging has it: the live simulation's Play button rebuilds the toolbars at
    // boot, on a window wide enough for them. wx makes no slot for an arrow that is off, so
    // without the repair a narrower window later shows no arrow.
    await page.setViewportSize({ width: 1600, height: 900 });
    // The arrow must be off when the rebuild runs: that is what makes wx leave the slot out.
    await expect
      .poll(async () => {
        const t = await toolbar(page, 'TopMainToolbar');
        return t.fits && !t.arrowOn;
      }, { timeout: 15000 })
      .toBe(true);
    const before = await overflowState(page);

    const added = await page.evaluate(() =>
      (window as unknown as { Module: { kicadSchToolbarButton: (id: string, tip: string, icon: string) => boolean } }).Module
        .kicadSchToolbarButton('com.pcbjam.live-simulation', 'Run live simulation', 'sim_run'),
    );
    expect(added).toBe(true);
    await expect
      .poll(async () => (await toolbar(page, 'TopMainToolbar')).slot, { timeout: 15000, message: 'the rebuild dropped the slot' })
      .toBe(false);

    await page.setViewportSize({ width: 1100, height: 620 });
    await expectArrow(page, 'TopMainToolbar');
    const after = await overflowState(page);
    expect(after.realized, 'the idle pass made the slot').toBeGreaterThan(before.realized);
    expect(after.failed, 'no realize failed').toBe(0);

    await clickArrow(page, 'TopMainToolbar');
    const rows = (await menuRows(page))?.map((r) => r.label);
    await expect.poll(() => notPainted(page, 'TopMainToolbar'), { timeout: 15000 }).toEqual(rows);
    expect(rows).toContain('Run live simulation');
    await closeMenu(page);
  });

  test('the arrow comes when a tool no longer fits, not 16 px earlier for its own room', async () => {
    // The toolbar spans the window, so its width follows the window's px by px.
    await page.setViewportSize({ width: 1600, height: 900 });
    await expect
      .poll(async () => {
        const t = await toolbar(page, 'TopMainToolbar');
        return { arrowOn: t.arrowOn, width: t.width > 1100, notPainted: await notPainted(page, 'TopMainToolbar') };
      }, { timeout: 15000 })
      .toEqual({ arrowOn: false, width: true, notPainted: [] });

    const wide = await toolbar(page, 'TopMainToolbar');
    const beside = 1600 - wide.width; // what the window has beside the toolbar
    const end = Math.max(...(await paintedTools(page, wide)).map((tool) => tool.right)) - wide.x; // the last tool's end

    /** The toolbar `width` px wide: is the arrow on, and what is not painted? */
    const at = async (width: number) => {
      await page.setViewportSize({ width: width + beside, height: 900 });
      await expect.poll(async () => (await toolbar(page, 'TopMainToolbar')).width, { timeout: 15000 }).toBe(width);
    };
    const shows = async () => {
      const t = await toolbar(page, 'TopMainToolbar');
      return { arrowOn: t.arrowOn, notPainted: (await notPainted(page, 'TopMainToolbar')).length };
    };

    // One px to spare behind the last tool: every tool is painted and there is no arrow.
    // (An arrow that counted its own 16 px would be on here, with the last tool in its menu.)
    await at(end + 1);
    await expect.poll(shows, { timeout: 15000 }).toEqual({ arrowOn: false, notPainted: 0 });

    // One px less: wx does not paint a tool that reaches the toolbar's end.
    await at(end);
    await expectArrow(page, 'TopMainToolbar');
    await expect.poll(async () => (await shows()).notPainted, { timeout: 15000 }).toBeGreaterThan(0);

    // And back, from the narrow side.
    await at(end + 1);
    await expect.poll(shows, { timeout: 15000 }).toEqual({ arrowOn: false, notPainted: 0 });

    // Anywhere inside the arrow's own width: still no arrow.
    await at(end + 9);
    await expect.poll(shows, { timeout: 15000 }).toEqual({ arrowOn: false, notPainted: 0 });
  });

  test('a missing slot is not made while the mouse holds a pane, and is made once it is let go', async () => {
    // A rebuild while the toolbar fits leaves the slot out.
    await page.setViewportSize({ width: 1600, height: 900 });
    await expect
      .poll(async () => {
        const t = await toolbar(page, 'TopMainToolbar');
        return t.fits && !t.arrowOn;
      }, { timeout: 15000 })
      .toBe(true);
    const rebuilt = await page.evaluate(() =>
      JSON.parse((window as unknown as { Module: { kicadViewerLayoutTest: (what: string) => string } }).Module.kicadViewerLayoutTest('rebuild')),
    );
    expect(rebuilt.ok).toBe(true);
    await expect
      .poll(async () => {
        const t = await toolbar(page, 'TopMainToolbar');
        return !t.arrowOn && !t.slot;
      }, { timeout: 15000, message: 'the rebuild dropped the slot' })
      .toBe(true);

    // The pane manager holds the mouse from a press on a pane's title bar (as it does for a
    // drag of a pane's edge). Making the slot lays the frame out, which would end that drag.
    // A pane on the left: the pointer stays inside the window when it gets narrower.
    const caption = await paneCaption(page, 'Properties');
    await page.mouse.move(caption.x, caption.y);
    await page.mouse.down();
    const before = await overflowState(page);

    await page.setViewportSize({ width: 1100, height: 900 });
    await expect
      .poll(async () => (await overflowState(page)).deferred, { timeout: 15000, message: 'the idle pass put the realize off' })
      .toBeGreaterThan(before.deferred);
    const held = await overflowState(page);
    expect(held.toolbars.find((t) => t.name === 'TopMainToolbar' && t.shown)?.slot, 'no slot while the mouse is held').toBe(false);
    expect(held.realized).toBe(before.realized);

    await page.mouse.up();
    await expectArrow(page, 'TopMainToolbar');
    const after = await overflowState(page);
    expect(after.realized, 'the slot was made after the mouse was let go').toBeGreaterThan(before.realized);
    expect(after.failed).toBe(0);
  });
});

test.describe('PCB editor', () => {
  let page: Page;
  /** The variant selector's width while the toolbar's end cuts it. */
  let cutWidth: number;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(420_000);
    page = await boot(browser, 'demo.kicad_pcb', /demo . PCB Editor/i, { width: 1100, height: 800 });
  });

  test.afterAll(async () => {
    await page?.close();
  });

  test('only the variant selector is cut: no arrow, and the selector stays usable', async () => {
    // At 1100 px the first row's tools fit beside an arrow and only its last item, the
    // variant selector, is cut. KiCad would show an arrow whose menu lists nothing.
    await expect
      .poll(async () => {
        const t = await toolbar(page, 'TopMainToolbar');
        return !t.fits && !t.arrowOn && t.cut.length === 0 && t.hiddenControls === 0;
      }, { timeout: 15000 })
      .toBe(true);
    const t = await toolbar(page, 'TopMainToolbar');
    expect(await elementAt(page, t.x + t.width - 8, t.y + t.height / 2), 'the selector at the row end').toBe('SELECT');
    const shown = await selectors(page, 'TopMainToolbar');
    expect(shown, 'the row has one selector').toHaveLength(1);
    expect(shown[0].hit, 'the selector takes a click').toBe(true);
    cutWidth = shown[0].width;
  });

  test('tools cut: the arrow shows, the cut selector makes way for it, and the menu lists the cut tools', async () => {
    await page.setViewportSize({ width: 900, height: 800 });
    await expectArrow(page, 'TopMainToolbar');
    await expect.poll(async () => (await toolbar(page, 'TopMainToolbar')).hiddenControls, { timeout: 15000 }).toBeGreaterThan(0);

    const t = await toolbar(page, 'TopMainToolbar');
    expect(await elementAt(page, t.arrow!.x + t.arrow!.width / 2, t.arrow!.y + t.arrow!.height / 2), 'the arrow is not covered').toBe('CANVAS');
    expect(await selectors(page, 'TopMainToolbar'), 'the cut selector is not on the page').toEqual([]);

    await clickArrow(page, 'TopMainToolbar');
    const rows = (await menuRows(page))?.map((r) => r.label);
    expect(rows?.length, 'the menu has rows').toBeGreaterThan(0);
    await expect.poll(() => notPainted(page, 'TopMainToolbar'), { timeout: 15000 }).toEqual(rows);
    await closeMenu(page);
  });

  test('a window wide enough for the row: no arrow, the selector is back', async () => {
    await page.setViewportSize({ width: 1600, height: 800 });
    await expect
      .poll(async () => {
        const t = await toolbar(page, 'TopMainToolbar');
        return t.fits && !t.arrowOn && t.hiddenControls === 0;
      }, { timeout: 15000 })
      .toBe(true);

    // On the page, not by the engine's count: the selector is there, whole (wider than the
    // piece the toolbar's end left of it), inside the toolbar, and takes a click.
    const t = await toolbar(page, 'TopMainToolbar');
    await expect
      .poll(async () => (await selectors(page, 'TopMainToolbar')).map((s) => s.hit && s.width > cutWidth && s.x + s.width <= t.x + t.width), { timeout: 15000 })
      .toEqual([true]);
  });
});
