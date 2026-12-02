/**
 * The icon archive and the engine's start.
 *
 * KiCad draws its toolbar icons from one archive, `images.tar.gz`. The boot
 * downloads it beside the engine's wasm and writes it into the engine's file
 * system in preRun. That write happens once, and KiCad reads the archive once,
 * at its start: an archive that arrives later is of no use to that page.
 *
 * On a first visit the wasm is the slower download. On a second load the wasm
 * comes from the browser's cache and is ready first: KiCad then found no
 * archive, said so in an error box, and drew every toolbar button as a question
 * mark until the next reload.
 *
 * So the START of a compiled engine waits for the archive's download to end,
 * with a limit ({@link ICONS_WAIT_MS}): after it the engine starts without
 * icons, as it did before, so a download that hangs cannot keep the editor
 * from opening. The download and the compile still run side by side.
 */

/** How the wait before the start ended. */
export type IconWaitEnd = "ready" | "failed" | "timeout";

export interface IconArchiveGate {
  /** The archive, once its download has ended well. Null before that, and after a failure. */
  bytes(): Uint8Array | null;
  /**
   * The engine is compiled and about to start. Through at once when the
   * download has ended, well or not; else when it ends, or after the limit.
   * `onWait` is called when there is something to wait for.
   */
  beforeStart(onWait?: () => void): Promise<IconWaitEnd>;
}

export function iconArchiveGate(
  download: Promise<Uint8Array>,
  limitMs: number,
  log: (line: string) => void,
): IconArchiveGate {
  let end: "ready" | "failed" | null = null;
  let data: Uint8Array | null = null;
  const ended = (): "ready" | "failed" | null => end;
  const settled = download.then(
    (bytes) => {
      data = bytes;
      end = "ready";
      log(`[boot] prefetched images.tar.gz (${bytes.length} bytes)`);
    },
    (err: unknown) => {
      end = "failed";
      log(`[boot] images.tar.gz prefetch failed: ${String(err)}`);
    },
  );
  return {
    bytes: () => data,
    async beforeStart(onWait) {
      const already = ended();
      if (already) return already;
      log("[boot] the engine is ready before images.tar.gz: its start waits for the download");
      onWait?.();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        settled,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, limitMs);
        }),
      ]);
      clearTimeout(timer);
      const now = ended();
      if (now) return now;
      log(`[boot] images.tar.gz did not arrive within ${limitMs} ms: the engine starts without its icons`);
      return "timeout";
    },
  };
}
