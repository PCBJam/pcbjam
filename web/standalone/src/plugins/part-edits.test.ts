import { describe, expect, it } from 'vitest';
import { applyPart, readPart, type PartModule } from './part-edits';

function engine(over: Partial<PartModule> = {}, statuses: string[] = ['{"status":"queued"}', '{"status":"applied","added":0,"changed":1,"removed":0,"rev":"00000000000000ff"}']): PartModule & { applied: string[] } {
  const applied: string[] = [];
  let polls = 0;
  return {
    applied,
    kicadSymbolPartRead: () => JSON.stringify({ ok: true, open: true, kind: 'symbol', lib: 'L', name: 'N', body: '(kicad_symbol_lib)', rev: '00000000000000aa', modified: false, readOnly: false, fromSchematic: false }),
    kicadSymbolPartApply: (json) => (applied.push(json), '{"ok":true,"operation":7}'),
    kicadPluginEditStatus: () => statuses[Math.min(polls++, statuses.length - 1)]!,
    kicadCancelPluginEdit: () => false,
    ...over,
  };
}

describe('the library editor part for a plugin', () => {
  it('reads the part without the engine\'s ok flag', () => {
    expect(readPart(engine(), 'symbol')).toMatchObject({ open: true, lib: 'L', name: 'N', rev: '00000000000000aa' });
    expect(readPart(engine(), 'symbol')).not.toHaveProperty('ok');
  });

  it('no symbol editor is "nothing open", any other refusal throws its code', () => {
    expect(readPart(engine({ kicadSymbolPartRead: () => '{"ok":false,"code":"NO_EDITOR"}' }), 'symbol')).toEqual({ open: false });
    expect(() => readPart(engine({ kicadSymbolPartRead: () => '{"ok":false,"code":"FAILED"}' }), 'symbol')).toThrow(/stopped/);
  });

  it('applies and resolves with the new rev once the receipt says applied', async () => {
    const mod = engine();
    const out = await applyPart(mod, { kind: 'symbol', label: 'AI: fix', body: '(x)', rev: '00000000000000aa' }, new AbortController().signal);
    expect(out).toEqual({ status: 'applied', rev: '00000000000000ff' });
    expect(JSON.parse(mod.applied[0]!)).toEqual({ body: '(x)', label: 'AI: fix', rev: '00000000000000aa' });
  });

  it('a refusal at the start and an error receipt both carry the engine\'s code', async () => {
    const signal = new AbortController().signal;
    await expect(applyPart(engine({ kicadSymbolPartApply: () => '{"ok":false,"code":"EDIT_PENDING"}' }), { kind: 'symbol', label: 'l', body: 'b', rev: 'r' }, signal)).rejects.toMatchObject({ code: 'EDIT_PENDING' });
    await expect(applyPart(engine({}, ['{"status":"error","code":"STALE","ids":[]}']), { kind: 'symbol', label: 'l', body: 'b', rev: 'r' }, signal)).rejects.toMatchObject({ code: 'STALE', message: expect.stringMatching(/read it again/) });
  });
});
