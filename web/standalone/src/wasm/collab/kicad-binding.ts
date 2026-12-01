import * as Y from "yjs";
import {
  applyDeltaToY,
  deltaFromYEvents,
  deltaToItemsWire,
  isEmptyItemsWireDelta,
  isEmptyKicadDelta,
  itemsWireToDelta,
  itemLibRef,
  kicadItemsMap,
  kicadLibSymbolsMap,
  parseItemsWireDelta,
  repairLayoutY,
  sameKicadItem,
  seedDocToY,
  SEXPR_VERSION_SUPPORTED,
  upsertLibSymbolsToY,
  wireItemUuids,
  wireLibSymbols,
  Y_KDOC_LAYOUT,
  Y_KDOC_META,
  Y_KDOC_REVERT_AT,
  Y_KDOC_REVERT_NONCE,
  Y_KDOC_INITIALIZED,
  Y_KDOC_REVERT_REASON,
  Y_KDOC_SEED_NONCE,
  ydocHasState,
  ydocIsHollow,
  ydocSexprVersion,
  yToItemUnchecked,
  type ItemsWireDelta,
  type KicadDoc,
  type KicadItem,
  type KicadYItems,
  type WireItem,
} from "@pcbjam/shared";
import { clog, cwarn } from "./debug";
import { viewerLocalChange } from "./local-change";

/**
 * The Slot-model collab binding (ysync 0008 Stage B) — the THIN RUNTIME over the
 * shared, transport-unaware building blocks. This module owns exactly what
 * `@pcbjam/shared` must not: the `observeDeep` subscription, the local-origin
 * echo policy, and seed-once authority. Everything data-shaped — wire schemas,
 * wire⇄delta conversion, Y reads/writes — is the shared lib.
 *
 *   DOWN (editor → Y): bridge.onItems(json) → itemsWireToDelta(wire, Y items)
 *                      → applyDeltaToY (transaction tagged with our origin).
 *   UP   (Y → editor): items.observeDeep → skip own origin → deltaFromYEvents
 *                      → deltaToItemsWire (full subtree sexprs) → bridge.applyItems.
 *
 * The bridge speaks the v2 "items" wire: per-item s-expr + parent uuid — the C++
 * exports kicadCollabSnapshotItems / kicadCollabApplyItems / onItems (Stage C).
 * Until those land in the wasm, the binding is exercised by unit tests with a
 * fake editor bridge (kicad-binding.test.ts).
 */

/**
 * Window event fired when the backend rolled this doc back to its last valid
 * state (kicad-validity 0001 B3). detail: { reason?: string; at?: string }.
 */
export const DOC_REVERTED_EVENT = "pcbjam:doc-reverted";

/** The v2 per-item s-expr bridge (Stage C C++ contract), runtime-adapted. */
export interface KicadItemsBridge {
  /** Full current model as an all-`added` ItemsWireDelta JSON. */
  snapshotItems(): string;
  /** Apply a remote ItemsWireDelta JSON (per-item Parse + splice by uuid). */
  applyItems(json: string): void;
  /** Register the local-edit emit hook (Format changed items → JSON). */
  onItems(cb: (json: string) => void): void;
  /**
   * Register the apply-time resolver (ysync 0012 #2): the C++ apply runs
   * deferred on its coroutine queue, so right before executing a payload it
   * hands it back here and applies what the binding returns — the doc's
   * LATEST content for those roots, not the snapshot rendered when the event
   * fired. Optional: an older wasm applies payloads as sent.
   */
  onResolve?(cb: (json: string) => string): void;
}

export interface KicadBinding {
  /**
   * Seed-once join: if the shared doc holds no items this client seeds it —
   * from `seedDoc` (the FULL `KicadDoc` parsed from the opened file via
   * `fileToDoc`; writes meta + layout + items so `docToFile` can regenerate the
   * file from the Y.Doc alone — ysync 0005/0007) when given, else from the
   * editor snapshot (items only). Otherwise the editor adopts the doc (doc
   * authority — local-only roots are removed, doc roots applied). Call once
   * after the doc/provider are connected.
   *
   * `editorMatchesDoc`: the editor's open file WAS materialized from this doc
   * (docToFile — the Y.Doc-load path), so the adopt re-apply would be a no-op
   * full-document blob apply; skip it and just baseline the wasm differ.
   *
   * `loadedView`: the doc's items AS MATERIALIZED (the snapshot the editor
   * actually opened). The provider keeps receiving updates during the
   * asynchronous native open, so "matches" is only true relative to THAT
   * snapshot: with it, seed normalizes only roots untouched since load and
   * catches the editor up on everything that changed (ysync 0012 #1).
   * Without it the caller guarantees the doc did not change since the editor
   * last saw it (the sheet pool's parked-dirty tracking).
   */
  seed(seedDoc?: KicadDoc, opts?: SeedOptions): void;
  destroy(): void;
  /**
   * What the native editor last agreed the items and library definitions were
   * (copies; undefined before seed). The sheet pool keeps it when a sheet
   * PARKS: remote edits to a parked doc never reach its native screen, so this
   * stays the right baseline for that screen's off-sheet writes (sync audit
   * SYNC-02).
   */
  nativeBaseline(): NativeBaseline | undefined;
  /** The underlying kdoc items map (exposed for tests/inspection). */
  readonly items: KicadYItems;
}

/** See `KicadBinding.nativeBaseline`. */
export interface NativeBaseline {
  view: Record<string, KicadItem>;
  libDefs?: Map<string, string>;
}

/**
 * The doc uses an s-expr encoding this build cannot write (ysync 0009 §5's
 * client skew guard). Binding anyway would mix versions in one doc — a v1
 * writer against a v2 doc corrupts the granularity contract — so the bind is
 * REFUSED; the app surfaces this as "update required".
 */
export class SexprVersionError extends Error {
  constructor(readonly version: number) {
    super(
      `update required: document uses s-expr encoding v${version}; ` +
        `this build supports v${SEXPR_VERSION_SUPPORTED.join(", v")}`,
    );
    this.name = "SexprVersionError";
  }
}

export interface SeedOptions {
  editorMatchesDoc?: boolean;
  loadedView?: Record<string, KicadItem>;
  /**
   * `kdoc_libsymbols` keys that changed while no binding was watching (a
   * parked sheet room): the adopt re-applies every root using one, since a
   * definition-only change leaves the item diff empty (2026-09-21 audit).
   */
  refreshLibIds?: Iterable<string>;
}

/** Root ancestor of `uuid` within `view` (cycle-guarded; dangling chains stop). */
function liftRoot(view: Record<string, KicadItem>, uuid: string): string {
  let cur = uuid;
  const seen = new Set<string>();
  while (view[cur]?.parent != null && !seen.has(cur)) {
    seen.add(cur);
    cur = view[cur]!.parent!;
  }
  return cur;
}

/**
 * Roots touched between two item views (ysync 0012 #1): every uuid added,
 * removed or changed between `before` and `after`, lifted to its root in
 * whichever view knows it. A pure content diff — it sees deletion-only
 * transactions that a state-vector comparison would miss.
 */
function changedRootsBetween(
  before: Record<string, KicadItem>,
  after: Record<string, KicadItem>,
): Set<string> {
  const roots = new Set<string>();
  for (const uuid of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[uuid];
    const b = after[uuid];
    if (a && b && sameKicadItem(a, b)) continue;
    if (a) roots.add(liftRoot(before, uuid));
    if (b) roots.add(liftRoot(after, uuid));
  }
  return roots;
}

export function bindKicadCollab(
  doc: Y.Doc,
  bridge: KicadItemsBridge,
  opts?: {
    /**
     * Read-only viewer (read-only-viewer): the binding never writes the Y.Doc —
     * the DOWN hook is inert (zero local-edit pushes even if a wasm gate were
     * bypassed) and seed() skips both seeding branches (a viewer must never
     * author a room). The UP observer and the adopt branch stay live, so
     * remote edits keep rendering. The sync server enforces the same thing
     * server-side; this keeps the client honest and quiet.
     */
    readOnly?: boolean;
    /**
     * Project-relative path of the sheet this binding serves. Stamped on
     * every applyItems envelope so the C++ side can refuse to apply it onto
     * a different (now-active) screen — ysync bug 07 UP side, the 8/28
     * root-items-in-subsheet corruption.
     */
    sheetPath?: string;
  },
): KicadBinding {
  const readOnly = opts?.readOnly === true;
  const sheetPath = opts?.sheetPath;
  const tagged = (wire: ItemsWireDelta): ItemsWireDelta =>
    sheetPath === undefined ? wire : { ...wire, sheet: sheetPath };
  // Version skew guard — callers bind AFTER the provider's initial sync, so the
  // doc's version is authoritative here (an empty room reads as v1 and is
  // stamped CURRENT by the first write). A read-only viewer never writes, but
  // it must not adopt a doc it can't correctly render either, so still guard.
  const version = ydocSexprVersion(doc);
  if (!SEXPR_VERSION_SUPPORTED.includes(version)) throw new SexprVersionError(version);
  const items = kicadItemsMap(doc);
  // Opaque per-instance origin tag so we can distinguish our own writes from peers'.
  const ORIGIN = { local: true };
  // Remote events arriving BEFORE seed() (e.g. the provider's initial state sync)
  // must not stream into the editor item-by-item: the editor already holds the
  // opened file, so that would be a redundant full-document blob apply (observed
  // to trap eeschema's paste path in the real app). seed()'s adopt branch covers
  // everything those early events contained.
  let seeded = false;
  // Flipped by destroy(): the DOWN hook (window.kicadCollab.onItems) can't be
  // unregistered from the C++ side, so a stale emit after destroy — e.g. in the
  // sheet-switch gap, when C++ has already rebaselined to the NEW sheet — must
  // be dropped here or it writes the new sheet's items into the OLD room (bug 07).
  let destroyed = false;
  // Concurrent double-seed arbitration cleanup (bug 06); set by the file-seed branch.
  let detachSeedArbitration: (() => void) | undefined;
  // What the NATIVE editor last agreed the items were (ysync 0012 #2), keyed
  // by doc uuid (post-rekey). Established by seed()'s snapshot, advanced by
  // every local emit and every payload handed to the editor. The DOWN path
  // diffs a local emit against THIS rather than against the doc: a slot the
  // user did not touch is never written, so a peer's concurrent edit to
  // another field of the same root survives the editor's full-subtree emit.
  let nativeView: Record<string, KicadItem> | undefined;
  // The library definitions the NATIVE editor last agreed on (sync audit SYNC-03),
  // lib id → `(symbol …)` text: the snapshot's at seed, then every definition a
  // payload carried once the editor APPLIED it (resolve time — same rule as the
  // native view), and every definition a local emit carried. A local emit writes a
  // definition only when it differs from this: an unchanged definition riding a
  // stale packet (the editor had not applied a peer's newer one yet) must not
  // overwrite the newer doc copy. Undefined ⇒ no baseline yet (write as before).
  let nativeLibDefs: Map<string, string> | undefined;
  const foldLibDefs = (wire: ItemsWireDelta): void => {
    if (!nativeLibDefs) return;
    for (const [id, def] of Object.entries(wireLibSymbols(wire))) nativeLibDefs.set(id, def);
  };
  // A payload handed to the editor is folded into the native view when the
  // editor actually applies it (its resolve callback), never when it is sent:
  // the apply runs deferred behind pending local flushes, and folding early
  // would make the next flush read the user's untouched fields as "changed
  // back". Without a resolver the apply is synchronous, so send == apply.
  const resolves = typeof bridge.onResolve === "function";
  const foldResolved = (resolved: Record<string, KicadItem>, removed: readonly string[]): void => {
    if (!nativeView) return;
    for (const [id, item] of Object.entries(resolved)) nativeView[id] = item;
    for (const id of removed) delete nativeView[id];
  };
  /** Fold `roots` and their subtrees from `view` (a payload sent to the editor). */
  const foldRootsFromView = (
    roots: Iterable<string>,
    view: Record<string, KicadItem>,
    removed: readonly string[],
  ): void => {
    if (!nativeView) return;
    const children = new Map<string, string[]>();
    for (const [id, it] of Object.entries(view)) {
      if (it.parent === null) continue;
      const list = children.get(it.parent) ?? [];
      list.push(id);
      children.set(it.parent, list);
    }
    for (const root of roots) {
      const stack = [root];
      while (stack.length) {
        const id = stack.pop()!;
        const it = view[id];
        if (!it) continue;
        nativeView[id] = it;
        stack.push(...(children.get(id) ?? []));
      }
    }
    for (const id of removed) delete nativeView[id];
  };
  const wireRoots = (wire: ItemsWireDelta): string[] =>
    [...wire.added, ...wire.changed].flatMap((w) => (w.uuid ? [w.uuid] : []));

  /**
   * Plain snapshot of the Y items (the `current`/`view` the conversions need).
   * Unchecked reads (opt 12): this runs on every local emit AND every remote
   * batch; the zod walk of each body tree dominated at scale. The wire parse
   * zod-validates at the trust boundary; seed/materialize keep checked reads.
   */
  const itemsView = (): Record<string, KicadItem> => {
    const view: Record<string, KicadItem> = {};
    items.forEach((ym, uuid) => {
      view[uuid] = yToItemUnchecked(ym);
    });
    return view;
  };

  /** kdoc_libsymbols reader for the apply direction (miss 08). */
  const libDefs = (libId: string): string | undefined =>
    kicadLibSymbolsMap(doc).get(libId);

  // A wire entry the conversion could not resolve to an item (typically the
  // sender serializing an unlifted child → item-less board envelope). The
  // conversion skips it so the rest of the batch survives; log it loudly —
  // this line is also the breadcrumb for the still-open question of how a
  // child reaches the sender's serializer unlifted.
  const warnSkip = (w: { sexpr: string }, err: unknown): void =>
    cwarn("wire entry skipped (un-resolvable):", err, w.sexpr.slice(0, 200));

  // DOWN: local editor change → Y.Doc
  bridge.onItems((json: string) => {
    if (readOnly) {
      // viewer: local state never reaches the doc. That there IS local state means a control
      // got past the lock (fork on edit, the safety net). A closed binding says so too: while
      // a sheet switch waits for its room, and on a sheet that never gets one (a retry, a
      // version this build cannot bind), this hook is the only one the engine has, and the
      // session is as locked as before. The engine reports items for local changes only,
      // never for showing another sheet, so nothing is reported that nobody did.
      viewerLocalChange("items");
      return;
    }
    if (destroyed) return; // stale hook (bug 07) — a destroyed binding is inert
    let wire: ItemsWireDelta;
    try {
      wire = parseItemsWireDelta(json);
    } catch (err) {
      cwarn("⬇ onItems from wasm: UNPARSEABLE", err, json);
      return;
    }
    // This handler runs synchronously inside the C++ emit; a throw escaping it
    // unwinds through embind as a bare pageerror AND discards the whole batch
    // after the sender already rebaselined (the batch-loss bug). Entry-level
    // failures are already skipped inside the conversion; this catch is the
    // backstop for everything else.
    try {
      const resolved: Record<string, KicadItem> = {};
      const view = itemsView();
      const delta = itemsWireToDelta(wire, view, warnSkip, {
        baseline: nativeView,
        resolved,
      });
      // Delete wins (ysync 0012 #2 follow-up): an emitted item that the doc no
      // longer holds but the native view still does is one a peer deleted while
      // that removal sits in the editor's apply queue — the editor touched it
      // in the gap (drift-trio S4 move-vs-delete, CI run 34711238549). Writing
      // it would re-create the root for every peer while the resolved removal
      // takes it out of THIS editor: editor ≠ doc, permanently. Drop it (and any
      // child riding on it); the queued removal folds it out of the native
      // view when it executes. A genuinely new item is in neither, so it
      // still lands; the resolver applies the same policy in the UP direction.
      const concurrentlyDeleted = new Set<string>();
      if (nativeView) {
        for (const it of delta.added) {
          if (!(it.uuid in view) && it.uuid in nativeView) concurrentlyDeleted.add(it.uuid);
        }
        let grew = concurrentlyDeleted.size > 0;
        while (grew) {
          grew = false;
          for (const it of [...delta.added, ...delta.updated]) {
            if (it.parent !== null && concurrentlyDeleted.has(it.parent) && !concurrentlyDeleted.has(it.uuid)) {
              concurrentlyDeleted.add(it.uuid);
              grew = true;
            }
          }
        }
      }
      if (concurrentlyDeleted.size > 0) {
        clog("⬇ onItems (local edit): dropped", concurrentlyDeleted.size, "item(s) a peer deleted meanwhile (delete wins)");
        delta.added = delta.added.filter((it) => !concurrentlyDeleted.has(it.uuid));
        delta.updated = delta.updated.filter((it) => !concurrentlyDeleted.has(it.uuid));
        for (const id of concurrentlyDeleted) delete resolved[id];
      }
      // Library definitions the blob carried (a placed symbol's lib_symbols
      // context — miss 08): store them alongside the items, same transaction —
      // but only the ones the editor actually changed (SYNC-03, nativeLibDefs).
      const carried = wireLibSymbols(wire);
      const defs: Record<string, string> = {};
      for (const [id, def] of Object.entries(carried)) {
        if (nativeLibDefs && nativeLibDefs.get(id) === def) continue;
        defs[id] = def;
      }
      if (nativeLibDefs) for (const [id, def] of Object.entries(carried)) nativeLibDefs.set(id, def);
      if (!isEmptyKicadDelta(delta) || Object.keys(defs).length > 0) {
        clog("⬇ onItems (local edit):", {
          added: delta.added.length,
          updated: delta.updated.length,
          removed: delta.removed.length,
        });
        doc.transact(() => {
          applyDeltaToY(doc, delta, ORIGIN);
          upsertLibSymbolsToY(doc, defs, ORIGIN);
        }, ORIGIN);
      }
      foldResolved(resolved, delta.removed);
    } catch (err) {
      cwarn("⬇ onItems from wasm: batch failed to apply", err);
    }
  });

  /** Hand a Y → editor payload to the bridge and keep the native view honest. */
  const sendToEditor = (wire: ItemsWireDelta, view: Record<string, KicadItem>, why: string): void => {
    clog(`⬆ ${why} → apply to editor:`, {
      added: wire.added.length,
      changed: wire.changed.length,
      removed: wire.removed.length,
    });
    try {
      bridge.applyItems(JSON.stringify(tagged(wire)));
      if (!resolves) {
        foldRootsFromView(wireRoots(wire), view, wire.removed);
        foldLibDefs(wire);
      }
    } catch (err) {
      // Symmetric with the DOWN hook's backstop above (findings C-7): a throw
      // here would otherwise unwind through Yjs's transaction cleanup inside
      // the provider's applyUpdate. Log, then re-surface on a clean stack so
      // the global terminal-error classifier (WasmTool promote) still sees a
      // wasm death — without corrupting the doc's observer bookkeeping.
      cwarn("⬆ remote Y change: apply to editor failed", err);
      const report =
        (globalThis as { reportError?: (e: unknown) => void }).reportError ??
        ((e: unknown) =>
          setTimeout(() => {
            throw e;
          }, 0));
      report(err);
    }
  };

  // UP: remote Y change → editor. The subscription + origin policy live HERE
  // (the runtime); the event→delta computation is the shared default impl.
  const observer = (events: Y.YEvent<Y.Map<unknown>>[], txn: Y.Transaction) => {
    if (txn.origin === ORIGIN) return; // our own echo — ignore
    if (!seeded) return; // pre-seed state sync — seed()'s adopt covers it
    const delta = deltaFromYEvents(items, events);
    if (isEmptyKicadDelta(delta)) return;
    const view = itemsView();
    const wire = deltaToItemsWire(delta, view, libDefs);
    if (isEmptyItemsWireDelta(wire)) return;
    sendToEditor(wire, view, "remote Y change");
  };
  items.observeDeep(observer);

  /** Root items in `view` whose library definition is one of `libIds`. */
  const rootsUsingLibs = (
    view: Record<string, KicadItem>,
    libIds: ReadonlySet<string>,
  ): string[] =>
    Object.entries(view)
      .filter(([, it]) => it.parent === null && libIds.has(itemLibRef(it) ?? ""))
      .map(([uuid]) => uuid);

  // UP, definitions (2026-09-21 audit): a remote change to a library definition
  // whose instances did not change produces no item event, so the editor would
  // keep the old geometry until a reload. Re-apply the roots using it — their
  // payload carries the new definition (libDefs). Roots the item observer
  // already sends in this transaction are left to it. `txn.local` rather than
  // the origin tag: this client's own layout save-sync writes definitions the
  // editor already holds.
  const libs = kicadLibSymbolsMap(doc);
  const onLibs = (ev: Y.YMapEvent<string>, txn: Y.Transaction) => {
    if (txn.local || !seeded) return;
    const view = itemsView();
    type AnyYType = Y.AbstractType<Y.YEvent<Y.AbstractType<unknown>>>;
    const roots = rootsUsingLibs(view, ev.keysChanged).filter((uuid) => {
      const ym = items.get(uuid);
      if (ym && txn.changedParentTypes.has(ym as unknown as AnyYType)) return false;
      return !txn.changed.get(items as unknown as AnyYType)?.has(uuid);
    });
    if (roots.length === 0) return;
    const updated = roots.map((uuid) => ({ uuid, ...view[uuid]! }));
    const wire = deltaToItemsWire({ added: [], updated, removed: [] }, view, libDefs);
    if (isEmptyItemsWireDelta(wire)) return;
    sendToEditor(wire, view, "remote library definition change");
  };
  libs.observe(onLibs);

  // Apply-time resolution (0012 #2): the editor's apply queue hands each
  // payload back right before executing it; answer with the doc's latest
  // content for those roots (a root deleted meanwhile becomes a removal),
  // so a payload that waited behind a local flush never lands stale state.
  bridge.onResolve?.((json: string): string => {
    if (destroyed) return json; // stale hook (bug 07 family): apply as sent
    try {
      const wire = parseItemsWireDelta(json);
      const view = itemsView();
      const removed = [...wire.removed];
      const fresh = (entries: WireItem[]): WireItem[] => {
        const out: WireItem[] = [];
        for (const w of entries) {
          if (!w.uuid) {
            out.push(w); // untagged (older sender): as sent
            continue;
          }
          const now = view[w.uuid];
          if (!now) {
            if (!removed.includes(w.uuid)) removed.push(w.uuid);
            continue;
          }
          if (now.parent !== null) {
            out.push(w); // re-parented meanwhile: its new parent's apply covers it
            continue;
          }
          const re = deltaToItemsWire(
            { added: [], updated: [{ uuid: w.uuid, ...now }], removed: [] },
            view,
            libDefs,
          ).changed[0];
          out.push(re ?? w);
        }
        return out;
      };
      const resolved: ItemsWireDelta = {
        ...wire,
        added: fresh(wire.added),
        changed: fresh(wire.changed),
        removed,
      };
      foldRootsFromView(wireRoots(resolved), view, removed);
      foldLibDefs(resolved);
      return JSON.stringify(resolved);
    } catch (err) {
      cwarn("resolveItems failed - applying the payload as sent", err);
      return json;
    }
  });

  // Layout convergence (ysync 0011 follow-up): a remote merge that lands a
  // second copy of the header block (a layout-only save-sync racing a file
  // seed) would materialize as a file KiCad refuses to load. Repair on every
  // remote layout change and after seed(); peers delete the same entries, so
  // the doc converges to one header. A viewer never writes.
  const layout = doc.getArray(Y_KDOC_LAYOUT);
  const repairLayout = (why: string): void => {
    if (readOnly || destroyed) return;
    try {
      if (repairLayoutY(doc, ORIGIN)) clog(`layout repaired (duplicate header groups) - ${why}`);
    } catch (err) {
      cwarn("layout repair failed", err);
    }
  };
  const onLayout = (_ev: unknown, txn: Y.Transaction) => {
    if (txn.origin === ORIGIN) return;
    repairLayout("remote layout change");
  };
  layout.observe(onLayout);

  // Validity-revert notice (kicad-validity 0001 B3): the backend stamps
  // kdoc_meta.revertNonce when it rolls the doc back to the last valid state
  // (the content itself arrives through the normal item sync above). Watched
  // like seedNonce; surfaced as a window event for the shell's toast. The
  // nonce is deduped so a reconnect replaying the same marker stays silent.
  const revMeta = doc.getMap(Y_KDOC_META);
  let lastRevertNonce = revMeta.get(Y_KDOC_REVERT_NONCE);
  const onRevertMeta = () => {
    const nonce = revMeta.get(Y_KDOC_REVERT_NONCE);
    if (nonce === undefined || nonce === lastRevertNonce) return;
    lastRevertNonce = nonce;
    clog("doc reverted by backend:", revMeta.get(Y_KDOC_REVERT_REASON));
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent(DOC_REVERTED_EVENT, {
          detail: {
            reason: revMeta.get(Y_KDOC_REVERT_REASON),
            at: revMeta.get(Y_KDOC_REVERT_AT),
          },
        }),
      );
    }
  };
  revMeta.observe(onRevertMeta);

  function seed(seedDoc?: KicadDoc, opts?: SeedOptions): void {
    try {
      seedInner(seedDoc, opts);
    } finally {
      repairLayout("post-seed");
    }
  }

  /**
   * Y.Doc-load seed with the materialized snapshot in hand (ysync 0012 #1).
   * The editor holds exactly `loaded`'s content (modulo its own serialization),
   * while the doc may have moved on during the native open. Two steps:
   *  1. normalize (F5) ONLY roots untouched since load — the editor-vs-loaded
   *     delta is pure writer form, so writing it back for those roots is the
   *     documented no-op-or-formatting write; touched roots are skipped (they
   *     re-normalize on their next local edit) so a peer's edit is never
   *     overwritten and a deleted root is never resurrected;
   *  2. catch the editor up with DOC AUTHORITY on every root that changed:
   *     doc-only roots added, changed roots re-applied whole, removed roots
   *     removed — the adopt branch's rules with `loaded` standing in for the
   *     editor, which is exact rather than lossy.
   */
  function seedFromLoadedView(snapshot: string, loaded: Record<string, KicadItem>): void {
    const view = itemsView();
    const changed = changedRootsBetween(loaded, view);

    const wire = parseItemsWireDelta(snapshot);
    const resolved: Record<string, KicadItem> = {};
    const norm = itemsWireToDelta(wire, loaded, warnSkip, { resolved });
    nativeView = resolved;
    nativeLibDefs = new Map(Object.entries(wireLibSymbols(wire)));
    if (!readOnly) {
      const untouched = (uuid: string, parent: string | null): boolean =>
        !changed.has(liftRoot(loaded, parent ?? uuid)) &&
        !changed.has(liftRoot(view, parent ?? uuid));
      const local = {
        added: norm.added.filter((it) => untouched(it.uuid, it.parent)),
        updated: norm.updated.filter((it) => untouched(it.uuid, it.parent)),
        removed: norm.removed.filter((uuid) => untouched(uuid, loaded[uuid]?.parent ?? null)),
      };
      if (!isEmptyKicadDelta(local)) {
        clog(
          `seed: normalizing ${local.updated.length} body(ies) to the editor's form ` +
            `(${changed.size} root(s) changed since load skipped)`,
        );
        applyDeltaToY(doc, local, ORIGIN);
      }
    }

    if (changed.size === 0) return;
    const added: Array<{ uuid: string } & KicadItem> = [];
    const updated: Array<{ uuid: string } & KicadItem> = [];
    const removed: string[] = [];
    for (const root of changed) {
      const now = view[root];
      if (now && now.parent === null) {
        (root in loaded ? updated : added).push({ uuid: root, ...now });
      } else if (!now && loaded[root]?.parent === null) {
        removed.push(root);
      }
      // A root that became a child is covered by its new parent's re-apply.
    }
    const catchUp = deltaToItemsWire({ added, updated, removed }, view, libDefs);
    clog(
      `seed: doc changed during load → catching up:`,
      `+${catchUp.added.length} ~${catchUp.changed.length} -${catchUp.removed.length}`,
    );
    if (!isEmptyItemsWireDelta(catchUp)) {
      bridge.applyItems(JSON.stringify(tagged(catchUp)));
      if (!resolves) foldRootsFromView(wireRoots(catchUp), view, catchUp.removed);
    }
  }

  function seedInner(seedDoc?: KicadDoc, opts?: SeedOptions): void {
    seeded = true; // open the UP gate; everything below runs synchronously
    // `ydocHasState` (meta + layout + items), NOT `items.size`: a populated
    // drawing sheet (pl_editor .kicad_wks) has zero uuid items, so an items-only
    // check would mis-classify a seeded room as empty and re-seed/clobber it.
    // A HOLLOW doc (layout/meta, zero items, never seeded — a save-all's
    // layout sync into a room nobody had entered) counts as empty here:
    // adopting it would remove every item on the sheet the editor just
    // showed (the "subsheet renders then goes blank" bug), and a file
    // materialized from it is title-block-only.
    const hollow = ydocIsHollow(doc);
    if (hollow) clog("seed: doc is HOLLOW (layout only, never seeded) → treating as empty");
    if (opts?.editorMatchesDoc && ydocHasState(doc) && !hollow) {
      // The editor opened exactly this doc's content (Y.Doc-load path): no
      // adopt apply needed. snapshotItems() still runs to BASELINE the wasm
      // differ — otherwise the first local edit would re-emit the full model.
      clog(`seed: editor matches doc (${items.size} item(s)) → baseline only, no apply`);
      try {
        const snapshot = bridge.snapshotItems();
        if (opts.loadedView) {
          seedFromLoadedView(snapshot, opts.loadedView);
          return;
        }
        // A doc seeded server-side (load-path-rework 0004 §2.4: the runner
        // installs the resaved upload as the ydoc) carries kicad-cli's
        // serialization of each body, not this writer's. Same normalization
        // as the file-seed branch below: re-upsert in the editor's form so
        // drift-compare and upsertYItem's no-op skip see identical bodies.
        // Identical bodies cost nothing; a viewer never writes. Without a
        // loaded snapshot the caller vouches that the doc has not changed
        // since the editor last saw it (sheet pool: parked-dirty tracking).
        const wire = parseItemsWireDelta(snapshot);
        const resolved: Record<string, KicadItem> = {};
        const local = itemsWireToDelta(wire, itemsView(), warnSkip, { resolved });
        nativeView = resolved;
        nativeLibDefs = new Map(Object.entries(wireLibSymbols(wire)));
        if (!readOnly && !isEmptyKicadDelta(local)) {
          clog(
            `seed: normalizing ${local.updated.length} server-serialized body(ies) to the editor's form`,
          );
          applyDeltaToY(doc, local, ORIGIN);
        }
      } catch (err) {
        cwarn("seed: snapshotItems baseline failed", err);
      }
      return;
    }
    if ((!ydocHasState(doc) || hollow) && seedDoc) {
      if (readOnly) {
        // A viewer never authors a room. The editor keeps showing the file it
        // opened; when a writer later seeds this room, the (now-open) UP
        // observer streams their state in.
        clog("seed: read-only viewer on an empty room - not seeding");
        return;
      }
      // First tab, file-seeded: write the FULL doc (meta + layout + items) so
      // the Y.Doc — not the editor snapshot — is the lossless source of truth
      // (the file is recoverable via docToFile). The editor already opened the
      // same file, so no applyItems is needed.
      clog(
        `seed: doc empty → SEEDING from file (${Object.keys(seedDoc.items).length} item(s), root ${seedDoc.root})`,
      );
      // Arbitrated seed (bug 06): the empty-room check above is check-then-act,
      // so a peer may be seeding concurrently. seedDocToY stamps our nonce; if a
      // FOREIGN nonce wins the meta LWW merge, our layout inserts are retracted
      // (kdoc_items converges per key on its own) leaving the winner's single
      // clean sequence.
      const nonce = `${doc.clientID}:${Math.random().toString(36).slice(2)}`;
      const retract = seedDocToY(seedDoc, doc, ORIGIN, nonce);
      const meta = doc.getMap(Y_KDOC_META);
      const onMeta = () => {
        const winner = meta.get(Y_KDOC_SEED_NONCE);
        if (winner !== undefined && winner !== nonce) {
          detachSeedArbitration?.();
          detachSeedArbitration = undefined;
          retract();
          clog("seed: concurrent double-seed lost LWW - retracted our layout inserts");
        }
      };
      meta.observe(onMeta);
      detachSeedArbitration = () => meta.unobserve(onMeta);
      // snapshotItems() does double duty here. Its side effects register the
      // C++ change listener (bug 01 — without it this tab would receive but
      // never SEND) and rebaseline the wasm differ. Its RESULT re-upserts the
      // item bodies in the EDITOR's serialization: the file's formatting and
      // the writer's normalized output can differ textually, and every future
      // emit/drift-compare uses the writer's form — keeping file-formatted
      // bodies would false-positive drift-detect on every file-seeded room
      // and defeat upsertYItem's no-op skip. Meta + layout stay file-derived.
      try {
        const wire = parseItemsWireDelta(bridge.snapshotItems());
        const resolved: Record<string, KicadItem> = {};
        const local = itemsWireToDelta(wire, itemsView(), warnSkip, { resolved });
        nativeView = resolved;
        nativeLibDefs = new Map(Object.entries(wireLibSymbols(wire)));
        if (!isEmptyKicadDelta(local)) applyDeltaToY(doc, local, ORIGIN);
      } catch (err) {
        cwarn("seed: post-file-seed baseline failed", err);
      }
      return;
    }

    let wire: ItemsWireDelta;
    try {
      wire = parseItemsWireDelta(bridge.snapshotItems());
    } catch (err) {
      cwarn("seed: snapshotItems unparseable", err);
      return;
    }

    const hasState = ydocHasState(doc) && !hollow;

    if (!hasState) {
      if (readOnly) {
        clog("seed: read-only viewer on an empty room - not snapshot-seeding");
        return;
      }
      // First tab, no file source: seed the shared doc from the editor model.
      const resolved: Record<string, KicadItem> = {};
      const local = itemsWireToDelta(wire, {}, warnSkip, { resolved });
      nativeView = resolved;
      nativeLibDefs = new Map(Object.entries(wireLibSymbols(wire)));
      clog(`seed: doc empty → SEEDING from editor snapshot (${local.added.length} item(s))`);
      doc.transact(() => {
        applyDeltaToY(doc, local, ORIGIN);
        upsertLibSymbolsToY(doc, wireLibSymbols(wire), ORIGIN);
        // Stamp the seed markers like the file path does: a seeded-then-emptied
        // sheet must stay distinguishable from a hollow one (ydocIsHollow).
        const meta = doc.getMap(Y_KDOC_META);
        meta.set(Y_KDOC_SEED_NONCE, `${doc.clientID}:${Math.random().toString(36).slice(2)}`);
        meta.set(Y_KDOC_INITIALIZED, true);
      }, ORIGIN);
      return;
    }

    // Joining a populated doc: the editor adopts it (seed-once authority, same
    // rationale as the scalar reconciler §2 — divergent local uuids from a
    // never-saved cold open must yield to the doc's identity). Diff the editor
    // snapshot against the doc VIEW and apply only the DIFFERENCE (opt 13):
    // identical items cost nothing, the apply commit (and its undo entry — the
    // adopt undo-bomb, miss 09) shrinks to the real changed set, and a clean
    // rebind degrades to baseline-only.
    const view = itemsView();
    const resolved: Record<string, KicadItem> = {};
    const editorDelta = itemsWireToDelta(wire, view, warnSkip, { resolved }); // editor state vs doc view
    nativeView = resolved;
    nativeLibDefs = new Map(Object.entries(wireLibSymbols(wire)));
    const editorUuids = wireItemUuids(wire, warnSkip);

    // Doc authority, inverted per class:
    //  - doc-only ROOTS → add to the editor (their sexprs embed descendants;
    //    a doc-only CHILD makes its shared parent's body differ → covered below);
    //  - items that DIFFER → re-apply the doc's version, lifted to their root
    //    (the C++ upsert replaces roots; a bare child apply would mis-parent);
    //  - editor-only ROOTS → remove (editor-only children disappear with their
    //    parent's re-apply).
    const liftToRoot = (uuid: string): string => {
      let cur = uuid;
      while (view[cur]?.parent != null) cur = view[cur]!.parent!;
      return cur;
    };
    const docOnly = Object.entries(view)
      .filter(([uuid, it]) => it.parent === null && !editorUuids.has(uuid))
      .map(([uuid, it]) => ({ uuid, ...it }));
    const changedRoots = [
      ...new Set([
        ...editorDelta.updated.filter((it) => it.uuid in view).map((it) => liftToRoot(it.uuid)),
        // Definition-only changes while unwatched leave the item diff empty.
        ...rootsUsingLibs(view, new Set(opts?.refreshLibIds ?? [])).filter((uuid) =>
          editorUuids.has(uuid),
        ),
      ]),
    ]
      .filter((uuid) => !docOnly.some((it) => it.uuid === uuid))
      .map((uuid) => ({ uuid, ...view[uuid]! }));
    const removed = editorDelta.added
      .filter((it) => it.parent === null && !(it.uuid in view))
      .map((it) => it.uuid);

    const adoptWire = deltaToItemsWire(
      { added: docOnly, updated: changedRoots, removed },
      view,
      libDefs,
    );

    clog(
      `seed: doc has ${items.size} item(s) → ADOPTING diff:`,
      `+${adoptWire.added.length} ~${adoptWire.changed.length} -${adoptWire.removed.length}`,
    );
    if (isEmptyItemsWireDelta(adoptWire)) return; // editor already matches — baseline only
    bridge.applyItems(JSON.stringify(tagged(adoptWire)));
    if (!resolves) foldRootsFromView(wireRoots(adoptWire), view, adoptWire.removed);
  }

  return {
    seed,
    nativeBaseline: () =>
      nativeView
        ? { view: { ...nativeView }, ...(nativeLibDefs ? { libDefs: new Map(nativeLibDefs) } : {}) }
        : undefined,
    destroy: () => {
      destroyed = true; // gates the DOWN hook — see bug 07 note above
      layout.unobserve(onLayout);
      detachSeedArbitration?.();
      detachSeedArbitration = undefined;
      items.unobserveDeep(observer);
      libs.unobserve(onLibs);
      revMeta.unobserve(onRevertMeta);
    },
    items,
  };
}

// ── Live wasm adapter ─────────────────────────────────────────────────────────

/** The Stage C Module exports + window hook, as the browser exposes them. */
export interface KicadItemsModule {
  kicadCollabSnapshotItems(): string;
  kicadCollabApplyItems(json: string): void;
}

export interface KicadItemsWindow {
  kicadCollab?: {
    onItems?: (json: string) => void;
    /** Apply-time payload resolver (0012 #2) — see `KicadItemsBridge.onResolve`. */
    resolveItems?: (json: string) => string;
  };
}

/** Adapt a live wasm Module + window to the bridge interface. */
export function moduleItemsBridge(
  mod: KicadItemsModule,
  win: KicadItemsWindow,
): KicadItemsBridge {
  return {
    snapshotItems: () => mod.kicadCollabSnapshotItems(),
    applyItems: (json) => mod.kicadCollabApplyItems(json),
    onItems: (cb) => {
      // Preserve any sibling hooks (e.g. the legacy onDelta) on the global.
      win.kicadCollab = { ...win.kicadCollab, onItems: cb };
    },
    onResolve: (cb) => {
      win.kicadCollab = { ...win.kicadCollab, resolveItems: cb };
    },
  };
}
