# nano-esp32-demo: the sketch of the Arduino Nano ESP32 tests

`nano_esp32_demo/nano_esp32_demo.ino` is the sketch `tests/web/live-sim-esp32.spec.ts` gives
the simulated Arduino Nano ESP32, and the adapter's test
(`web/standalone/src/wasm/esp32sim-adapter.test.ts`) its ESP32-S3. The sketch is under the
MIT licence (`LICENSE-sketch`).

This folder holds the sketch's source only. The tests need its compiled program, the
program alone (`nano_esp32_demo.ino.bin`, the file the Arduino IDE exports with Sketch >
Export Compiled Binary for this board): build it as below and set the variable
`PCBJAM_NANO_ESP32_DEMO` to it (`out/nano_esp32_demo.ino.bin` in this folder). Without it the
two tests skip. The board's boot loader and partition table are not in the program: the
simulation library serves them with the emulator, and the page puts the three together at
Play (`web/standalone/src/wasm/esp-image.ts`, `joinProgram`).

The compiled program is not kept in this repository. It holds Arduino's ESP32 core, which
is under the GNU Lesser General Public License 2.1 or later: who passes the program on must
also pass on what is needed to link it again with a changed core. The build that makes it
takes Arduino's whole board package as its input (88 MB, with Espressif's precompiled
libraries); instead of keeping that beside the program, this folder keeps the sketch and the
recipe.

## What the sketch does

The pins and lines are those of the Uno demo (`../uno-demo`):

- D2 (GPIO5): a button to ground, read with the chip's own pull-up, an interrupt on every
  change
- D8 (GPIO17): an LED, on while the button is held and 200 ms longer
- D13 (GPIO48): the board's LED as a heartbeat, it toggles every 250 ms
- Serial, the board's USB port: `nano-esp32-demo: ready` once, and
  `nano-esp32-demo: presses <n>` after every press of the button
- The letter `a` typed on Serial: `nano-esp32-demo: analog A0=<mV> A7=<mV>`, what
  `analogReadMilliVolts` gives on A0 (GPIO1) and A7 (GPIO14). The letter `m`:
  `nano-esp32-demo: psram <bytes>`, the PSRAM the chip found (8 MB, the core reports
  8386279)

It is built with Tools > USB Mode > "Debug mode (Hardware CDC)": its Serial is the chip's
USB serial/JTAG port, which the simulation shows. In the board's default mode, "Normal mode
(TinyUSB)", Serial is the USB-OTG port, which it does not show.

It is an ordinary Arduino sketch. Nothing in it knows that it runs in an emulator.

## How to build it

With `arduino-cli` 1.6.0 and Arduino's board package for this board, "Arduino ESP32
Boards" `arduino:esp32@2.0.18-arduino.5` (the Arduino IDE's default for the Nano ESP32):

    arduino-cli core install arduino:esp32@2.0.18-arduino.5
    cd tests/fixtures/sim-live/nano-esp32-demo
    DATA=$(arduino-cli config get directories.data)
    MAP="-ffile-prefix-map=$DATA=/arduino15 -ffile-prefix-map=$PWD=/demo"
    arduino-cli compile -b arduino:esp32:nano_nora:USBMode=hwcdc \
      --build-path build --output-dir out \
      --build-property "compiler.c.extra_flags=$MAP" \
      --build-property "compiler.cpp.extra_flags=$MAP" \
      --build-property "compiler.S.extra_flags=$MAP" \
      nano_esp32_demo

The `-ffile-prefix-map` flags replace the folders of the machine that builds it with fixed
names: in the file names the program keeps for its error messages, and in the debug data of
the ELF file, whose SHA-256 the program carries. Without them the program holds the
builder's paths, and its bytes differ from one machine to the next. The build is started in
this folder because the debug data also names the folder it was started in. So built, it
gives the same file on every run and in every folder. Its SHA-256 is

    7386422bf646efc53dd2ffec2534d31e511e787fe15771c04518e5f6fdc5514a  out/nano_esp32_demo.ino.bin

(273648 bytes). The build also writes the board's boot loader and partition table: they are
byte for byte the simulation library's.

The board package pins the rest:

| What | Version |
| --- | --- |
| Board package | `arduino:esp32@2.0.18-arduino.5`, Arduino's archive `esp32-v2.0.17-arduino.5.zip` |
| Compiler | xtensa-esp32s3-elf-gcc 8.4.0 (crosstool-NG esp-2021r2-patch5) |
| ESP-IDF, built into the package's libraries | v4.4.7 (38eeba213a) |
| C library | newlib of esp-2021r2-patch5 |

To change the sketch: edit `nano_esp32_demo/nano_esp32_demo.ino`, build as above and write
the new checksum into this file. The `build` and `out` folders are not kept.

## What a build holds

A compiled Arduino program holds more than the sketch. The linker puts in the parts of
these that the sketch uses:

| Part | Licence | Source |
| --- | --- | --- |
| The sketch, `nano_esp32_demo/nano_esp32_demo.ino` | MIT (`LICENSE-sketch`) | `pcbjam/tests/fixtures/sim-live/nano-esp32-demo` |
| Arduino ESP32 core (`main`, `millis`, `digitalWrite`, `attachInterrupt`, `Serial`, `analogReadMilliVolts`) | LGPL-2.1-or-later (a few files of Espressif's in it: Apache-2.0) | https://github.com/arduino/arduino-esp32, tag `v2.0.17-arduino.5` |
| ESP-IDF (the start-up, the drivers, the flash, heap, timers, logs) | Apache-2.0 | https://github.com/espressif/esp-idf, tag `v4.4.7` |
| The TLSF allocator, ESP-IDF's heap (`components/heap/heap_tlsf.c`) | BSD-3-Clause | the same |
| Tensilica's Xtensa HAL (`libxt_hal`, saving the register windows) and header files | MIT | the same, `components/xtensa` |
| ESP-IDF's handlers of undefined behaviour (`components/esp_system/ubsan.c`, a few bytes) | BSD-2-Clause | the same |
| FreeRTOS, ESP-IDF's copy (the tasks the sketch runs in) | MIT | the same, `components/freertos` |
| Espressif's radio coexistence library (`libcoexist`, a few functions the start-up calls) | Apache-2.0 | https://github.com/espressif/esp32-wifi-lib |
| newlib (`printf`, string and memory functions) | the licences in newlib's `COPYING.NEWLIB` (mostly BSD-like) | https://github.com/espressif/newlib-esp32, tag `esp-2021r2-patch5` |
| libgcc and libstdc++ of the compiler | GPL-3.0-or-later with the GCC Runtime Library Exception | https://github.com/espressif/crosstool-NG, release `esp-2021r2-patch5` |

Who passes a build on passes on these parts too, with their licences: the notices that
ESP-IDF, FreeRTOS, newlib, the TLSF allocator, Tensilica's HAL and the UBSAN handlers ask
for, the text of the LGPL-2.1, and the materials to link the program again with a changed
Arduino core.
