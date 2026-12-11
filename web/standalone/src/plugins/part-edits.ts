/**
 * The part open in a library editor, for a plugin (`library.current` / `library.apply`): the
 * symbol editor's symbol, whether that editor is the page's tool or a window opened from the
 * schematic editor (the engine finds the frame). A read answers the symbol as shown, unsaved
 * changes included; an apply replaces it with a changed body as ONE undo step and saves
 * nothing. The engine refuses an apply made from an older read (`rev`), a body it cannot parse,
 * another symbol's name, and a derived symbol. The receipt is polled like a plugin edit's.
 */
export type PartKind = 'symbol' | 'footprint';
export interface PartModule {
  kicadSymbolPartRead(): string;
  kicadSymbolPartApply(json: string): string;
  /** The footprint editor's side: absent on an engine built before it. */
  kicadFootprintPartRead?(): string;
  kicadFootprintPartApply?(json: string): string;
  /** KiCad's own check of the part on screen, and select-and-zoom: absent on an engine built before them. */
  kicadSymbolPartCheck?(): string;
  kicadSymbolPartShow?(json: string): string;
  kicadFootprintPartCheck?(): string;
  kicadFootprintPartShow?(json: string): string;
  /** The editor's own Save on the open part: absent on an engine built before it. */
  kicadSymbolPartSave?(): string;
  kicadFootprintPartSave?(): string;
  kicadPluginEditStatus(operation: number): string;
  kicadCancelPluginEdit?(operation: number): boolean;
}
export interface PartApplyRequest { kind: PartKind; label: string; body: string; rev: string }

const MESSAGES: Record<string, string> = {
  NO_EDITOR: 'Nothing is open in that editor',
  STALE: 'The part changed in the editor since it was read; read it again',
  INVALID: 'KiCad cannot read the changed part, or it has another name',
  TOOL_ACTIVE: 'The editor is busy: finish the current tool first',
  DERIVED: 'A derived symbol takes its pins and drawing from its parent: only its fields can be changed here',
  NOT_FOUND: 'None of those pins, pads or items is in the part on screen',
  READ_ONLY: 'This editor is read-only',
  BUSY: 'The editor is opening a file',
  EDIT_PENDING: 'Another edit is still being applied',
  FAILED: 'The editor stopped while applying the change; nothing may have changed',
  STILL_RUNNING: 'The editor is still applying the change after 30 s; it may still land, as one undo step',
};
export const partError = (code: string) => Object.assign(new Error(MESSAGES[code] ?? 'The part could not be changed'), { code });

export function partModule(): PartModule | null {
  const mod = (window as unknown as { Module?: Partial<PartModule> }).Module;
  return typeof mod?.kicadSymbolPartRead === 'function' && typeof mod.kicadSymbolPartApply === 'function' && typeof mod.kicadPluginEditStatus === 'function' ? (mod as PartModule) : null;
}

/** The part on screen (`{open: false}` when its editor shows none, or is not open). */
export function readPart(mod: PartModule, kind: PartKind): Record<string, unknown> {
  const reader = kind === 'footprint' ? mod.kicadFootprintPartRead : mod.kicadSymbolPartRead;
  if (!reader) return { open: false };
  const answer = JSON.parse(reader.call(mod)) as { ok?: boolean; code?: string } & Record<string, unknown>;
  if (!answer.ok) {
    if (answer.code === 'NO_EDITOR') return { open: false };
    throw partError(answer.code ?? 'FAILED');
  }
  const { ok: _ok, ...part } = answer;
  return part;
}

/** KiCad's own check of the part on screen: `{open: false}` when its editor shows none, or the engine has no such check. */
export function checkPart(mod: PartModule, kind: PartKind): Record<string, unknown> {
  const check = kind === 'footprint' ? mod.kicadFootprintPartCheck : mod.kicadSymbolPartCheck;
  if (!check) return { open: false, unsupported: true };
  const answer = JSON.parse(check.call(mod)) as { ok?: boolean; code?: string } & Record<string, unknown>;
  if (!answer.ok) {
    if (answer.code === 'NO_EDITOR') return { open: false };
    throw partError(answer.code ?? 'FAILED');
  }
  const { ok: _ok, ...rest } = answer;
  return rest;
}

/** Selects pins (a symbol) or pads and items (a footprint) of the part on screen and zooms to them. Changes nothing. */
export async function showPart(mod: PartModule, request: { kind: PartKind; pins?: string[]; pads?: string[]; uuids?: string[]; property?: string; rulers?: Array<[number, number, number, number]>; clear?: boolean }, signal: AbortSignal): Promise<{ status: 'shown'; shown: number }> {
  signal.throwIfAborted();
  const show = request.kind === 'footprint' ? mod.kicadFootprintPartShow : mod.kicadSymbolPartShow;
  if (!show) throw partError('NO_EDITOR');
  const started = JSON.parse(show.call(mod, JSON.stringify(request.kind === 'footprint' ? { pads: request.pads ?? [], uuids: request.uuids ?? [], ...(request.property ? { property: request.property } : {}), ...(request.rulers?.length ? { rulers: request.rulers } : {}), ...(request.clear ? { clear: true } : {}) } : { pins: request.pins ?? [] })));
  if (!started.ok || !Number.isSafeInteger(started.operation) || started.operation <= 0) throw partError(started.code ?? 'INVALID');
  const id: number = started.operation;
  for (let i = 0; i < 400; i++) {
    const result = JSON.parse(mod.kicadPluginEditStatus(id));
    if (result.status === 'applied') return { status: 'shown', shown: Number(result.shown ?? 0) };
    if (result.status === 'error') throw partError(result.code);
    if (result.status !== 'queued') throw partError('FAILED');
    await new Promise((resolve) => setTimeout(resolve, 25));
    if (signal.aborted) {
      mod.kicadCancelPluginEdit?.(id);
      signal.throwIfAborted();
    }
  }
  throw partError('STILL_RUNNING');
}

/** Saves the part on screen as the editor's own Save does; answers whether anything is still unsaved (a dialog the person closed). */
export async function savePart(mod: PartModule, kind: PartKind, signal: AbortSignal): Promise<{ status: 'saved'; modified: boolean }> {
  signal.throwIfAborted();
  const save = kind === 'footprint' ? mod.kicadFootprintPartSave : mod.kicadSymbolPartSave;
  if (!save) throw partError('NO_EDITOR');
  const started = JSON.parse(save.call(mod));
  if (!started.ok || !Number.isSafeInteger(started.operation) || started.operation <= 0) throw partError(started.code ?? 'INVALID');
  const id: number = started.operation;
  // A save can stop at a dialog of KiCad's (a new part's library): it is waited for, not timed out early.
  for (let i = 0; i < 4800; i++) {
    const result = JSON.parse(mod.kicadPluginEditStatus(id));
    if (result.status === 'applied') return { status: 'saved', modified: result.modified === true };
    if (result.status === 'error') throw partError(result.code);
    if (result.status !== 'queued') throw partError('FAILED');
    await new Promise((resolve) => setTimeout(resolve, 25));
    signal.throwIfAborted();
  }
  throw partError('STILL_RUNNING');
}

/** Applies the changed body and resolves once the undo step is made. */
export async function applyPart(mod: PartModule, request: PartApplyRequest, signal: AbortSignal): Promise<{ status: 'applied'; rev: string }> {
  signal.throwIfAborted();
  const apply = request.kind === 'footprint' ? mod.kicadFootprintPartApply : mod.kicadSymbolPartApply;
  if (!apply) throw partError('NO_EDITOR');
  const started = JSON.parse(apply.call(mod, JSON.stringify({ body: request.body, label: request.label, rev: request.rev })));
  if (!started.ok || !Number.isSafeInteger(started.operation) || started.operation <= 0) throw partError(started.code ?? 'INVALID');
  const id: number = started.operation;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, outcome?: { status: 'applied'; rev: string }) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(deadline);
      signal.removeEventListener('abort', abort);
      error ? reject(error) : resolve(outcome!);
    };
    // Only a queued apply can be withdrawn; one that started finishes and is one undo step.
    const withdraw = (code: string) => {
      if (mod.kicadCancelPluginEdit?.(id)) finish(Object.assign(new Error(code === 'TIMEOUT' ? 'The editor did not apply the change in time' : 'The change was cancelled'), { code }));
      else if (code === 'TIMEOUT') finish(partError('STILL_RUNNING'));
    };
    const abort = () => withdraw('CANCELLED');
    const deadline = setTimeout(() => withdraw('TIMEOUT'), 30000);
    const poll = setInterval(() => {
      try {
        const result = JSON.parse(mod.kicadPluginEditStatus(id));
        if (result.status === 'applied') finish(undefined, { status: 'applied', rev: String(result.rev ?? '') });
        else if (result.status === 'error') finish(partError(result.code));
        else if (result.status === 'cancelled') finish(Object.assign(new Error('The change was cancelled'), { code: 'CANCELLED' }));
        else if (result.status !== 'queued') finish(Object.assign(new Error('The change expired'), { code: 'EXPIRED' }));
      } catch (error) {
        finish(error instanceof Error ? error : new Error('The part could not be changed'));
      }
    }, 25);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}
