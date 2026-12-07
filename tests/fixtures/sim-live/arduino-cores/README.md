# arduino-cores: the source of the Arduino core in the test programs

The browser tests run compiled Arduino sketches that are kept in this repository
(`../uno-demo/firmware.hex` and `../uno-demo/firmware-atmega168.hex`). Each contains
Arduino's core, which is under the GNU Lesser General Public License, version 2.1 or later.
That licence lets the programs be passed on with what is needed to build them again with a
changed core (section 6a). This folder holds it: the core's complete source as it was
compiled, and the build scripts that compile it. The fixtures' own builds use these copies,
so a change here is what the next build compiles.

| Folder | What it is | Licence | Used by |
| --- | --- | --- | --- |
| `framework-arduino-avr-5.4.0` | Arduino's AVR core, Arduino AVR Boards 1.8.8, as PlatformIO packs it (`framework-arduino-avr` 5.4.0): `cores/arduino` whole, the board variants `standard` (Uno) and `eightanaloginputs` (Nano with an ATmega168), and the package's `package.json` and `README.md` | LGPL-2.1-or-later (`LICENSE-LGPL-2.1`); a few files carry their own notices in their headers (the USB files, `Udp.h`) | `../uno-demo` |
| `platform-atmelavr-5.3.0` | PlatformIO's build scripts for it (the platform `atmelavr` 5.3.0): `platform.json`, `platform.py`, `builder/`, and the two boards' descriptions `boards/uno.json` and `boards/nanoatmega168.json` | Apache-2.0 (`LICENSE`) | `../uno-demo` |

Where they come from: copied byte for byte from PlatformIO's registry archives, which match
what the programs were built with.

| Archive | SHA-256 |
| --- | --- |
| `platformio/framework-arduino-avr` 5.4.0 | `bf85bcca114bad389fec51fecbf9b66821a233b366bd3f85cdb1cdcba6a28659` |
| `platformio/atmelavr` 5.3.0 | `370a482b8cd980b8954c03cec3e856f50758cac695491e6b6c8327f5e60079ac` |

Left out, as the two builds do not use them: the core package's `libraries`, `bootloaders`,
`boards.txt`, `platform.txt` and its other variants; the platform's examples and its other
boards. `LICENSE-LGPL-2.1` is added here (the package has no copy of its licence; its
`package.json` names it). One file of the core has no header of its own (`cores/arduino/new.h`):
it is part of the package, under the package's licence.

What else a build needs is named, not kept: PlatformIO Core 6.1.19 and the compiler package
`platformio/toolchain-atmelavr` 1.70300.191015 (avr-gcc 7.3.0 with avr-libc 2.0.0), which
the build fetches by that exact version. That package also holds what the linker adds from
outside the core: avr-libc's start-up code, the chips' descriptions and linker scripts, and
libgcc (their licences and sources: `../uno-demo/README.md`). How to build, and how to build
with a changed core: `../uno-demo/README.md`.

The ESP32 test sketch (`../nano-esp32-demo`) is kept as source only: the build that compiles
it takes Arduino's whole board package as its input, with Espressif's precompiled libraries.
