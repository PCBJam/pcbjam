import { describe, expect, it } from "vitest";
import { PANEL_W, SUB_W, placeOverlayMenu } from "./overlay-menu-place";

const FAB = 36;
const win = (width: number, height = 800) => ({ left: 0, right: width, top: 0, bottom: height });
/** The button with its right edge at `right`, 12 px below the top. */
const fabAt = (right: number, top = 12) => ({ left: right - FAB, right, top, bottom: top + FAB });

describe("placeOverlayMenu", () => {
  it("opens left and down from the window's top right corner, the child menu further left", () => {
    expect(placeOverlayMenu(fabAt(1428), win(1440))).toEqual({ grow: "left", down: true, sub: "left" });
  });

  it("opens right and up from the bottom left", () => {
    expect(placeOverlayMenu(fabAt(48, 740), win(1440))).toEqual({ grow: "right", down: false, sub: "right" });
  });

  it("puts the child menu on the panel's other side when the far side has no room", () => {
    // 800 px window, a 360 px panel docked right: the button ends at 428. The panel fits to
    // the left (140..428), a child menu left of it would need 272 px and has 140.
    const place = placeOverlayMenu(fabAt(428), win(800));
    expect(place).toEqual({ grow: "left", down: true, sub: "right" });
  });

  it("opens right when KiCad's panes push the button close to the left edge", () => {
    // the drawing area ends at 190: a panel growing left would start at -110
    const place = placeOverlayMenu(fabAt(178), win(800));
    expect(place).toEqual({ grow: "right", down: true, sub: "right" });
  });

  it("opens the child menu over the panel when neither side has room", () => {
    expect(placeOverlayMenu(fabAt(378), win(390)).sub).toBe("over");
    // the panel fits (42..330 of 560), a child menu fits on neither side
    expect(placeOverlayMenu(fabAt(330), win(560))).toEqual({ grow: "left", down: true, sub: "over" });
  });

  it("grows toward the side with more room when the panel fits on neither", () => {
    expect(placeOverlayMenu(fabAt(100), win(280)).grow).toBe("right");
    expect(placeOverlayMenu(fabAt(260), win(280)).grow).toBe("left");
  });

  it("measures inside the box it is given, not the window", () => {
    // the root starts 40 px down (a maintenance bar) and is 600 px high: the middle is at 340
    const bounds = { left: 0, right: 1440, top: 40, bottom: 640 };
    expect(placeOverlayMenu(fabAt(1428, 300), bounds).down).toBe(true);
    expect(placeOverlayMenu(fabAt(1428, 330), bounds).down).toBe(false);
  });

  it("keeps the widths the menu is drawn with", () => {
    expect(PANEL_W).toBe(288);
    expect(SUB_W).toBe(256);
  });
});
