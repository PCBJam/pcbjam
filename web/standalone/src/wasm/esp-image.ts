/**
 * An ESP32 firmware image, judged before a chip runs it (live simulation).
 *
 * The emulator starts a chip the way a board does: from address 0 of its flash. So the
 * file has to be the whole flash, the "merged" image: the bootloader, the partition table
 * and the program in one file. A build also writes the program alone (firmware.bin,
 * sketch.ino.bin). That file starts with the same byte and names the same chip, and a chip
 * that is given it at address 0 crashes and restarts without end. Both kinds say which
 * they are in their first bytes, so the file is refused in words before it is stored, and
 * before a chip is started with one that came into the project another way.
 *
 * A board that carries its own boot loader and partition table (the Arduino Nano ESP32:
 * the part names them among its emulator's files) takes the program alone too: at Play it
 * is put together with them where the Arduino IDE writes them (`joinProgram`).
 */
import { FIRMWARE_CHIPS, FIRMWARE_SNIFF_BYTES, firmwareChipId, looksLikeFirmware } from "@pcbjam/shared";

/** How many of a file's first bytes `imageProblem` reads. */
export const IMAGE_HEAD_BYTES = 36;

/** Where an image's first segment starts: after the image's header and the segment's own. */
const FIRST_SEGMENT = 32;
/**
 * The word a program starts with: ESP-IDF's description of the app (esp_app_desc_t,
 * 0xABCD5432), which its build puts first into the program's first segment. A bootloader,
 * and so a merged image, has something else there.
 */
const PROGRAM_MARK = [0x32, 0x54, 0xcd, 0xab] as const;

const MERGED_IS_NEEDED = "The merged image is needed: the one file that is written to the chip at address 0";
/** ... and for a board that carries its boot loader, either file the Arduino IDE exports. */
const EXPORT_IS_NEEDED = "The file the Arduino IDE exports is needed (Sketch > Export Compiled Binary): the sketch's .ino.bin, or its .merged.bin";

/** True for an image that holds the program alone, without the bootloader in front of it. */
export function isProgramAlone(head: Uint8Array): boolean {
  return head.length >= FIRST_SEGMENT + PROGRAM_MARK.length && PROGRAM_MARK.every((byte, i) => head[FIRST_SEGMENT + i] === byte);
}

/** The names a part gives its board's boot loader and partition table among its emulator's files (`digital.files`). */
export const BOOT_LOADER = "bootloader.bin";
export const PARTITION_TABLE = "partitions.bin";

/** True for a part that carries its board's boot loader and partition table: it takes a program alone. */
export function takesProgramAlone(files: Record<string, string> | undefined): boolean {
  return !!files?.[BOOT_LOADER] && !!files[PARTITION_TABLE];
}

/**
 * Where an ESP32-C3 or -S3 has its partition table and its first program in the flash (the
 * boot loader is at 0). A merged image that ends before the program holds none: it is a
 * boot loader alone, as the Arduino IDE writes it beside the sketch (.ino.bootloader.bin).
 */
const PARTITION_TABLE_AT = 0x8000;
const PROGRAM_AT = 0x10000;
/** An image's header (8 bytes) and its extended header (16). */
const IMAGE_HEADER = 24;

/**
 * The program partitions of a partition table (ESP-IDF's format: entries of 32 bytes,
 * 0xAA 0x50 first, then type, subtype, offset and size; type 0 is a program), in its order.
 * `at`: where the table starts in `bytes`. None when there is no table there.
 */
function programPartitions(bytes: Uint8Array, at = 0): { offset: number; size: number }[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found: { offset: number; size: number }[] = [];
  for (let e = at; e + 32 <= bytes.length && e - at < PROGRAM_AT - PARTITION_TABLE_AT && bytes[e] === 0xaa && bytes[e + 1] === 0x50; e += 32) {
    if (bytes[e + 2] === 0) found.push({ offset: view.getUint32(e + 4, true), size: view.getUint32(e + 8, true) });
  }
  return found;
}

/**
 * How many bytes the program space at 0x10000 has, by a partition table, or null when the
 * table has no program there.
 */
export function programSpace(partitions: Uint8Array): number | null {
  return programPartitions(partitions).find((p) => p.offset === PROGRAM_AT)?.size ?? null;
}

/**
 * The flash of a board from a program alone and the board's boot loader and partition
 * table, as the Arduino IDE writes them to the chip: the boot loader at 0, the table at
 * 0x8000, the program at 0x10000, and erased flash (0xFF) between them. A program larger
 * than the table's space for it would run into the next partition: it is refused (the
 * Arduino IDE refuses such a sketch too).
 */
export function joinProgram(program: Uint8Array, bootloader: Uint8Array, partitions: Uint8Array): Uint8Array {
  if (bootloader.length > PARTITION_TABLE_AT) throw new Error("the board's boot loader does not fit before its partition table");
  if (partitions.length > PROGRAM_AT - PARTITION_TABLE_AT) throw new Error("the board's partition table does not fit before the program");
  // the board's own files: a table without the program's place is a mistake of the library's
  const space = programSpace(partitions);
  if (space === null) throw new Error("the board's partition table has no program at 0x10000");
  if (program.length > space) throw new Error(`the program is ${program.length} bytes, and the board has ${space} bytes for it`);
  const image = new Uint8Array(PROGRAM_AT + program.length).fill(0xff);
  image.set(bootloader, 0);
  image.set(partitions, PARTITION_TABLE_AT);
  image.set(program, PROGRAM_AT);
  return image;
}

/**
 * How many bytes the segments of the ESP32 image at `at` take, or null when there is no
 * image there, or its segments run past the file's end.
 */
function imageLength(bytes: Uint8Array, at: number): number | null {
  if (bytes[at] !== 0xe9) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // the headers, then each segment: address, length, bytes
  let pos = at + IMAGE_HEADER;
  for (let i = 0; i < (bytes[at + 1] ?? 0); i++) {
    if (pos + 8 > bytes.length) return null;
    pos += 8 + view.getUint32(pos + 4, true);
  }
  return pos <= bytes.length ? pos - at : null;
}

/** Where in an image's header it says that the SHA-256 of the image follows its checksum. */
const HASH_APPENDED = 23;

/**
 * What is wrong with the ESP32 image at `at` as a whole, or null: "cut" when the file ends
 * before it does (its segments, the checksum at the end of their last block of 16 bytes,
 * and the SHA-256 after it when its header says so), "damaged" when its checksum (the
 * segments' bytes XOR-ed, starting from 0xEF) does not match them. The SHA-256 itself is
 * left to the chip's boot loader, which checks it before it starts the program.
 */
function imageFault(bytes: Uint8Array, at: number): "cut" | "damaged" | null {
  const length = imageLength(bytes, at);
  if (length === null) return "cut";
  const sumAt = at + (length | 15);
  if (sumAt + 1 + (bytes[at + HASH_APPENDED] === 1 ? 32 : 0) > bytes.length) return "cut";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sum = 0xef;
  for (let i = 0, pos = at + IMAGE_HEADER; i < bytes[at + 1]!; i++) {
    const end = pos + 8 + view.getUint32(pos + 4, true);
    for (let k = pos + 8; k < end; k++) sum ^= bytes[k]!;
    pos = end;
  }
  return bytes[sumAt] === sum ? null : "damaged";
}

const EXPORT_AGAIN = "Export it again (Sketch > Export Compiled Binary)";
const FAULT = {
  cut: (what: string) => `it is cut short: the file ends inside ${what} (a download or a copy that did not finish). ${EXPORT_AGAIN}`,
  damaged: (what: string) => `it is damaged: the checksum of ${what} does not match its bytes. ${EXPORT_AGAIN}`,
};

/**
 * Why a whole file the chip would be given does not hold an image it starts, or null. A
 * program alone has to be whole. A merged image: its boot loader whole, and, where its
 * partition table is (0x8000), a whole program in one of the places the table gives
 * programs. A merged image with its table somewhere else is left to the chip.
 */
function wholeProblem(file: Uint8Array, takesProgram: boolean): string | null {
  if (isProgramAlone(file)) {
    const fault = imageFault(file, 0);
    return fault && FAULT[fault]("the program");
  }
  const boot = imageFault(file, 0);
  if (boot) return FAULT[boot]("its boot loader");
  const places = programPartitions(file, PARTITION_TABLE_AT);
  if (!places.length) return null;
  let fault: "cut" | "damaged" | null = null;
  for (const { offset } of places) {
    if (file[offset] !== 0xe9) continue;
    const here = imageFault(file, offset);
    if (!here) return null;
    fault ??= here;
  }
  return fault ? FAULT[fault]("its program")
    : `it holds a boot loader and a partition table, and no program where the table puts one. ${takesProgram ? EXPORT_IS_NEEDED : MERGED_IS_NEEDED}`;
}

/**
 * The program a file holds, by its segments: the program alone, or the program of a merged
 * image where the Arduino IDE puts it (0x10000). Not what lies after it: the checksum, and
 * in a merged image of a Nano ESP32 Arduino's recovery program (at 0xF70000).
 */
function programOf(image: Uint8Array): Uint8Array | null {
  const at = isProgramAlone(image) ? 0 : PROGRAM_AT;
  const length = imageLength(image, at);
  return length === null ? null : image.subarray(at, at + length);
}

/**
 * The name Arduino's ESP32 core gives the events of TinyUSB's serial port (USBCDC.cpp, in
 * the core's versions 2 and 3). It is in every program that has that port, and in no other.
 */
const TINYUSB_SERIAL = new TextEncoder().encode("ARDUINO_USB_CDC_EVENTS");

/**
 * True for a firmware that has TinyUSB's serial port on the chip's USB-OTG block (only the
 * S2 and S3 have one): an ESP32-S3 sketch built in the Arduino IDE's USB Mode "Normal mode
 * (TinyUSB)", the Nano ESP32's default, whose Serial it then is. Elsewhere it may be a port
 * besides Serial. The emulator cannot connect to that block (only to the USB serial/JTAG
 * one): what the sketch prints there goes nowhere, and nothing typed reaches it.
 */
export function usesTinyUsbSerial(image: Uint8Array): boolean {
  const program = programOf(image);
  if (!program) return false;
  const first = TINYUSB_SERIAL[0]!;
  for (let i = program.indexOf(first); i !== -1 && i + TINYUSB_SERIAL.length <= program.length; i = program.indexOf(first, i + 1)) {
    let k = 1;
    while (k < TINYUSB_SERIAL.length && program[i + k] === TINYUSB_SERIAL[k]) k++;
    if (k === TINYUSB_SERIAL.length) return true;
  }
  return false;
}

/** What the user is told at Play about such a firmware (with the chip's name in front). */
export const TINYUSB_SERIAL_NOTICE =
  "it has a serial port on the chip's USB-OTG port, through TinyUSB (the Arduino IDE's USB Mode \"Normal mode (TinyUSB)\"), which the " +
  "simulation cannot show: what the sketch prints there does not arrive, and what is typed does not reach it. Where that port is its " +
  "Serial (on a Nano ESP32 in that mode), build it for the USB serial/JTAG port to see its Serial here: Tools > USB Mode > " +
  "\"Debug mode (Hardware CDC)\" on a Nano ESP32 (\"Hardware CDC and JTAG\" on other ESP32-S3 boards)";

/**
 * Why a `.bin` is not an image this chip starts from, in words, or null. `head` is the
 * file, or at least its first IMAGE_HEAD_BYTES. With `chip` (what the part is, as its
 * emulator names it) an image built for another chip is not one either. With
 * `takesProgram` (a board that carries its boot loader) the program alone is one. With
 * `size` (the file's) a merged image that ends before its program is a boot loader alone.
 * When `head` is the whole file (as long as `size`), the image is checked whole as well
 * (`wholeProblem`): a file cut short or damaged is refused before it replaces one that runs.
 */
export function imageProblem(head: Uint8Array, chip?: string, takesProgram = false, size?: number): string | null {
  const header = head.subarray(0, FIRMWARE_SNIFF_BYTES);
  if (!looksLikeFirmware(header)) return `it does not start like an ESP32 firmware image. ${takesProgram ? EXPORT_IS_NEEDED : MERGED_IS_NEEDED}`;
  // a chip this list does not have is left to its emulator, which says so at Play
  const wanted = chip ? FIRMWARE_CHIPS.find((c) => c.chip === chip) : undefined;
  const id = firmwareChipId(header);
  if (wanted && id !== wanted.id) {
    const built = FIRMWARE_CHIPS.find((c) => c.id === id);
    const other = built ? `the ${built.title}` : `another chip (number 0x${(id ?? 0).toString(16).padStart(4, "0")})`;
    return `it was built for ${other}, and this chip is an ${wanted.title}`;
  }
  if (isProgramAlone(head) && !takesProgram)
    return `it holds the program alone, without the bootloader. ${MERGED_IS_NEEDED} (the Arduino IDE writes it as the .merged.bin of Sketch > Export Compiled Binary)`;
  if (!isProgramAlone(head) && size !== undefined && size <= PROGRAM_AT + IMAGE_HEADER)
    return `it holds a boot loader and no program (the Arduino IDE writes the boot loader beside the sketch, as .ino.bootloader.bin). ${takesProgram ? EXPORT_IS_NEEDED : MERGED_IS_NEEDED}`;
  return size !== undefined && head.length >= size ? wholeProblem(head.subarray(0, size), takesProgram) : null;
}
