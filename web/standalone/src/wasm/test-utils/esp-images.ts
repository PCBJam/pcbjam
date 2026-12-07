/**
 * ESP32 images for the tests, built the way esptool writes them and esp-image.ts reads
 * them: the header (8 bytes) and the extended one (16, the chip's number at 12), the
 * segments (address, length, bytes), the checksum at the end of their last block of 16
 * bytes (the segments' bytes XOR-ed, from 0xEF), and room for the SHA-256 after it when the
 * header says so (zeros here: the page leaves that check to the chip's boot loader).
 *
 * (Not named *.test.ts: the vitest include glob must not collect it.)
 */
export const ESP32C3 = 0x05;
export const ESP32S3 = 0x09;

/** An image of these segments. */
export function espImage({ chip = ESP32C3, segments = [Uint8Array.from([1, 2, 3, 4])], hash = false }: { chip?: number; segments?: Uint8Array[]; hash?: boolean } = {}): Uint8Array {
  const end = segments.reduce((n, s) => n + 8 + s.length, 24);
  const sumAt = end | 15;
  const out = new Uint8Array(sumAt + 1 + (hash ? 32 : 0));
  const view = new DataView(out.buffer);
  out.set([0xe9, segments.length, 2, 0x2f]);
  view.setUint32(4, 0x403cbf10, true);
  out[12] = chip;
  out[17] = out[18] = 0xff;
  out[23] = hash ? 1 : 0;
  let pos = 24, sum = 0xef;
  for (const s of segments) {
    view.setUint32(pos, 0x3fc88000, true);
    view.setUint32(pos + 4, s.length, true);
    out.set(s, pos + 8);
    for (const b of s) sum ^= b;
    pos += 8 + s.length;
  }
  out[sumAt] = sum;
  return out;
}

/** A program alone, as a build writes it (sketch.ino.bin): ESP-IDF's description of the app first, then `body`. */
export function programAlone(body: Uint8Array | string = "blink", chip = ESP32S3): Uint8Array {
  const words = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const first = new Uint8Array(8 + words.length);
  first.set([0x32, 0x54, 0xcd, 0xab]);
  first.set(words, 8);
  return espImage({ chip, segments: [first], hash: true });
}

/** A partition table of these entries: [type, subtype, offset, size]; type 0 is a program. */
export function partitionTable(...entries: [number, number, number, number][]): Uint8Array {
  const table = new Uint8Array(32 * entries.length + 32).fill(0xff);
  const view = new DataView(table.buffer);
  entries.forEach(([type, subtype, offset, size], i) => {
    table.set([0xaa, 0x50, type, subtype], 32 * i);
    view.setUint32(32 * i + 4, offset, true);
    view.setUint32(32 * i + 8, size, true);
  });
  return table;
}

/** A table that gives the program `size` bytes at 0x10000. */
export const programTable = (size = 0x300000): Uint8Array => partitionTable([1, 2, 0x9000, 0x5000], [0, 0x10, 0x10000, size]);

/** The whole flash as a merged image has it: a boot loader at 0, the table at 0x8000, the program at 0x10000, erased flash between. */
export function mergedImage({ chip = ESP32C3, program = programAlone("blink", chip), table = programTable(), boot = espImage({ chip }) }: { chip?: number; program?: Uint8Array; table?: Uint8Array; boot?: Uint8Array } = {}): Uint8Array {
  const out = new Uint8Array(0x10000 + program.length).fill(0xff);
  out.set(boot, 0);
  out.set(table, 0x8000);
  out.set(program, 0x10000);
  return out;
}
