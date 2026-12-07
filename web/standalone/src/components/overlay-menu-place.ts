/**
 * Where the session menu opens from its button (OverlayMenu).
 *
 * The button sits at the drawing area's corner, or wherever it was dragged to. With a panel
 * docked on the right and KiCad's own panes beside the drawing area, that corner can be far
 * from the window's edge, so the side is picked from where the button is and what fits there,
 * not from the window's width.
 */

/** The panel's width, and a child menu's. */
export const PANEL_W = 288;
export const SUB_W = 256;
/** A child menu opens this far from the panel's edge. */
const SUB_GAP = 8;
/** What stays free between a menu and the edge of the box it must fit in. */
const MARGIN = 8;

export interface Edges {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface OverlayMenuPlace {
  /** The panel starts at the button's left edge and grows right, or ends at its right edge and grows left. */
  grow: "left" | "right";
  /** The panel opens below the button (or above it). */
  down: boolean;
  /** A child menu opens beside the panel, or over it when neither side has the room. */
  sub: "left" | "right" | "over";
}

const other = (side: "left" | "right") => (side === "left" ? "right" : "left");

/**
 * `fab` is the button and `bounds` the box that clips the menu (the editor's root), in the same
 * px. The panel grows toward the box's middle if it fits that way, else the other way, else
 * toward the side with more room. A child menu opens on the panel's far side if it fits there,
 * else on the near side, else over the panel.
 */
export function placeOverlayMenu(fab: Edges, bounds: Edges): OverlayMenuPlace {
  const down = (fab.top + fab.bottom) / 2 < (bounds.top + bounds.bottom) / 2;

  const room = { right: bounds.right - fab.left, left: fab.right - bounds.left };
  const fits = (side: "left" | "right") => room[side] >= PANEL_W + MARGIN;
  const inward: "left" | "right" = (fab.left + fab.right) / 2 < (bounds.left + bounds.right) / 2 ? "right" : "left";
  const grow = fits(inward) ? inward : fits(other(inward)) ? other(inward) : room.right >= room.left ? "right" : "left";

  const panelLeft = grow === "right" ? fab.left : fab.right - PANEL_W;
  const beside = { left: panelLeft - bounds.left, right: bounds.right - (panelLeft + PANEL_W) };
  const subFits = (side: "left" | "right") => beside[side] >= SUB_GAP + SUB_W + MARGIN;
  const sub = subFits(grow) ? grow : subFits(other(grow)) ? other(grow) : "over";

  return { grow, down, sub };
}
