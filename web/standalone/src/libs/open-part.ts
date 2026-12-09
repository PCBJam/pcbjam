/**
 * `?part=<LIBRARY>:<NAME>` on a part editor's page: the symbol or footprint is loaded once the
 * editor is up, as a double click on it in the library tree would. A link to a part can then
 * open it (the AI chat's "Open" beside a part it drew).
 *
 * The engine's own call (kicadSymbolPartOpen / kicadFootprintPartOpen) refuses while the editor
 * is still opening, and answers NOT_FOUND until the part's library has been read, so the call is
 * tried again for a while. It never replaces a part that has unsaved changes.
 */
export interface OpenPartModule {
  kicadSymbolPartOpen?(lib: string, name: string): string;
  kicadFootprintPartOpen?(lib: string, name: string): string;
  kicadPluginEditStatus?(operation: number): string;
}

export interface PartRef {
  lib: string;
  name: string;
}

/** The part a page's query names, for a part editor; null otherwise. */
export function partFromSearch(tool: string, search: string): (PartRef & { kind: "symbol" | "footprint" }) | null {
  const kind = tool === "symbol_editor" ? "symbol" : tool === "footprint_editor" ? "footprint" : null;
  if (!kind) return null;
  const part = new URLSearchParams(search).get("part") ?? "";
  const at = part.indexOf(":");
  if (at <= 0 || at === part.length - 1 || part.length > 400) return null;
  return { kind, lib: part.slice(0, at), name: part.slice(at + 1) };
}

/** Codes that pass with time: the editor is still coming up, or the library is not read yet. */
const LATER = new Set(["NO_EDITOR", "BUSY", "EDIT_PENDING", "NOT_FOUND"]);

export interface OpenPartOptions {
  module: () => OpenPartModule | undefined;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  /** Gives up after this long (a name that does not exist never opens). */
  timeoutMs?: number;
  stopped?: () => boolean;
}

/** Loads the part; resolves to "opened", or the code it gave up on. */
export async function openPart(part: PartRef & { kind: "symbol" | "footprint" }, o: OpenPartOptions): Promise<string> {
  const timeout = o.timeoutMs ?? 90_000;
  let last = "NO_EDITOR";
  for (let waited = 0; waited < timeout && !o.stopped?.(); waited += 1500) {
    const mod = o.module();
    const open = part.kind === "symbol" ? mod?.kicadSymbolPartOpen : mod?.kicadFootprintPartOpen;
    if (!mod || !open || !mod.kicadPluginEditStatus) return "NO_BINDING";
    const started = JSON.parse(open.call(mod, part.lib, part.name)) as { ok?: boolean; code?: string; operation?: number };
    if (started.ok && started.operation) {
      let result: { status?: string; code?: string } = { status: "queued" };
      for (let i = 0; i < 400 && result.status === "queued"; i++) {
        await o.sleep(50);
        result = JSON.parse(mod.kicadPluginEditStatus(started.operation)) as { status?: string; code?: string };
      }
      if (result.status === "applied") return "opened";
      last = result.code ?? result.status ?? "FAILED";
    } else last = started.code ?? "FAILED";
    if (!LATER.has(last)) break;
    await o.sleep(1500);
  }
  o.log(`[open-part] ${part.lib}:${part.name} was not opened: ${last}`);
  return last;
}
