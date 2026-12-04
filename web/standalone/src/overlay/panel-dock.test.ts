import { beforeEach, describe, expect, it } from "vitest";
import { DOCK_DEFAULT_W, DOCK_MIN_W, DOCK_SPACER_Z, DOCK_TABS_H, dockedStyle, panelDock } from "./panel-dock";

const unmounts: Array<() => void> = [];
const mount = (id: string) => unmounts.push(panelDock.mount(id));

beforeEach(() => {
  for (const id of [...panelDock.get().left.tabs, ...panelDock.get().right.tabs]) panelDock.undock(id);
  while (unmounts.length) unmounts.pop()!();
  // The store reads only the window's size (and localStorage, which it may lack).
  (globalThis as { window?: unknown }).window = { innerWidth: 1400, innerHeight: 900 };
  panelDock.setMode("inset");
  // a width an earlier test left behind (the store lives as long as the file)
  panelDock.setWidth("left", DOCK_DEFAULT_W);
  panelDock.setWidth("right", DOCK_DEFAULT_W);
});

describe("panelDock", () => {
  it("takes room on a side only while a docked panel is on screen", () => {
    panelDock.dock("chat", "right", "PCBJam AI");
    expect(panelDock.width("right")).toBe(0);
    mount("chat");
    expect(panelDock.width("right")).toBe(DOCK_DEFAULT_W);
    expect(panelDock.width("left")).toBe(0);
  });

  it("puts panels docked to the same side in tabs, the newest in front, and moves one between sides", () => {
    mount("chat");
    mount("comments");
    panelDock.dock("chat", "right", "PCBJam AI");
    panelDock.dock("comments", "right", "Comments");
    expect(panelDock.tabs("right")).toMatchObject({ ids: ["chat", "comments"], active: "comments" });
    panelDock.activate("right", "chat");
    expect(panelDock.tabs("right").active).toBe("chat");
    panelDock.dock("comments", "left", "Comments");
    expect(panelDock.tabs("right").ids).toEqual(["chat"]);
    expect(panelDock.sideOf("comments")).toBe("left");
  });

  it("brings the next tab to the front when the front one floats", () => {
    mount("a");
    mount("b");
    panelDock.dock("a", "left", "A");
    panelDock.dock("b", "left", "B");
    panelDock.undock("b");
    expect(panelDock.sideOf("b")).toBeNull();
    expect(panelDock.tabs("left")).toMatchObject({ ids: ["a"], active: "a" });
  });

  it("keeps a side between its minimum and half the window", () => {
    mount("chat");
    panelDock.dock("chat", "right", "PCBJam AI");
    panelDock.setWidth("right", 100);
    expect(panelDock.width("right")).toBe(DOCK_MIN_W);
    panelDock.setWidth("right", 5000);
    expect(panelDock.width("right")).toBe(700);
  });
});

describe("panelDock, where a side is", () => {
  it("inset mode: the window's edge over its whole height, below the tab strip with two tabs", () => {
    mount("chat");
    panelDock.dock("chat", "right", "PCBJam AI");
    expect(panelDock.box("right")).toEqual({ x: 1400 - DOCK_DEFAULT_W, y: 0, width: DOCK_DEFAULT_W, height: 900 });
    expect(panelDock.box("left")).toBeNull();
    expect(dockedStyle("chat", "right")).toMatchObject({ left: 1040, top: 0, width: 360, height: 900 });
    expect(dockedStyle("chat", "right")).not.toHaveProperty("zIndex");

    mount("comments");
    panelDock.dock("comments", "right", "Comments");
    expect(dockedStyle("comments", "right")).toMatchObject({ top: DOCK_TABS_H, height: 900 - DOCK_TABS_H, display: undefined });
    expect(dockedStyle("chat", "right")).toMatchObject({ display: "none" });
  });

  it("spacer mode: nothing is shown until the editor has said where the placeholder is", () => {
    panelDock.setMode("spacer");
    mount("chat");
    panelDock.dock("chat", "right", "PCBJam AI");
    expect(panelDock.width("right")).toBe(DOCK_DEFAULT_W);
    expect(panelDock.box("right")).toBeNull();
    expect(dockedStyle("chat", "right")).toEqual({ display: "none" });
  });

  it("spacer mode: the panel takes all four edges from the editor's box, under wx's windows", () => {
    panelDock.setMode("spacer");
    mount("chat");
    panelDock.dock("chat", "right", "PCBJam AI");
    // narrower than asked for (a narrow window), below the toolbars, above the status bar
    panelDock.setRects({ left: null, right: { x: 1060, y: 87, width: 340, height: 760 } });
    expect(panelDock.box("right")).toEqual({ x: 1060, y: 87, width: 340, height: 760 });
    expect(dockedStyle("chat", "right")).toMatchObject({ left: 1060, top: 87, width: 340, height: 760, zIndex: DOCK_SPACER_Z });

    mount("comments");
    panelDock.dock("comments", "right", "Comments");
    expect(dockedStyle("comments", "right")).toMatchObject({ top: 87 + DOCK_TABS_H, height: 760 - DOCK_TABS_H });
  });

  it("spacer mode: a box for a side that shows nothing is not used", () => {
    panelDock.setMode("spacer");
    // an answer that arrives after the panel floated again
    panelDock.setRects({ left: { x: 0, y: 87, width: 360, height: 760 }, right: null });
    expect(panelDock.box("left")).toBeNull();
  });

  it("forgets the boxes when the mode changes, and tells listeners only about a real change", () => {
    panelDock.setMode("spacer");
    mount("chat");
    panelDock.dock("chat", "left", "PCBJam AI");
    const box = { x: 0, y: 53, width: 360, height: 800 };
    panelDock.setRects({ left: box, right: null });
    let told = 0;
    const off = panelDock.subscribe(() => told++);
    panelDock.setRects({ left: { ...box }, right: null });
    expect(told).toBe(0);
    panelDock.setRects({ left: { ...box, height: 790 }, right: null });
    expect(told).toBe(1);
    off();

    panelDock.setMode("inset");
    expect(panelDock.box("left")).toEqual({ x: 0, y: 0, width: 360, height: 900 });
    panelDock.setMode("spacer");
    expect(panelDock.box("left")).toBeNull();
  });
});
