import { describe, expect, it } from "vitest";
import {
  BOOT_LOADER, IMAGE_HEAD_BYTES, PARTITION_TABLE, imageProblem, isProgramAlone, joinProgram, programSpace, takesProgramAlone, usesTinyUsbSerial,
} from "./esp-image";
import { ESP32S3, espImage, mergedImage, partitionTable, programAlone, programTable } from "./test-utils/esp-images";

const bytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16)));
// The first bytes of two files one build of an ESP32-C3 sketch wrote. The merged image
// starts with the bootloader; the other file is the program alone.
const MERGED = bytes("e903022f10bf3c40ee0000000500000000ffff00000000012058cd3f0c110000500000000100000076352e35");
const ALONE = bytes("e906022fdc083840ee0000000500000000ffff00000000012000033cf02801003254cdab0000000000000000");

describe("an ESP32 image, judged before a chip runs it", () => {
  it("takes the merged image of the chip", () => {
    expect(imageProblem(MERGED, "esp32c3")).toBeNull();
    expect(imageProblem(MERGED)).toBeNull();
    expect(isProgramAlone(MERGED)).toBe(false);
    // the first bytes are enough
    expect(imageProblem(MERGED.subarray(0, IMAGE_HEAD_BYTES), "esp32c3")).toBeNull();
  });

  it("refuses the program alone, and says which file is needed", () => {
    expect(isProgramAlone(ALONE)).toBe(true);
    expect(imageProblem(ALONE, "esp32c3")).toBe(
      "it holds the program alone, without the bootloader. The merged image is needed: the one file that is written to the chip at address 0 (the Arduino IDE writes it as the .merged.bin of Sketch > Export Compiled Binary)",
    );
    expect(imageProblem(ALONE)).toMatch(/^it holds the program alone/);
    expect(imageProblem(ALONE.subarray(0, IMAGE_HEAD_BYTES), "esp32c3")).toMatch(/^it holds the program alone/);
  });

  it("says first that a file was built for another chip", () => {
    expect(imageProblem(MERGED, "esp32s3")).toBe("it was built for the ESP32-C3, and this chip is an ESP32-S3");
    expect(imageProblem(ALONE, "esp32s3")).toBe("it was built for the ESP32-C3, and this chip is an ESP32-S3");
    const unknown = MERGED.slice();
    unknown[12] = 0x77;
    expect(imageProblem(unknown, "esp32c3")).toBe("it was built for another chip (number 0x0077), and this chip is an ESP32-C3");
    // a chip the list does not have is left to its emulator
    expect(imageProblem(MERGED, "esp99")).toBeNull();
  });

  it("refuses what is no image", () => {
    expect(imageProblem(new TextEncoder().encode("just words, long enough to fill a header and more"), "esp32c3")).toMatch(/^it does not start like an ESP32 firmware image/);
    expect(imageProblem(MERGED.subarray(0, 10), "esp32c3")).toMatch(/^it does not start like/);
    expect(imageProblem(new Uint8Array(0))).toMatch(/^it does not start like/);
    // a file cut off before the first segment is not called a program
    expect(isProgramAlone(ALONE.subarray(0, 34))).toBe(false);
  });
});

describe("a board that carries its boot loader and partition table (the Arduino Nano ESP32)", () => {
  const text = (words: string): Uint8Array => new TextEncoder().encode(words);
  const boot = espImage({ chip: ESP32S3 });
  const table = programTable();

  it("is a part that names both files among its emulator's", () => {
    expect(takesProgramAlone({ "rom.elf": "x.elf", [BOOT_LOADER]: "b.bin", [PARTITION_TABLE]: "p.bin" })).toBe(true);
    expect(takesProgramAlone({ "rom.elf": "x.elf", [BOOT_LOADER]: "b.bin" })).toBe(false);
    expect(takesProgramAlone({ "rom.elf": "x.elf" })).toBe(false);
    expect(takesProgramAlone(undefined)).toBe(false);
  });

  it("takes the program alone, and says which files will do when a file is none", () => {
    expect(imageProblem(ALONE, "esp32c3", true)).toBeNull();
    expect(imageProblem(MERGED, "esp32c3", true)).toBeNull();
    expect(imageProblem(ALONE, "esp32s3", true)).toBe("it was built for the ESP32-C3, and this chip is an ESP32-S3");
    expect(imageProblem(text("just words, long enough to fill a header and more"), "esp32s3", true)).toBe(
      "it does not start like an ESP32 firmware image. The file the Arduino IDE exports is needed (Sketch > Export Compiled Binary): the sketch's .ino.bin, or its .merged.bin",
    );
  });

  it("puts the program together with them where the Arduino IDE writes them, with erased flash between", () => {
    const program = programAlone("hello");
    const image = joinProgram(program, boot, table);
    expect(image.length).toBe(0x10000 + program.length);
    expect(image.subarray(0, boot.length)).toEqual(boot);
    expect(image[boot.length]).toBe(0xff);
    expect(image.subarray(0x8000, 0x8000 + table.length)).toEqual(table);
    expect(image.subarray(0x10000)).toEqual(program);
    expect(image.subarray(0x9000, 0x10000).every((b) => b === 0xff)).toBe(true);
    // put together, it is a whole merged image
    expect(imageProblem(image, "esp32s3", true, image.length)).toBeNull();
    expect(() => joinProgram(program, new Uint8Array(0x8001), table)).toThrow("the board's boot loader does not fit before its partition table");
    expect(() => joinProgram(program, boot, new Uint8Array(0x8001))).toThrow("the board's partition table does not fit before the program");
  });

  it("refuses a board whose partition table has no program at 0x10000: the library's mistake, not the user's", () => {
    const program = programAlone("hello");
    expect(() => joinProgram(program, boot, Uint8Array.from([0xaa, 0x50]))).toThrow("the board's partition table has no program at 0x10000");
    expect(() => joinProgram(program, boot, partitionTable([1, 2, 0x9000, 0x5000], [0, 0x10, 0x20000, 0x100000]))).toThrow(
      "the board's partition table has no program at 0x10000",
    );
  });

  it("knows a program whose Serial is TinyUSB's by the name of that port's events, in the program and nowhere else", () => {
    const tiny = programAlone("xx ARDUINO_USB_CDC_EVENTS yy");
    const hw = programAlone("xx ARDUINO_USB_EVENTS usb_serial_jtag yy");
    expect(usesTinyUsbSerial(tiny)).toBe(true);
    expect(usesTinyUsbSerial(hw)).toBe(false);
    // the same programs in a merged image: the program at 0x10000
    expect(usesTinyUsbSerial(joinProgram(tiny, boot, table))).toBe(true);
    expect(usesTinyUsbSerial(joinProgram(hw, boot, table))).toBe(false);
    // a merged image of a Nano ESP32 also holds Arduino's recovery program, which has that port: it is not the sketch
    const both = new Uint8Array(0x20000).fill(0xff);
    both.set(joinProgram(hw, boot, table));
    both.set(text("ARDUINO_USB_CDC_EVENTS"), 0x18000);
    expect(usesTinyUsbSerial(both)).toBe(false);
    // no program where one belongs: nothing to say
    expect(usesTinyUsbSerial(MERGED)).toBe(false);
  });

  it("reads the program by its segments, the same in both forms: not what follows it, not a program cut short", () => {
    // the name after the program's last segment (where its checksum and padding are): not the program's
    const after = (program: Uint8Array): Uint8Array => { const b = new Uint8Array(program.length + 40); b.set(program); b.set(text("ARDUINO_USB_CDC_EVENTS"), program.length + 8); return b; };
    const hw = programAlone("xx ARDUINO_USB_EVENTS usb_serial_jtag yy");
    expect(usesTinyUsbSerial(after(hw))).toBe(false);
    expect(usesTinyUsbSerial(joinProgram(after(hw), boot, table))).toBe(false);
    // a program whose last segment runs past the file's end: no program to judge
    const tiny = programAlone("xx ARDUINO_USB_CDC_EVENTS yy");
    expect(usesTinyUsbSerial(tiny.subarray(0, 50))).toBe(false);
  });

  it("finds the space the partition table gives the program at 0x10000", () => {
    // the Nano ESP32's: nvs, otadata, app0 (3 MB at 0x10000), app1, ffat, factory, coredump
    const nano = partitionTable([1, 2, 0x9000, 0x5000], [1, 0, 0xe000, 0x2000], [0, 0x10, 0x10000, 0x300000], [0, 0x11, 0x310000, 0x300000]);
    expect(programSpace(nano)).toBe(0x300000);
    expect(programSpace(partitionTable([1, 2, 0x9000, 0x5000]))).toBeNull();
    expect(programSpace(Uint8Array.from([0xaa, 0x50]))).toBeNull();
  });

  it("refuses a program larger than that space: it would run into the next partition", () => {
    const small = partitionTable([0, 0x10, 0x10000, 0x1000], [0, 0x11, 0x11000, 0x1000]);
    expect(joinProgram(new Uint8Array(0x1000), boot, small).length).toBe(0x11000);
    expect(() => joinProgram(new Uint8Array(0x1001), boot, small)).toThrow("the program is 4097 bytes, and the board has 4096 bytes for it");
  });

  it("says that a file as short as a boot loader holds no program (the IDE's .ino.bootloader.bin)", () => {
    const bootloader = new Uint8Array(15104);
    bootloader.set(MERGED.subarray(0, 24));
    expect(imageProblem(bootloader, "esp32c3", true, bootloader.length)).toBe(
      "it holds a boot loader and no program (the Arduino IDE writes the boot loader beside the sketch, as .ino.bootloader.bin). The file the Arduino IDE exports is needed (Sketch > Export Compiled Binary): the sketch's .ino.bin, or its .merged.bin",
    );
    // the program alone is short too, and is no boot loader
    expect(imageProblem(programAlone(), "esp32s3", true, programAlone().length)).toBeNull();
    // without the size, the head alone says nothing about it
    expect(imageProblem(bootloader, "esp32c3", true)).toBeNull();
  });
});

describe("a whole file, checked before it is stored and before the chip is given it", () => {
  const whole = (file: Uint8Array, chip = "esp32s3", takesProgram = true) => imageProblem(file, chip, takesProgram, file.length);
  const CUT = /^it is cut short: the file ends inside (the program|its program|its boot loader) \(a download or a copy that did not finish\)\. Export it again \(Sketch > Export Compiled Binary\)$/;

  it("takes a whole program alone and a whole merged image", () => {
    expect(whole(programAlone())).toBeNull();
    expect(whole(mergedImage({ chip: ESP32S3 }))).toBeNull();
    expect(whole(mergedImage(), "esp32c3", false)).toBeNull();
    // what follows the image (a signature block, say) is not the image's business
    const longer = new Uint8Array(programAlone().length + 4096);
    longer.set(programAlone());
    expect(whole(longer)).toBeNull();
  });

  it("refuses a program cut short, wherever it ends: in its header, its segments, before its checksum or its SHA-256", () => {
    const program = programAlone("a sketch of some length");
    for (const end of [36, 50, program.length - 33, program.length - 1]) {
      expect(whole(program.subarray(0, end))).toMatch(CUT);
      expect(whole(program.subarray(0, end))).toMatch(/inside the program /);
    }
  });

  it("refuses a program whose checksum does not match its bytes", () => {
    const program = programAlone("a sketch");
    program[45] = program[45]! ^ 0x01;
    expect(whole(program)).toBe("it is damaged: the checksum of the program does not match its bytes. Export it again (Sketch > Export Compiled Binary)");
  });

  it("refuses a merged image whose program is erased, cut short or damaged, or whose boot loader is cut short", () => {
    // the boot loader and the table, and erased flash where the table puts the program
    const erased = mergedImage({ chip: ESP32S3 });
    erased.fill(0xff, 0x10000);
    expect(whole(erased)).toBe(
      "it holds a boot loader and a partition table, and no program where the table puts one. The file the Arduino IDE exports is needed (Sketch > Export Compiled Binary): the sketch's .ino.bin, or its .merged.bin",
    );
    expect(whole(erased, "esp32s3", false)).toMatch(/no program where the table puts one\. The merged image is needed/);
    const merged = mergedImage({ chip: ESP32S3 });
    expect(whole(merged.subarray(0, merged.length - 10))).toMatch(/inside its program /);
    const damaged = merged.slice();
    damaged[0x10000 + 41] = damaged[0x10000 + 41]! ^ 0x01;                   // a byte of the program's segment
    expect(whole(damaged)).toMatch(/^it is damaged: the checksum of its program/);
    // a boot loader whose segment would run past the file's end
    const boot = espImage({ chip: ESP32S3 });
    new DataView(boot.buffer).setUint32(28, 0x100000, true);
    expect(whole(mergedImage({ chip: ESP32S3, boot }))).toMatch(/inside its boot loader /);
  });

  it("finds the program where the table puts it, and leaves an image with its table elsewhere to the chip", () => {
    // a table with its first program at 0x20000
    const later = new Uint8Array(0x20000 + 200).fill(0xff);
    later.set(espImage({ chip: ESP32S3 }));
    later.set(partitionTable([1, 2, 0x9000, 0x5000], [0, 0x10, 0x20000, 0x100000]), 0x8000);
    later.set(programAlone("late", ESP32S3), 0x20000);
    expect(whole(later)).toBeNull();
    // no table at 0x8000: not judged here
    const elsewhere = mergedImage({ chip: ESP32S3 });
    elsewhere.fill(0xff, 0x8000, 0x9000);
    elsewhere.fill(0xff, 0x10000);
    expect(whole(elsewhere)).toBeNull();
  });

  it("checks a file whole only when it is given whole", () => {
    const cut = programAlone().subarray(0, 50);
    expect(imageProblem(cut, "esp32s3", true)).toBeNull();
    expect(imageProblem(cut, "esp32s3", true, 4096)).toBeNull();
  });
});
