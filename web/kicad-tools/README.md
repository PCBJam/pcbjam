# @pcbjam/kicad-tools

Headless KiCad for scripts and AI agents: one command, `pcbjam-tools`, over
WebAssembly builds of KiCad and of ngspice —

- `kicad_tools` (≈28 MB): ERC, DRC, lint, resave, netlist, BOM, gerbers,
  drill, schematic and board plots, and the shots below;
- `occ_service` (≈60 MB, OpenCASCADE): STEP / STEPZ / GLB / STL export. It is
  only downloaded the first time you run a 3D command;
- `ngspice_service` (≈6 MB): ngspice with its XSPICE code models, the build
  PCBJam's simulator uses. Only downloaded the first time you run `ngspice`.

No KiCad install needed; Node 20+.

## Run

```sh
npx -y --package=https://cdn.pcbjam.com/tools/kicad-tools/<version>/kicad-tools.tgz pcbjam-tools <command>
```

The PCBJam MCP's `get_local_cli` tool returns the current URL.

```sh
pcbjam-tools --erc --json board.kicad_sch report.json      # any kicad_tools flags, unchanged
pcbjam-tools --drc --json board.kicad_pcb report.json
pcbjam-tools board-shot board.kicad_pcb top.png --preset top --crop 120,80,30,20
pcbjam-tools schematic-shot board.kicad_sch sheet.png --sheet power
pcbjam-tools board-3d-shot board.kicad_pcb board.png --view iso --models cdn
pcbjam-tools step board.kicad_pcb board.step --models ~/kicad-packages3D
pcbjam-tools ngspice request.json result.json              # run a SPICE deck
pcbjam-tools where                                         # which builds are in use
```

- **Shots** are KiCad's own plots made to look at: cropped to an area
  (`--crop cx,cy,halfW,halfH`, millimetres in the file's coordinates), on the
  editor's background (`--background color|none`), as PNG (`--width px`;
  needs the optional `sharp` package) or SVG. Board presets: `top`,
  `bottom`, `copper`, `editor` (every enabled layer); or `--layers a,b,…`.
- **3D shots** (`board-3d-shot`): the board with tracks, silkscreen,
  soldermask and component models, rendered in software (no GPU) to PNG.
  Views: `iso` (default), `top`, `bottom`, `iso-back`, `front`, or
  `--azimuth`/`--elevation` in degrees; `--crop` frames board millimetres.
- **STEP** and 3D shots read library models from `--models <dir>` in the
  official `<lib>.3dshapes/<name>.<ext>` layout or `--models cdn` (PCBJam's
  model CDN; `--models-manifest <url>`), plus `--models-dir <dir>` for models
  fetched elsewhere (e.g. team libraries). In that folder, a team library's
  path-variable refs (`${MYPARTS_DIR}/<path>`) are read from
  `<dir>/MYPARTS_DIR/<path>`. Project models (`${KIPRJMOD}/…`)
  are read next to the board. Missing models are listed, never silently
  dropped.

Exit codes follow kicad_tools: 0 ok, 1 violations found, 2 usage, 4 input
invalid.

## ngspice

`pcbjam-tools ngspice <request.json> <result.json>` runs one deck and writes
the vectors. The request:

```json
{
  "deck": ["rc", "V1 in 0 PULSE(0 1 0 1u 1u 1 2)", "R1 in out 1k", "C1 out 0 1u", ".tran 10u 5m", ".end"],
  "files": [{ "path": "/job/models.lib", "text": ".model …" }],
  "after": ["meas tran trise TRIG v(out) VAL=0.1 RISE=1 TARG v(out) VAL=0.9 RISE=1"],
  "vectors": ["time", "out", "trise"],
  "timeoutMs": 20000,
  "maxRows": 200000
}
```

Only `deck` is required. `files` are what the deck includes, at the absolute
paths it names them by (nothing else is read from disk). The result has `ok`,
the `vectors` (real, or `re` and `im`), the names that were `missing`, and
ngspice's last lines in `log`. A run that did not work has `ended` (`deck`,
`run`, `timeout` or `rows`) and `error`; the exit code is still 0.

## Where the WebAssembly comes from

0. `KICAD_TOOLS_JS` — an exact `kicad_tools.js` (overrides the lookup below
   for kicad_tools only);
1. `KICAD_TOOLS_WASM_DIR` — a directory with `kicad_tools.{js,wasm}` (and
   `occ_service.{js,wasm}`, `ngspice_service.{js,wasm}`), e.g. a local build
   or a container image;
2. the cache (`~/.cache/pcbjam/wasm/<tool>/<version>/`), filled from
3. the CDN at the versions pinned in `manifest.json`, each file checked
   against its sha256.

## License

GPL-3.0-or-later, like KiCad. The source is in the PCBJam editor repository
(`web/kicad-tools`, KiCad fork under `kicad/`).
