import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

// Fork on edit (project-page 0006), the safety net across a sheet switch. The real binding
// and the real documents; only the connection to a room is a stand-in, so that a room can be
// slow or fail.
const { connectKicadDoc } = vi.hoisted(() => ({ connectKicadDoc: vi.fn() }));
vi.mock("./index", () => ({ connectKicadDoc }));

import { createSheetCollabManager } from "./sheet-manager";
import { setViewerLocalChangeListener, type LocalChangeKind } from "./local-change";

interface Win {
  kicadCollab?: { onItems?: (json: string) => void };
}

const WIRE = `(wire (pts (xy 10 10) (xy 20 10)) (stroke (width 0) (type default)) (uuid "w-1"))`;

let docs: Y.Doc[];
let slow: { release: () => void; gate: Promise<void> };

beforeEach(() => {
  docs = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  slow = { release, gate };
  connectKicadDoc.mockReset();
  connectKicadDoc.mockImplementation(async ({ room }: { room: string }) => {
    if (room.includes("slow.kicad_sch")) await slow.gate;
    if (room.includes("broken.kicad_sch")) throw new Error("no room");
    const doc = new Y.Doc();
    docs.push(doc);
    return { doc, provider: { destroy: vi.fn() } };
  });
});

function viewer(win: Win) {
  return createSheetCollabManager({
    // An engine with an empty sheet that takes whatever it is given.
    mod: {
      kicadCollabSnapshotItems: () => JSON.stringify({ added: [], changed: [], removed: [] }),
      kicadCollabApplyItems: () => {},
    } as never,
    win: win as never,
    scopeId: "S",
    projectId: "P",
    provider: { kind: "none" } as never,
    seedDocForPath: () => undefined,
    readOnly: true,
    log: () => {},
  });
}

describe("a view-only schematic session across a sheet switch", () => {
  it("reports a local change while the next sheet waits for its room, and on a sheet that does not bind", async () => {
    const seen: LocalChangeKind[] = [];
    const off = setViewerLocalChangeListener((kind) => seen.push(kind));
    const win: Win = {};
    const m = viewer(win);
    // What the engine does when something on the shown sheet changed locally.
    const localChange = () => win.kicadCollab?.onItems?.(JSON.stringify({ changed: [{ sexpr: WIRE, parent: null }] }));
    try {
      await m.switchTo("root.kicad_sch");
      expect(m.active()?.sheetPath).toBe("root.kicad_sch");
      localChange();
      expect(seen).toEqual(["items"]);

      // The visitor opens a sheet whose room is slow: the old sheet's binding is closed at once
      // and the new one does not exist yet.
      const switching = m.switchTo("slow.kicad_sch");
      await vi.waitFor(() => expect(m.active()).toBeNull());
      localChange();
      expect(seen).toEqual(["items", "items"]);

      slow.release();
      await switching;
      expect(m.active()?.sheetPath).toBe("slow.kicad_sch");
      localChange();
      expect(seen).toEqual(["items", "items", "items"]);

      // A sheet whose room cannot be had: the switch gives up for now (it tries again later)
      // and the sheet on screen has no binding.
      await m.switchTo("broken.kicad_sch");
      expect(m.active()).toBeNull();
      localChange();
      expect(seen).toEqual(["items", "items", "items", "items"]);

      // None of it reached a shared document.
      expect(docs).toHaveLength(2);
      for (const doc of docs) expect([...Y.encodeStateVector(doc)]).toEqual([0]);
    } finally {
      m.destroy();
      off();
    }
  });
});
