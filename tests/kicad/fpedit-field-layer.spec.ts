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

        // Click the cell until its dropdown is open (the first click starts the
        // edit, the next one opens the list).
        const ref = cells[0];
        await expect.poll(async () => {
            if (!(await popupShown(page)))
                await page.mouse.click(ref.x, ref.y);
            return popupShown(page);
        }, { message: 'layer dropdown open', timeout: 30000 }).toBe(true);

        // F.Silkscreen is followed by B.Silkscreen in the list.
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await expect.poll(() => popupShown(page), { message: 'dropdown closed', timeout: 15000 }).toBe(false);

        await expect.poll(async () => (await layerCells(page)).map((c) => c.label)[0],
            { message: 'the Reference moved to B.Silkscreen', timeout: 15000 }).toBe('B.Silkscreen');
    });
});
