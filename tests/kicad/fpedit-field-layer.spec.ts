import { PNG } from 'pngjs';
import { test, expect, type Page } from './fixtures';
import { stableShot } from '../e2e/utils/element-tracker';
import { editorAction, loadInEditor, openEcc83WithFootprintEditor } from './utils/fpedit-lib';

/**
 * Footprint Properties → General → Fields: the Layer column.
 *
 *  1. A layer picked from the cell's dropdown is kept. The dropdown is KiCad's
 *     GRID_CELL_LAYER_SELECTOR, a generic wxBitmapComboBox. Opening its list moved
 *     wx focus into the popup, the combo got a kill-focus, and wxGrid ends a cell
 *     edit on its editor's kill-focus: the edit ended as the list opened and the
 *     layer picked from it was dropped. Fix: the wasm port sends no kill-focus when
 *     focus moves into a control's own dropdown (wx src/wasm/window.cpp), as the
 *     native ports never take focus from a combo for its dropdown.
 *     One click opens the list: GRID_CELL_LAYER_SELECTOR::BeginEdit pops it up
 *     on wasm as it does on macOS (pcbnew/grid_layer_box_helpers.cpp).
 *     The list's scrollbar thumb shows as soon as it opens.
 *  2. No line across the grid. A grid on a hidden tab drew through a wxClientDC
 *     onto the shared dialog canvas; such a DC now clips to nothing (wx
 *     src/wasm/dcclient.cpp). The screenshot shows the grid as it opens.
 */

const FP = 'FieldLayers';
const BODY = `(footprint "${FP}" (version 20241229) (generator "pcbnew") (layer "F.Cu")
  (property "Reference" "REF**" (at 0 -2 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
  (property "Value" "${FP}" (at 0 2 0) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))
  (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Paste" "F.Mask"))
)
`;

type Cell = { label: string; x: number; y: number };

/** The Fields grid's Layer column, top to bottom (Reference first). */
async function layerCells(page: Page): Promise<Cell[]> {
    return page.evaluate(() => {
        const cells = window.wxElementRegistry!.findAllRendered({ elementType: 'gridcell' })
            .map((e: any) => ({ label: String(e.label), x: e.centerX as number, y: e.centerY as number }));
        const ref = cells.find((c) => c.label === 'Reference');
        if (!ref) return [];
        // The Layer column is the rightmost one; its cells name layers ("F.Silkscreen").
        const right = Math.max(...cells.filter((c) => /^[FB]\.\w+/.test(c.label)).map((c) => c.x));
        return cells.filter((c) => c.x === right).sort((a, b) => a.y - b.y);
    });
}

async function popupShown(page: Page): Promise<boolean> {
    return page.evaluate(() => (window.wxElementRegistry as any).findAll({})
        .some((e: any) => e.visible && e.typeName === 'wxPopupTransientWindow' && e.height > 0));
}

test.describe('Footprint Properties: field layer', () => {
    test('a layer picked from the dropdown is kept', async ({ page, testLogger }) => {
        await openEcc83WithFootprintEditor(page, testLogger, { [FP]: BODY });
        await loadInEditor(page, FP);
        await editorAction(page, 'pcbnew.ModuleEditor.footprintProperties');

        let cells: Cell[] = [];
        await expect.poll(async () => (cells = await layerCells(page)).map((c) => c.label)[0],
            { message: 'Fields grid with the Reference on F.Silkscreen', timeout: 30000 }).toBe('F.Silkscreen');
        await stableShot(page, 'fpedit-field-layer-00-open.png');

        // One click starts the edit AND opens the list, as on macOS and as
        // KiCad's other grid dropdowns do.
        const ref = cells[0];
        await page.mouse.click(ref.x, ref.y);
        await expect.poll(() => popupShown(page), { message: 'one click opens the layer list', timeout: 10000 }).toBe(true);

        // F.Silkscreen is followed by B.Silkscreen in the list.
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await expect.poll(() => popupShown(page), { message: 'dropdown closed', timeout: 15000 }).toBe(false);

        await expect.poll(async () => (await layerCells(page)).map((c) => c.label)[0],
            { message: 'the Reference moved to B.Silkscreen', timeout: 15000 }).toBe('B.Silkscreen');
    });

    // Keyboard only: from cell navigation, Space opens the layer list, the
    // arrows move in it and Enter picks. Focus must come back to the grid so
    // the arrows move the grid cursor again (the wasm port focuses the list
    // while it is open; wx src/wasm/window.cpp hands focus back to the combo
    // when the list hides). On the last row Enter must reach the list too:
    // GRID_TRICKS commits the cell on a last-row Enter and used to do that
    // before the open list saw the key (common/grid_tricks.cpp).
    test('the layer list works from the keyboard, also on the last row', async ({ page, testLogger }) => {
        await openEcc83WithFootprintEditor(page, testLogger, { [FP]: BODY });
        await loadInEditor(page, FP);
        await editorAction(page, 'pcbnew.ModuleEditor.footprintProperties');

        let cells: Cell[] = [];
        await expect.poll(async () => (cells = await layerCells(page)).map((c) => c.label).join(),
            { message: 'Fields grid', timeout: 30000 }).toBe('F.Silkscreen,F.Fab,F.Fab,F.Fab');
        const labels = async () => (await layerCells(page)).map((c) => c.label).join();

        // The text cell left of the Reference's layer, then Enter: cell navigation.
        const textCell = await page.evaluate((y) => {
            const row = window.wxElementRegistry!.findAllRendered({ elementType: 'gridcell' })
                .filter((e: any) => Math.round(e.centerY) === Math.round(y))
                .map((e: any) => e.centerX as number).sort((a, b) => a - b);
            return row[row.length - 2];
        }, cells[0].y);
        await page.mouse.click(textCell, cells[0].y);
        await page.keyboard.press('Enter');
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('ArrowRight');

        const pickNext = async (message: string) => {
            await page.keyboard.press('Space');
            await expect.poll(() => popupShown(page), { message: `${message}: list open`, timeout: 10000 }).toBe(true);
            await page.keyboard.press('ArrowDown');
            await page.keyboard.press('Enter');
            await expect.poll(() => popupShown(page), { message: `${message}: list closed`, timeout: 10000 }).toBe(false);
        };

        await pickNext('Reference');
        await expect.poll(labels, { message: 'Reference on B.Silkscreen', timeout: 10000 })
            .toBe('B.Silkscreen,F.Fab,F.Fab,F.Fab');

        // The arrows move the grid cursor again: down to the Value's layer.
        await page.keyboard.press('ArrowDown');
        await pickNext('Value');
        await expect.poll(labels, { message: 'Value on B.Fab', timeout: 10000 })
            .toBe('B.Silkscreen,B.Fab,F.Fab,F.Fab');

        // The last row: Enter picks from the list instead of committing the cell.
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('ArrowDown');
        await pickNext('Description');
        await expect.poll(labels, { message: 'Description on B.Fab', timeout: 10000 })
            .toBe('B.Silkscreen,B.Fab,F.Fab,B.Fab');
    });

    test.describe('in a short window', () => {
        test.use({ viewport: { width: 1280, height: 420 } });

        test('the layer list shows its scrollbar as it opens', async ({ page, testLogger }) => {
            await openEcc83WithFootprintEditor(page, testLogger, { [FP]: BODY });
            await loadInEditor(page, FP);
            await editorAction(page, 'pcbnew.ModuleEditor.footprintProperties');

            let cells: Cell[] = [];
            await expect.poll(async () => (cells = await layerCells(page)).map((c) => c.label)[0],
                { message: 'Fields grid', timeout: 30000 }).toBe('F.Silkscreen');
            await page.mouse.click(cells[0].x, cells[0].y);
            await expect.poll(() => popupShown(page), { message: 'layer list open', timeout: 10000 }).toBe(true);

            // The list is longer than the popup: its scrollbar thumb is drawn as
            // the list opens, not only after the first scroll (the gutter was
            // laid out while the popup was hidden: wx build/wasm/wx-dom.js).
            await expect.poll(() => page.evaluate(() => {
                const pop = (window as any).wxElementRegistry.findAll({})
                    .find((e: any) => e.visible && e.typeName === 'wxPopupTransientWindow' && e.height > 0);
                if (!pop) return false;
                const left = pop.centerX - pop.width / 2, right = pop.centerX + pop.width / 2;
                const top = pop.centerY - pop.height / 2, bottom = pop.centerY + pop.height / 2;
                return Array.from(document.querySelectorAll('[data-wx-scrollbar] .wx-sb-thumb')).some((t) => {
                    const r = (t as HTMLElement).getBoundingClientRect();
                    return r.height > 0 && r.x >= left && r.right <= right + 1 && r.y >= top && r.bottom <= bottom + 1;
                });
            }), { message: 'scrollbar thumb inside the open layer list', timeout: 10000 }).toBe(true);
        });
    });

    test.describe('in a narrow window', () => {
        test.use({ viewport: { width: 860, height: 640 } });

        // The Layer column runs past the grid's visible edge here. The cell
        // editor (as wide as the column) must stop at the grid edge: a DC
        // clipping region used to replace the window's own clip instead of
        // narrowing it (wx build/wasm/wx.js resetClip), so the editor painted
        // out to the dialog edge. Its list must stay inside the window: popups
        // are kept on the display like a window manager does (wx
        // src/wasm/popupwin.cpp).
        test('the layer editor stays inside the grid and its list inside the window', async ({ page, testLogger }) => {
            await openEcc83WithFootprintEditor(page, testLogger, { [FP]: BODY });
            await loadInEditor(page, FP);
            await editorAction(page, 'pcbnew.ModuleEditor.footprintProperties');

            let cells: Cell[] = [];
            await expect.poll(async () => (cells = await layerCells(page)).map((c) => c.label)[0],
                { message: 'Fields grid', timeout: 30000 }).toBe('F.Silkscreen');

            const geom = () => page.evaluate(() => {
                const all = (window as any).wxElementRegistry.findAll({}).filter((e: any) => e.visible);
                const r = (e: any) => e && { l: e.centerX - e.width / 2, r: e.centerX + e.width / 2, t: e.centerY - e.height / 2, b: e.centerY + e.height / 2 };
                return {
                    grid: r(all.find((e: any) => e.typeName === 'wxGrid')),
                    dialog: r(all.find((e: any) => e.typeName === 'wxDialog')),
                    popup: r(all.find((e: any) => e.typeName === 'wxPopupTransientWindow' && e.height > 0)),
                };
            });
            const before = await geom();
            expect(cells[0].x, 'the Layer cell starts inside the grid').toBeLessThan(before.grid!.r);

            await page.mouse.click(Math.min(cells[0].x, before.grid!.r - 10), cells[0].y);
            await expect.poll(() => popupShown(page), { message: 'layer list open', timeout: 10000 }).toBe(true);
            const g = await geom();
            expect(g.popup!.l, 'list inside the window (left)').toBeGreaterThanOrEqual(0);
            expect(g.popup!.r, 'list inside the window (right)').toBeLessThanOrEqual(860);

            // Between the grid edge and the dialog edge, on the editor's row,
            // nothing of the (white) editor may show.
            const x0 = Math.ceil(g.grid!.r) + 2, x1 = Math.floor(g.dialog!.r) - 4;
            const y0 = Math.round(cells[0].y) - 8, y1 = Math.round(cells[0].y) + 8;
            expect(x1 - x0, 'a strip between grid and dialog edge').toBeGreaterThan(4);
            const img = PNG.sync.read(await page.screenshot({ clip: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } }));
            let white = 0;
            for (let i = 0; i < img.data.length; i += 4)
                if (img.data[i] > 245 && img.data[i + 1] > 245 && img.data[i + 2] > 245) white++;
            expect(white, 'editor pixels past the grid edge').toBe(0);
        });
    });
});
