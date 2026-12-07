# uno-demo: the sketch of the Arduino and ATmega328P browser tests

`firmware.hex` is the program `tests/web/live-sim-arduino.spec.ts` gives the simulated
Arduino Uno, and `tests/web/live-sim-atmega.spec.ts` the simulated ATmega328P without a
board. `firmware-atmega168.hex` is the same sketch built for the ATmega168 of an Arduino
Nano 2.x: `tests/web/live-sim-arduino.spec.ts` gives it to the simulated Nano 2.x, and the
adapter's test (`web/standalone/src/wasm/avr8js-adapter.test.ts`) to its ATmega168. They
are in the repository so that the tests need no compiler. Their source is
`src/uno_demo.cpp`, under the MIT licence (`LICENSE-sketch`).

**What the two programs contain, and where its source is.** Both `.hex` files contain
Arduino's AVR core (Arduino AVR Boards 1.8.8, as PlatformIO's `framework-arduino-avr`
5.4.0), which is under the GNU Lesser General Public License, version 2.1 or later
(`LICENSE-arduino-core`). Its complete source and the build scripts that compile it are in
`../arduino-cores`, and this folder's build uses them: with a changed core there, the same
command builds the programs again (see "Building it with a changed core"). The other parts
and their notices are listed under "What is inside the .hex". This also holds for the
`firmware.hex` of commit ef9bcd56 (2026-11-26), which is the same file (SHA-256 below) and
came without these materials.

## What the sketch does

- D2: a button to ground, read with the chip's own pull-up, an interrupt on every change
- D8: an LED, on while the button is held and 200 ms longer
- D13: the board's LED as a heartbeat, it toggles every 250 ms
- Serial, 115200 baud: `uno-demo: ready` once, and `uno-demo: presses <n>` after every
  press of the button
- The letter `a` typed on the serial line: `uno-demo: analog avcc A0=<n> A6=<n> A7=<n>`,
  what `analogRead` gives measured against the supply of the converter (AVCC). The letter
  `e`: `uno-demo: analog aref ...`, the same measured against the voltage on the AREF pin.
  A6 and A7 are the two extra inputs of the chip's packages with 32 pins

The speeds are those of a chip that runs at 16 MHz, which the sketch is built for (both
builds).

It is an ordinary Arduino sketch. Nothing in it knows that it runs in an emulator.

## How it was built

With PlatformIO Core 6.1.19 and the project file of this folder:

    cd tests/fixtures/sim-live/uno-demo
    env -u PLATFORMIO_CORE_DIR -u PLATFORMIO_PACKAGES_DIR -u PLATFORMIO_PLATFORMS_DIR \
      pio run -e uno-demo -e nano168-demo
    cp .pio/build/uno-demo/firmware.hex firmware.hex
    cp .pio/build/nano168-demo/firmware.hex firmware-atmega168.hex

`platformio.ini` builds from the copies in `../arduino-cores`: the Arduino core and
PlatformIO's build scripts for it (the platform atmelavr 5.3.0). PlatformIO links them into
a folder of packages of this project, `.pio/core` (`core_dir`), and fetches the compiler
there on the first build. The variables `PLATFORMIO_CORE_DIR`, `PLATFORMIO_PACKAGES_DIR`
and `PLATFORMIO_PLATFORMS_DIR` must not be set (the command above clears them; on Windows,
clear them in the shell first): each would put another folder in its place, and PlatformIO
keeps one link per path as written, so another checkout's copies could be built instead.
The versions:

| What | Version |
| --- | --- |
| Compiler | avr-gcc 7.3.0 (toolchain-atmelavr 1.70300.191015) |
| Arduino core | Arduino AVR Boards 1.8.8 (framework-arduino-avr 5.4.0) |
| C library | avr-libc 2.0.0 |

The build gives the same files on every run and in every folder (checked on macOS; on
another system the compiler package is another build of the same avr-gcc, not compared
yet). Their SHA-256 are

    2a9acab656d13383e1281d24fdcf0dfbd567a81af3e5902fc4f0b1321207decc  firmware.hex
    29ba2618d7c0d2c9ef6c1f19a6a77d0f93c55c2afd2b843fb094865a51768d75  firmware-atmega168.hex

The program is 3118 bytes in both: of the ATmega328P's 32256 (board `uno`), and of the
ATmega168's 14336 (board `nanoatmega168`, the Arduino IDE's "Arduino Nano" with the
processor "ATmega168"). The two differ in where the stack starts: at the end of each
chip's RAM (0x08FF and 0x04FF).

To change the sketch: edit `src/uno_demo.cpp`, build, copy both `.hex` files here and
write their new checksums into this file. The build folder (`.pio`) is not kept.

## Building it with a changed core

Change the core's files in `../arduino-cores/framework-arduino-avr-5.4.0` (for example
`cores/arduino/Print.cpp`) and run the same command: the build compiles the core from that
folder. Checked on 2026-12-02 from a clean copy of the two folders: unchanged, the build gives
both checksums above; with `Print::println` sending `"!\r\n"` instead of `"\r\n"`, the
program says `uno-demo: ready!` in avr8js.

## What is inside the .hex

A compiled Arduino program holds more than the sketch. The linker puts in the parts of
these that the sketch uses:

| Part | Licence | Source |
| --- | --- | --- |
| The sketch, `src/uno_demo.cpp` | MIT (`LICENSE-sketch`) | here |
| Arduino AVR core (`main`, `millis`, `digitalWrite`, `analogRead`, `Serial`, the interrupt handlers) | LGPL-2.1-or-later | `../arduino-cores/framework-arduino-avr-5.4.0` (from https://github.com/arduino/ArduinoCore-avr) |
| avr-libc (the start-up code) | a BSD licence with three clauses | https://github.com/avrdudes/avr-libc |
| libgcc of avr-gcc (arithmetic helpers) | GPL-3.0-or-later with the GCC Runtime Library Exception | https://gcc.gnu.org |

avr-libc and libgcc come with the compiler (toolchain-atmelavr 1.70300.191015), which the
build fetches from PlatformIO's registry by that exact version.

The licence texts. avr-libc asks that a compiled copy comes with its copyright notice: it is
`LICENSE-avr-libc` in this folder, the file `LICENSE` of avr-libc 2.0.0 as it is. The
Arduino core is under the GNU Lesser General Public License, version 2.1 or later: its text
is `LICENSE-arduino-core`, the licence as
https://www.gnu.org/licenses/old-licenses/lgpl-2.1.txt gives it. libgcc is under the GNU General
Public License, version 3 or later, with the GCC Runtime Library Exception
(https://www.gnu.org/licenses/gcc-exception-3.1.html), which lets a program that is linked
with it be passed on under terms of its own.
