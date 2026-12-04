import * as fs from "fs";
import * as path from "path";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { stableShot } from "../e2e/utils/element-tracker";

/**
 * Images on the schematic canvas (WebGL GAL).
 *
 * The WebGL port's DrawBitmap pushed the image's rectangle into the shared vertex batch with
 * SHADER_FONT, and that shader reads only the bitmap font atlas: a placed photo showed a sheet
 * of letters. The fix draws images with a shader of their own, in passes inside EndDrawing
 * (main images before the main batches, preview images after them). Plan and review:
 * docs/features/webgl-gal/0001-image-drawing.md in pcbjam-private.
 *
 * Fixture: tests/fixtures/webgl-image/quadrants.png, 96 x 64 px at 72 PPI, four solid
 * quadrants (red, green / blue, yellow) and a fully transparent hole in the yellow one
 * (x 64-72, y 42-54). Not square, so a 90 degree turn shows in the colour order.
 *
 * Pixels are read from the visible GL canvas's backing store (drawImage + one getImageData;
 * preserveDrawingBuffer is on), not from a Playwright screenshot, which can come back blank
 * for a WebGL canvas on SwiftShader. World points map to canvas pixels through the live GAL
 * viewport (kicadCollabGetViewport).
 */

type RGB = [number, number, number];
type BBox = { x: number; y: number; w: number; h: number };
type Viewport = { cx: number; cy: number; scale: number; w: number; h: number };
type FS = { mkdirTree(p: string): void; writeFile(p: string, d: string | Uint8Array): void };
type Mod = {
  kicadOpenFile(p: string): unknown;
  kicadItemBBox(id: string): string;
  kicadCollabGetViewport(): string;
  kicadCollabFitViewport(cx: number, cy: number, halfW: number, halfH: number): void;
  kicadCollabSnapshot(): string;
  kicadCollabTestClearSelection(): unknown;
  kicadCollabTestRotateItem(id: string, deg: number): boolean;
  kicadTestRunAction(name: string): boolean;
};
type W = { FS: FS; Module: Mod };

const BOOT = 150000;
const DOCS = "/home/kicad/documents";
const PNG_PATH = path.join(__dirname, "..", "fixtures", "webgl-image", "quadrants.png");
const PNG_B64 = fs.readFileSync(PNG_PATH).toString("base64");

/** Schematic internal units: 1 mm = 10000 IU. */
const MM = 10000;
const IMAGE_ID = "d0000000-0000-4000-8000-000000000002";
const WIRE_ID = "d0000000-0000-4000-8000-000000000003";
const IMAGE_AT = { x: 148.59, y: 101.6 }; // mm
const WIRE_Y = 76.2; // mm, crosses the image's top half

const RED: RGB = [230, 20, 20];
const GREEN: RGB = [20, 200, 20];
const BLUE: RGB = [20, 40, 230];
const YELLOW: RGB = [240, 210, 20];
const MAGENTA: RGB = [255, 0, 255];

/** A sheet with any of: the image (scale 3), a wide wire across its top half, and a magenta
 *  filled rectangle behind the image's transparent hole. */
function sheet(parts: { image?: boolean; wire?: boolean; rect?: boolean }): string {
  const items: string[] = [];
  if (parts.rect) {
    items.push(
      `(rectangle (start 160 106) (end 180 131) (stroke (width 0.254) (type default)) (fill (type color) (color 255 0 255 1)) (uuid "d0000000-0000-4000-8000-000000000004"))`,
    );
  }
  if (parts.image) {
    items.push(`(image (at ${IMAGE_AT.x} ${IMAGE_AT.y}) (scale 3) (uuid "${IMAGE_ID}") (data "${PNG_B64}"))`);
  }
  if (parts.wire) {
    items.push(`(wire (pts (xy 80 ${WIRE_Y}) (xy 220 ${WIRE_Y})) (stroke (width 1) (type default)) (uuid "${WIRE_ID}"))`);
  }
  return `(kicad_sch
\t(version 20250114)
\t(generator "eeschema")
\t(generator_version "9.0")
\t(uuid "d0000000-0000-4000-8000-000000000001")
\t(paper "A4")
\t(lib_symbols)
\t${items.join("\n\t")}
\t(sheet_instances (path "/" (page "1")))
)
`;
}

async function boot(page: Page): Promise<void> {
  await page.goto("/kicad/eeschema.html");
  await expect(page.locator("#canvas")).toBeVisible({ timeout: BOOT });
  await page.waitForFunction(
    () => {
      const m = (window as unknown as { Module?: Partial<Mod> }).Module;
      return (
        typeof m?.kicadOpenFile === "function" &&
        typeof m?.kicadItemBBox === "function" &&
        typeof m?.kicadCollabGetViewport === "function" &&
        typeof m?.kicadTestRunAction === "function"
      );
    },
    null,
    { timeout: BOOT },
  );
  await page.waitForFunction(
    () =>
      !!window.wxElementRegistry &&
      window.wxElementRegistry.findAll({ visible: true }).some((e) => /Frame$/.test(e.typeName) || (e.name || "").endsWith("Frame")),
    null,
    { timeout: BOOT },
  );
}

/** Write the sheet into MEMFS and open it; resolves once `probeId` is in the model. */
async function open(page: Page, file: string, content: string, probeId: string): Promise<void> {
  await page.evaluate(
    ({ dir, file, content }) => {
      const w = window as unknown as W;
      w.FS.mkdirTree(dir);
      w.FS.writeFile(`${dir}/${file}`, content);
      w.Module.kicadOpenFile(`${dir}/${file}`);
    },
    { dir: DOCS, file, content },
  );
  await expect
    .poll(() => page.evaluate((id) => (window as unknown as W).Module.kicadItemBBox(id), probeId), { timeout: 60000 })
    .not.toBe("");
}

async function bbox(page: Page, id: string): Promise<BBox> {
  const raw = await page.evaluate((i) => (window as unknown as W).Module.kicadItemBBox(i), id);
  expect(raw, `bbox of ${id}`).not.toBe("");
  return JSON.parse(raw) as BBox;
}

/** Fit the view to a world rect (IU) with a margin, so the image fills most of the canvas. */
async function fitTo(page: Page, b: BBox): Promise<void> {
  await page.evaluate(
    (r) => (window as unknown as W).Module.kicadCollabFitViewport(r.x + r.w / 2, r.y + r.h / 2, (r.w / 2) * 1.4, (r.h / 2) * 1.4),
    b,
  );
}

async function glBox(page: Page): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await page.evaluate(() => {
    const el = Array.from(document.querySelectorAll<HTMLCanvasElement>('canvas[id^="glcanvas-"]')).find(
      (c) => getComputedStyle(c).display !== "none" && c.getBoundingClientRect().width > 0,
    );
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  expect(box, "the visible GL canvas").not.toBeNull();
  return box!;
}

/** CSS position of a world point (IU) through the live viewport. */
async function cssOf(page: Page, world: { x: number; y: number }): Promise<{ x: number; y: number }> {
  return page.evaluate((p) => {
    const vp = JSON.parse((window as unknown as W).Module.kicadCollabGetViewport()) as Viewport;
    const el = Array.from(document.querySelectorAll<HTMLCanvasElement>('canvas[id^="glcanvas-"]')).find(
      (c) => getComputedStyle(c).display !== "none" && c.getBoundingClientRect().width > 0,
    )!;
    const r = el.getBoundingClientRect();
    return {
      x: r.x + ((p.x - vp.cx) * vp.scale + vp.w / 2) * (r.width / vp.w),
      y: r.y + ((p.y - vp.cy) * vp.scale + vp.h / 2) * (r.height / vp.h),
    };
  }, world);
}

/** Put the pointer (and KiCad's crosshair) in the canvas's top-left corner, away from probes. */
async function parkPointer(page: Page): Promise<void> {
  const b = await glBox(page);
  await page.mouse.move(b.x + 8, b.y + 8);
}

async function runAction(page: Page, name: string): Promise<void> {
  const ok = await page.evaluate((n) => (window as unknown as W).Module.kicadTestRunAction(n), name);
  expect(ok, `run ${name}`).toBe(true);
}

type Probe = { name: string; x: number; y: number; want: RGB | ((c: RGB) => boolean) };

/** One readback of the visible GL canvas; the colour at each probe's world point (IU). */
async function sample(page: Page, probes: Probe[]): Promise<Record<string, RGB>> {
  return page.evaluate((pts) => {
    const vp = JSON.parse((window as unknown as W).Module.kicadCollabGetViewport()) as Viewport;
    const el = Array.from(document.querySelectorAll<HTMLCanvasElement>('canvas[id^="glcanvas-"]')).find(
      (c) => getComputedStyle(c).display !== "none" && c.getBoundingClientRect().width > 0,
    )!;
    const tmp = document.createElement("canvas");
    tmp.width = el.width;
    tmp.height = el.height;
    const ctx = tmp.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(el, 0, 0);
    const data = ctx.getImageData(0, 0, el.width, el.height).data;
    const out: Record<string, [number, number, number]> = {};
    for (const p of pts) {
      const bx = Math.round(((p.x - vp.cx) * vp.scale + vp.w / 2) * (el.width / vp.w));
      const by = Math.round(((p.y - vp.cy) * vp.scale + vp.h / 2) * (el.height / vp.h));
      if (bx < 0 || by < 0 || bx >= el.width || by >= el.height) {
        out[p.name] = [-1, -1, -1]; // off the canvas: matches nothing, shows in the failure
        continue;
      }
      const i = (by * el.width + bx) * 4;
      out[p.name] = [data[i], data[i + 1], data[i + 2]];
    }
    return out;
  }, probes.map(({ name, x, y }) => ({ name, x, y })));
}

const near = (c: RGB, want: RGB, tol = 48) => c.every((v, i) => Math.abs(v - want[i]!) <= tol);
/** KiCad's default wire colour is a dark green; anything greenish and not a quadrant colour. */
const wireColour = (c: RGB) => c[1] > c[0] + 40 && c[1] > c[2] + 40 && !near(c, GREEN);
/** Anything but the image: no quadrant colour. */
const notImage = (c: RGB) => ![RED, GREEN, BLUE, YELLOW].some((q) => near(c, q));

/** Probes that do not show what they should, as "name=r,g,b"; [] when all do. */
async function misses(page: Page, probes: Probe[]): Promise<string[]> {
  const got = await sample(page, probes);
  return probes
    .filter((p) => {
      const c = got[p.name]!;
      return typeof p.want === "function" ? !p.want(c) : !near(c, p.want);
    })
    .map((p) => `${p.name}=${got[p.name]!.join(",")}`);
}

/** A point at fractions (u, v) of a box, u to the right and v down. */
const at = (b: BBox, u: number, v: number) => ({ x: b.x + b.w * u, y: b.y + b.h * v });

/** The four quadrants of the unrotated image, away from the hole (u 0.667-0.75, v 0.656-0.844)
 *  and from a wire crossing the top half near v 0.13. */
function quadrantProbes(b: BBox): Probe[] {
  return [
    { name: "red", ...at(b, 0.25, 0.35), want: RED },
    { name: "green", ...at(b, 0.75, 0.35), want: GREEN },
    { name: "blue", ...at(b, 0.25, 0.75), want: BLUE },
    { name: "yellow", ...at(b, 0.9, 0.9), want: YELLOW },
  ];
}

test.describe("schematic images (WebGL)", () => {
  test.describe.configure({ timeout: 240000 });

  test("an image in the file is drawn from its own pixels, with the wire in front and the shape behind its hole", async ({ page }) => {
    await boot(page);
    await open(page, "image-in-file.kicad_sch", sheet({ image: true, wire: true, rect: true }), IMAGE_ID);

    const b = await bbox(page, IMAGE_ID);
    await fitTo(page, b);
    await parkPointer(page);
    await runAction(page, "common.Control.zoomRedraw");

    const probes: Probe[] = [
      ...quadrantProbes(b),
      // the transparent hole shows the magenta rectangle drawn behind the image...
      { name: "hole", ...at(b, 0.708, 0.75), want: MAGENTA },
      // ...and only the hole: next to it, over the same rectangle, the image hides it
      { name: "yellow-over-rect", ...at(b, 0.78, 0.75), want: YELLOW },
      // the wire is in front of the image, over the red quadrant
      { name: "wire", x: b.x + b.w * 0.2, y: WIRE_Y * MM, want: wireColour },
    ];
    await expect
      .poll(() => misses(page, probes), { message: "the image's quadrants, its hole and the wire over it", timeout: 30000 })
      .toEqual([]);
    await stableShot(page, "schematic-image-01-in-file.png");
  });

  test("Add Image with Upload from this computer: the preview and the placed image show the picture", async ({ page }) => {
    await boot(page);
    await open(page, "image-upload.kicad_sch", sheet({ wire: true }), WIRE_ID);

    // The view around the wire, zoomed so the 34 x 23 mm image is large.
    await fitTo(page, { x: (IMAGE_AT.x - 45) * MM, y: (IMAGE_AT.y - 45) * MM, w: 90 * MM, h: 70 * MM });

    // Immediate actions are on by default: the tool opens Choose Image at once.
    await runAction(page, "eeschema.InteractiveDrawing.placeImage");
    const upload = () =>
      page.evaluate(
        () =>
          window.wxElementRegistry!.findAll({ visible: true }).find((e) => e.typeName === "wxButton" && e.label === "Upload from this computer...") ??
          null,
      );
    await expect.poll(upload, { message: "Choose Image with its upload button", timeout: 30000 }).not.toBeNull();
    const button = (await upload())!;
    const chooser = page.waitForEvent("filechooser");
    await page.mouse.click(button.centerX, button.centerY);
    await (await chooser).setFiles(PNG_PATH);
    await expect
      .poll(() => page.evaluate(() => window.wxElementRegistry!.findAll({ visible: true }).some((e) => e.typeName === "wxFileDialog")), {
        message: "the file dialog closes with the picked file",
        timeout: 30000,
      })
      .toBe(false);

    // A: on the wire. The preview (overlay target) is centred on the pointer, grid-snapped
    // (A and B are on the 50 mil grid). The upload click left the pointer on the dialog's
    // button, so move it now. Each move also reloads the main picture (the tool calls
    // RecacheAllItems), so these frames draw main and overlay images together: the overlay
    // images must come after the main batches, or the preview's depth hides the wire.
    const A = { x: IMAGE_AT.x * MM, y: WIRE_Y * MM };
    const aCss = await cssOf(page, A);
    await page.mouse.move(aCss.x, aCss.y, { steps: 6 });

    // 96 x 64 px; the PNG says 72 PPI, which wx reads as 28 px/cm, so KiCad uses 71 PPI.
    const size = { w: (96 / 71) * 25.4 * MM, h: (64 / 71) * 25.4 * MM };
    const box = (c: { x: number; y: number }): BBox => ({ x: c.x - size.w / 2, y: c.y - size.h / 2, w: size.w, h: size.h });
    // Preview probes keep off the centre lines, where KiCad's crosshair is drawn.
    const previewProbes = (c: { x: number; y: number }): Probe[] => [
      { name: "red", ...at(box(c), 0.2, 0.2), want: RED },
      { name: "green", ...at(box(c), 0.8, 0.2), want: GREEN },
      { name: "blue", ...at(box(c), 0.2, 0.8), want: BLUE },
      { name: "yellow", ...at(box(c), 0.9, 0.9), want: YELLOW },
    ];
    await expect
      .poll(() => misses(page, previewProbes(A)), { message: "the preview at A shows the picture", timeout: 30000 })
      .toEqual([]);

    // B: lower down, off the wire (32 grid steps). Where the preview was, the wire is drawn
    // again and no image is left behind.
    const B = { x: IMAGE_AT.x * MM, y: (WIRE_Y + 40.64) * MM };
    const bCss = await cssOf(page, B);
    await page.mouse.move(bCss.x, bCss.y, { steps: 6 });
    await expect
      .poll(
        () =>
          misses(page, [
            ...previewProbes(B),
            { name: "wire-at-A", x: A.x - size.w * 0.3, y: A.y, want: wireColour },
            { name: "no-image-at-A", ...at(box(A), 0.2, 0.8), want: notImage },
          ]),
        { message: "the preview at B, and the wire at A after it left", timeout: 30000 },
      )
      .toEqual([]);

    // Place it at B, leave the tool, and find it in the document.
    const known = new Set(
      (JSON.parse(await page.evaluate(() => (window as unknown as W).Module.kicadCollabSnapshot())) as { added: Array<{ id: string }> }).added.map(
        (i) => i.id,
      ),
    );
    await page.mouse.click(bCss.x, bCss.y);
    const placed = async () =>
      (JSON.parse(await page.evaluate(() => (window as unknown as W).Module.kicadCollabSnapshot())) as {
        added: Array<{ id: string; type: string }>;
      }).added.filter((i) => i.type === "SCH_BITMAP" && !known.has(i.id));
    await expect.poll(async () => (await placed()).length, { message: "one image placed in the document", timeout: 30000 }).toBe(1);
    await page.keyboard.press("Escape");
    const id = (await placed())[0]!.id;

    await page.evaluate(() => (window as unknown as W).Module.kicadCollabTestClearSelection());
    const b = await bbox(page, id);
    await fitTo(page, b);
    await parkPointer(page);
    await runAction(page, "common.Control.zoomRedraw");
    await expect
      .poll(() => misses(page, quadrantProbes(b)), { message: "the placed image after a redraw of the main picture", timeout: 30000 })
      .toEqual([]);
    await stableShot(page, "schematic-image-02-uploaded.png");
  });

  test("60 images on one sheet, more than the 50-entry texture cache, all show their pixels", async ({ page }) => {
    // Every image has its own cache entry (BITMAP_BASE::GetImageID). The old cache evicted
    // within the frame and handed the next upload the deleted texture's name, which binds
    // nothing in WebGL, so some images went missing. Textures used in a frame are now kept
    // until it is drawn, the cache is trimmed back to its limit at the end of a frame, and a
    // new upload always gets a new name.
    // Only view changes here: the redraw action (zoomRedraw) clears the view and the cache.
    const ids: string[] = [];
    const items: string[] = [];
    for (let row = 0; row < 6; row++) {
      for (let col = 0; col < 10; col++) {
        const n = row * 10 + col;
        const id = `d0000000-0000-4000-8000-0000001000${String(n).padStart(2, "0")}`;
        ids.push(id);
        items.push(`(image (at ${45 + col * 14} ${45 + row * 10}) (scale 0.3) (uuid "${id}") (data "${PNG_B64}"))`);
      }
    }
    const content = sheet({}).replace("\t(sheet_instances", `\t${items.join("\n\t")}\n\t(sheet_instances`);
    await boot(page);
    await open(page, "image-many.kicad_sch", content, ids[ids.length - 1]!);

    const boxes = await Promise.all(ids.map((id) => bbox(page, id)));
    const all: BBox = {
      x: Math.min(...boxes.map((b) => b.x)),
      y: Math.min(...boxes.map((b) => b.y)),
      w: Math.max(...boxes.map((b) => b.x + b.w)) - Math.min(...boxes.map((b) => b.x)),
      h: Math.max(...boxes.map((b) => b.y + b.h)) - Math.min(...boxes.map((b) => b.y)),
    };
    // The middle of each image's red and blue quadrants.
    const probesOf = (list: BBox[], first = 0): Probe[] =>
      list.flatMap((b, i) => [
        { name: `${first + i}-red`, ...at(b, 0.25, 0.25), want: RED },
        { name: `${first + i}-blue`, ...at(b, 0.25, 0.75), want: BLUE },
      ]);
    await parkPointer(page);

    // 1. All 60 in view: 60 textures in use in one frame, more than the cache keeps.
    await fitTo(page, all);
    await expect.poll(() => misses(page, probesOf(boxes)), { message: "all 60 images", timeout: 30000 }).toEqual([]);

    // 2. Close up on the first image only: one texture in use, so at the end of the frame the
    //    cache drops ten of the others to get back to 50.
    await fitTo(page, boxes[0]!);
    await expect
      .poll(() => misses(page, probesOf([boxes[0]!])), { message: "the first image, close up", timeout: 30000 })
      .toEqual([]);

    // 3. All 60 again: the dropped ones are uploaded again, under new texture names.
    await fitTo(page, all);
    await expect
      .poll(() => misses(page, probesOf(boxes)), { message: "all 60 images after the cache was trimmed", timeout: 30000 })
      .toEqual([]);
    await stableShot(page, "schematic-image-04-sixty.png");
  });

  test("a rotated image keeps its pixels in the right places", async ({ page }) => {
    await boot(page);
    await open(page, "image-rotate.kicad_sch", sheet({ image: true }), IMAGE_ID);

    const before = await bbox(page, IMAGE_ID);
    expect(before.w, "the fixture is wider than tall").toBeGreaterThan(before.h);
    const turned = await page.evaluate((id) => (window as unknown as W).Module.kicadCollabTestRotateItem(id, 90), IMAGE_ID);
    expect(turned, "rotate 90 degrees counter-clockwise").toBe(true);
    await expect.poll(async () => (await bbox(page, IMAGE_ID)).h > (await bbox(page, IMAGE_ID)).w, { timeout: 30000 }).toBe(true);

    const b = await bbox(page, IMAGE_ID);
    await fitTo(page, b);
    await parkPointer(page);
    await runAction(page, "common.Control.zoomRedraw");

    // A quarter turn counter-clockwise: the top edge becomes the left edge, so a point at
    // (u', v') of the turned image shows the original's (1 - v', u').
    // Original quadrants: red top-left, green top-right, blue bottom-left, yellow bottom-right.
    const probes: Probe[] = [
      { name: "green-now-top-left", ...at(b, 0.25, 0.35), want: GREEN },
      { name: "yellow-now-top-right", ...at(b, 0.9, 0.1), want: YELLOW },
      { name: "red-now-bottom-left", ...at(b, 0.25, 0.75), want: RED },
      { name: "blue-now-bottom-right", ...at(b, 0.75, 0.75), want: BLUE },
    ];
    await expect.poll(() => misses(page, probes), { message: "the turned image's quadrants", timeout: 30000 }).toEqual([]);
    await stableShot(page, "schematic-image-03-rotated.png");
  });
});
