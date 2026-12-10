import { describe, expect, it } from "vitest";
import { newFileNameError, newFilePaths, newFileTemplate } from "./new-file";

describe("newFilePaths", () => {
  it("a new board in an empty project comes with its project file", () => {
    expect(newFilePaths("main.kicad_pcb", [])).toEqual({ exists: false, proPath: "main.kicad_pro" });
  });

  it("a name the project already has is reported, so the file is not replaced by a blank one", () => {
    expect(newFilePaths("main.kicad_sch", ["main.kicad_sch", "main.kicad_pro"]).exists).toBe(true);
  });

  it("an existing project file is kept: it holds the project's settings", () => {
    expect(newFilePaths("main.kicad_pcb", ["main.kicad_sch", "main.kicad_pro"])).toEqual({ exists: false, proPath: null });
  });

  it("a file that is not a project root gets no project file", () => {
    expect(newFilePaths("sheet.kicad_wks", [])).toEqual({ exists: false, proPath: null });
  });

  it("a file in a folder gets its project file in the same folder", () => {
    expect(newFilePaths("boards/a.kicad_pcb", ["a.kicad_pro"]).proPath).toBe("boards/a.kicad_pro");
  });
});

describe("newFileNameError", () => {
  it("accepts a plain name and a name in folders", () => {
    expect(newFileNameError("main.kicad_pcb")).toBeNull();
    expect(newFileNameError("power/supply.kicad_sch")).toBeNull();
    expect(newFileNameError("a/b/c.kicad_pcb")).toBeNull();
    expect(newFileNameError("..hidden.kicad_pcb")).toBeNull();
  });

  // Each of these reaches the same page address and editor path as an existing
  // "main.kicad_pcb", while `newFilePaths` sees a new name.
  it.each(["./main.kicad_pcb", "/main.kicad_pcb", "a//main.kicad_pcb", "a/./main.kicad_pcb", "a/"])(
    "refuses %s, another spelling of a path the project may hold",
    (name) => {
      expect(newFileNameError(name)).toMatch(/plain name/);
      expect(newFilePaths(name, ["main.kicad_pcb", "a/main.kicad_pcb"]).exists).toBe(false);
    },
  );

  it("refuses a name that leaves the project", () => {
    expect(newFileNameError("../main.kicad_pcb")).toMatch(/plain name/);
    expect(newFileNameError("a/../../main.kicad_pcb")).toMatch(/plain name/);
  });
});

describe("newFileTemplate", () => {
  const board = newFileTemplate("pcbnew", "00000000-0000-0000-0000-000000000000");
  const layers = [...board.matchAll(/\((\d+) "([^"]+)" (signal|user)/g)].map((m) => ({ id: Number(m[1]), name: m[2]! }));

  it("a new board enables KiCad's default layer set", () => {
    // Without F.Mask / F.Paste a board has no mask openings (fab outputs and the 3D view
    // cover every pad) and hides what footprints draw on Fab, courtyard and User layers.
    for (const name of ["F.Cu", "B.Cu", "F.Mask", "B.Mask", "F.Paste", "B.Paste", "F.SilkS", "B.SilkS", "F.Adhes",
      "B.Adhes", "F.Fab", "B.Fab", "F.CrtYd", "B.CrtYd", "Dwgs.User", "Cmts.User", "Eco1.User", "Eco2.User",
      "Edge.Cuts", "Margin"]) {
      expect(layers.map((l) => l.name), name).toContain(name);
    }
  });

  it("uses KiCad 9 layer ids (the file's version is 20241229)", () => {
    const id = (name: string) => layers.find((l) => l.name === name)?.id;
    expect([id("F.Cu"), id("F.Mask"), id("B.Cu"), id("F.SilkS"), id("Edge.Cuts"), id("F.Fab")]).toEqual([0, 1, 2, 5, 25, 35]);
    expect(new Set(layers.map((l) => l.id)).size).toBe(layers.length);
  });

  it("is one balanced s-expression", () => {
    let depth = 0;
    for (const ch of board) {
      depth += ch === "(" ? 1 : ch === ")" ? -1 : 0;
      expect(depth).toBeGreaterThanOrEqual(0);
    }
    expect(depth).toBe(0);
  });
});
