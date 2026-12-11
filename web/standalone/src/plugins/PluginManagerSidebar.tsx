import * as React from 'react';
import type * as Y from 'yjs';
import { Puzzle, X, Trash2, BookOpen, ExternalLink } from 'lucide-react';
import { AI_CHAT_PLUGIN, BUILTIN, hostedPlugins, packageHost, pluginKey, pluginPanelKey, type Descriptor, type PluginCatalog, type PluginView } from './plugin-catalog';
import { AiTrialStrip } from '@/components/whats-new/AiOfferPanel';
import { PluginFloatingPanel } from './PluginFloatingPanel';
import { getLocalSelection, subscribeLocalSelection } from '@/wasm/collab/local-selection';
import { inspectorSnapshot, type InspectorSnapshot } from './board-inspector-projection';
import { placementModule, validatePlacement, placeClipboard } from './placement';
import { applyEdit, editError, editModule, editSize, validateEdit } from './edits';
import { applyPart, checkPart, partError, partModule, readPart, savePart, showPart } from './part-edits';
import { showPluginActivity } from '@/wasm/collab/presence';
import { EDIT_LIMITS } from '@pcbjam/plugin-platform/api';
import { selectModule, selectItems } from './selection';
import { geometryModule, openGeometry } from './board-geometry';
import { browserExportsAvailable, runBrowserExports } from './browser-exports';
import { createDocumentAPI } from './document-api';
import { sessionIdentity } from '@/lib/session-identity';
import { API_BASE_URL, PLUGIN_DOCS_URL } from '@/lib/config';
import { downloadBytes } from '@/lib/download';
import { verifyPluginAccount } from './verify-account';
import { mountRemoteProvider, type PartRequest, type RemoteProviderHandle } from '@/remote-provider/host';
import { savePartAndPlace } from '@/libs/save-part';
import { providerPermissions } from '@pcbjam/plugin-platform/remote-provider-contract.mjs';
import { isHostedUi } from '@pcbjam/plugin-platform/hosted-ui-contract.mjs';
import { approvalOrder, LIBRARY_EDITOR_DOCUMENTS } from '@pcbjam/shared';
import { updatePcb } from './update-pcb';
import { liveAccess } from '@/wasm/live-access';
import { useThemeValue } from '@/lib/theme';
import { pickPoint } from './pick-point';
import { clearHighlight, highlight } from './highlight';
import { frameView, hierarchyRefs } from './frame';
import { directPermissions } from '@pcbjam/plugin-platform/network-contract.mjs';
import { KICAD_VERSION_DIR } from '@/wasm/constants';
import { useTrustedPrompt } from '@/overlay/trusted-prompts';
import { pluginSheetAdapter, pluginTourAdapter } from '@/overlay/plugin-tours';
import { pluginPartSaver, type PluginPartSummary } from './plugin-parts';
import { panelToReopen, readPluginPanel, rememberPluginPanel } from './panel-memory';
import { Button, Code, Tip } from "@pcbjam/ui";

interface InspectorHost {
  mountEditorPlugin(container: HTMLElement, options: {
    snapshot(scope: 'selection' | 'board'): InspectorSnapshot; signal: AbortSignal; onDisconnected(): void;
  }): Promise<{ dispose(): void }>;
}
// The confirmation authorizes the operation that matches what is being saved, from a closed table,
// never a method name carried in the request.
const SAVE_METHODS = { text: 'files.save', html: 'files.saveHtml', image: 'files.saveImage', archive: 'files.saveBundle' } as const;
type Prompt = {kind:'external';url:string;site:string;finish(value:{status:'opened'|'cancelled'}):void;signal:AbortSignal;authorize():Promise<void>}
  | {kind:'download';name:string;content:'text'|'html'|'image'|'archive';bytes:Uint8Array;finish(value:{status:'download-requested'|'cancelled'}):void;signal:AbortSignal;authorize():Promise<void>}
  | { kind: 'file'; extensions: string[]; finish(file: File | null): void }
  | { kind: 'placement'; label: string; sexpr: string; finish(value: { status: string }): void;fail(error:Error):void;signal:AbortSignal;authorize():Promise<void> }
  // A remote provider's part: the bytes are already verified; the user confirms the library write.
  | { kind: 'part'; request: PartRequest; finish(accept: boolean): void }
  // A QuickJS plugin's own part (parts.save): the user confirms the write into the plugin's team library.
  | { kind: 'pluginPart'; part: PluginPartSummary; finish(accept: boolean): void }
  // A large plugin edit (plugins 0023): the user confirms it before the native commit.
  | { kind: 'edit'; label: string; upserts: number; removes: number; ask?: string; finish(accept: boolean): void }
  // Update PCB from Schematic (plugins 0025 §5.4): the changes that remove or rewire, in the editor's own dialog.
  | { kind: 'updatePcb'; changes: string[]; finish(accept: boolean): void }
  // Another file of the project, opened in the editor (plugins 0025 §5.4).
  | { kind: 'openFile'; path: string; finish(accept: boolean): void };
/** The editor page for another file of the open project (the current path's file segment replaced). */
const fileUrl = (path: string) => {
  const at = location.pathname.indexOf('/projects/');
  const slugEnd = location.pathname.indexOf('/', at + '/projects/'.length);
  return location.pathname.slice(0, slugEnd) + '/' + path.split('/').map(encodeURIComponent).join('/');
};
/** A hosted UI that follows the editor across files instead of restarting (plugins 0025 §5.3). */
const isPersistent = (plugin: Descriptor) => {
  const ui = (plugin.manifest as { ui?: unknown }).ui;
  return isHostedUi(ui) && ui.persistent === true;
};
/** What a mounted plugin offers the sidebar: a persistent one follows switches and takes events. */
type PluginInstance = { dispose(): void; updateContext?(next: { documents?: unknown }): Promise<void>; emit?(name: string, data: unknown): void };
const isProvider = (plugin?: Descriptor | null) => plugin?.manifest.kind === 'remote-provider';
const PROVIDER_PANEL_SIZE = { width: 520, height: 680 };

/** Trusted install/permission/file/placement controls stay outside publisher UI. */
export function PluginSidebar({ doc, tool, readOnly, fileName, project, projectFiles, view, onViewChange, catalog }: {
  project?: {id:string;scope:string;name:string;library?:{id:string}};projectFiles?:readonly {path:string}[];
  doc: Y.Doc | null; tool: string; readOnly: boolean; fileName: string;
  view: PluginView; onViewChange(view: PluginView): void; catalog: PluginCatalog;
}) {
  const container = React.useRef<HTMLDivElement>(null);
  const zipInput = React.useRef<HTMLInputElement>(null), folderInput = React.useRef<HTMLInputElement>(null);
  const selection = React.useSyncExternalStore(subscribeLocalSelection, getLocalSelection);
  const [attempt, restart] = React.useReducer((n: number) => n + 1, 0);
  const { plugins, permissions, refresh } = catalog;
  const viewRef = React.useRef(view);
  viewRef.current = view;
  // The listing refetches each time the tab is shown again, and its rows carry live-room fields
  // (isLive, ydocTag) that move while the editor is open: a running plugin reads the current
  // listing instead of restarting with every new one.
  const projectFilesRef = React.useRef(projectFiles);
  projectFilesRef.current = projectFiles;
  const open = view?.kind === 'manager';
  const selected = view?.kind === 'plugin' ? view.id : '';
  const onClose = () => onViewChange(null);
  // While the open plugin runs a guided tour, closing its panel only hides it: the tour (and the
  // plugin it may call back into) keeps going. Reopening from the menu shows it again; when the
  // tour ends with the panel still hidden, the plugin is closed for real. A tour whose cards have
  // no × is the exception: closing the panel is the user's way out of it, so the plugin closes and
  // the tour pauses until the panel reopens.
  const toursRef = React.useRef<ReturnType<typeof pluginTourAdapter> | null>(null);
  const [panelHidden, setPanelHidden] = React.useState(false);
  const panelHiddenRef = React.useRef(false);
  panelHiddenRef.current = panelHidden;
  const [collapseSignal, setCollapseSignal] = React.useState(0);
  React.useEffect(() => { setPanelHidden(false); }, [view]);
  const closePanel = () => { if (toursRef.current?.isRunning() && !toursRef.current.pausesOnClose()) setPanelHidden(true); else onClose(); };
  const openPlugin = (id: string) => { setNotice(''); onViewChange({ kind: 'plugin', id }); };
  const [candidate, setCandidate] = React.useState<Descriptor | null>(null);
  const [notice, setNotice] = React.useState('');
  const [status, setStatus] = React.useState('');
  // A provider's sign-in that is running (plugins 0028): shown in PCBJam's chrome, where the
  // user can open its window from a real click (a blocked popup) or stop it.
  const [signIn, setSignIn] = React.useState<{ provider: string; site: string; step: 'popup' | 'blocked' | 'exchanging' } | null>(null);
  const providerRef = React.useRef<RemoteProviderHandle | undefined>(undefined);
  const [busy, setBusy] = React.useState(false);
  const placing = React.useRef(false);
  const [placementBusy, setPlacementBusy] = React.useState(false);
  const [prompt, setPrompt] = React.useState<Prompt | null>(null);
  const promptRef = React.useRef<Prompt | null>(null);
  // A pending host prompt (file, link, download, part, placement) pauses the guide overlay.
  useTrustedPrompt(!!prompt);
  const active = plugins.find(plugin => pluginKey(plugin) === selected);
  const compatible = (plugin: Descriptor) => plugin.manifest.surfaces.includes('editor:' + tool);
  // An editor switch is a page navigation: the plugin that was open (a tutorial spanning both
  // editors) comes back on the new page once the catalog is known — so does the one last left open
  // in this project, on a reload or the next visit. Read before the effect below forgets this
  // tab's memory for the page's initial empty view (that view keeps the project's memory: another
  // tab, or the panel about to reopen).
  const projectKey = project?.id ?? null;
  const rememberedPanel = React.useRef(readPluginPanel(projectKey));
  const viewChanged = React.useRef(false);
  React.useEffect(() => {
    rememberPluginPanel(view, projectKey, { forgetProject: viewChanged.current });
    viewChanged.current = true;
  }, [view, projectKey]);
  React.useEffect(() => {
    const remembered = rememberedPanel.current;
    if (!remembered || !catalog.loaded) return;
    rememberedPanel.current = null;
    if (viewRef.current) return; // the user already opened something
    const reopen = panelToReopen(remembered, plugins, tool, projectKey);
    if (reopen) onViewChange(reopen);
  }, [catalog.loaded, plugins, tool, projectKey, onViewChange]);
  React.useEffect(() => { if (open) void refresh(); }, [open, refresh]);
  React.useEffect(() => { folderInput.current?.setAttribute('webkitdirectory', ''); }, [open]);
  React.useEffect(() => { setNotice(''); }, [selected, open]);
  React.useEffect(() => {
    if (selected === BUILTIN && tool !== 'pcbnew' || active && !compatible(active)) onViewChange(null);
  }, [selected, active?.digest, tool, onViewChange]);

  function requestUser<T>(signal: AbortSignal, make: (finish: (value: T) => void, fail:(error:Error)=>void) => Prompt): Promise<T> {
    if (promptRef.current) return Promise.reject(new Error('Another host interaction is pending'));
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const clear = () => { signal.removeEventListener('abort', abort); promptRef.current = null; setPrompt(null); };
      const abort = () => { clear(); reject(new Error('Plugin stopped')); };
      const next = make(value => { if (signal.aborted) return; clear(); resolve(value); },error=>{clear();reject(error);});
      promptRef.current = next; setPrompt(next); signal.addEventListener('abort', abort, { once: true });
    });
  }
  // A persistent hosted panel (plugins 0025 §5.3) is mounted once per plugin and project: it reads
  // the editor's current file, tool and read-only state from here, and follows switches below.
  const liveRef = React.useRef({ doc, fileName, tool, readOnly });
  liveRef.current = { doc, fileName, tool, readOnly };
  const persistent = !!active && isPersistent(active);
  const instanceRef = React.useRef<PluginInstance | undefined>(undefined);
  React.useEffect(() => {
    if (active?.enabled===false) {setStatus('Plugin disabled');return;}
    if (!selected || !doc || !container.current || (!active && selected !== BUILTIN)) return;
    const target = container.current, abort = new AbortController();
    let instance: { dispose(): void } | undefined, revision = 1;
    const changed = () => { revision++; }; doc.on('update', changed);
    setStatus('Starting plugin…');
    const fail = (message: string) => { if (!abort.signal.aborted) {setStatus(message);abort.abort();} };
    void (async () => {
      if (selected === BUILTIN) {
        if (tool !== 'pcbnew') return;
        const url = (import.meta.env.VITE_PLUGIN_RUNTIME_BASE ?? '/plugin-runtime/') + 'editor-host.js';
        const host: InspectorHost = await import(/* @vite-ignore */ url);
        if (abort.signal.aborted) return;
        instance = await host.mountEditorPlugin(target, {
          signal: abort.signal, snapshot: scope => inspectorSnapshot(doc, getLocalSelection().uuids, scope, revision),
          onDisconnected: () => fail('Plugin stopped. Restart to reconnect.'),
        });
      } else if (active && isProvider(active)) {
        // The provider's own page is the UI; no runtime, no ticket, one iframe.
        if (!project) throw new Error('Open a saved project to use this provider');
        if (tool !== 'eeschema') throw new Error('Remote providers place symbols: open the schematic');
        instance = providerRef.current = mountRemoteProvider(target, {
          plugin: active, projectId: project.id, document: fileName, apiBase: API_BASE_URL,
          runtimeVersion: import.meta.env.VITE_PLUGIN_RUNTIME_BASE!.split('/')[2]!, clientVersion: KICAD_VERSION_DIR, signal: abort.signal,
          savePart: savePartAndPlace,
          confirmPart: (request, signal) => requestUser<boolean>(signal, finish => ({ kind: 'part', request, finish })),
          // Outcomes after the confirmation belong in PCBJam's chrome, not only in the provider's page.
          onLog: line => { if (line.startsWith('sign-in:')) return; if (/failed|cancelled/.test(line)) setNotice(line); else if (/placed|saved/.test(line)) setNotice(''); },
          onNotice: setNotice,
          onStatus: s => { setSignIn(s.state === 'sign-in' && s.provider.auth ? { provider: s.provider.providerName, site: new URL(s.provider.auth.issuer).host, step: s.step } : null); setStatus(s.state === 'failed' ? s.message : s.state === 'ready' ? `${s.provider.providerName} · ${new URL(s.provider.panelUrl).host}` : s.state === 'busy' ? s.message : s.state === 'connecting' ? `Connecting to ${s.provider.providerName}… (${s.attempt})` : s.state === 'loading' ? `Loading ${s.provider.providerName}…` : s.state === 'sign-in' ? (s.step === 'exchanging' ? `Signing in to ${s.provider.providerName}…` : `Waiting for the sign-in to ${s.provider.providerName}…`) : 'Starting provider…'); },
        });
        return;
      } else if (active) {
        const host = await packageHost(); if (abort.signal.aborted) return;
        const account = sessionIdentity()?.slug ?? null;
        const authorize = () => account ? verifyPluginAccount(API_BASE_URL, account, abort.signal) : Promise.resolve();
        let authorizeOperation:(method:string)=>Promise<void> = async()=>{if(hostedPlugins)throw new Error('Plugin is still starting');await authorize();};
        const documents = project ? createDocumentAPI({doc,project,fileName,files:()=>projectFilesRef.current ?? [],signal:abort.signal,
          selection:()=>getLocalSelection().uuids,subscribeSelection:subscribeLocalSelection,geometry:openGeometry}) : undefined;
        instance = await host.mountPackagePlugin(target, {
          plugin: active, signal: abort.signal, documents, authorize,
          localChecks: hostedPlugins,
          // Sites the plugin declared and the user granted, reachable from its Worker (plugins 0022 M3).
          network: hostedPlugins,
          // Exports run in this editor on the open board (plugins 0029); on an engine without the
          // binding, on the server.
          ...(hostedPlugins && tool === 'pcbnew' && browserExportsAvailable() ? { browserExports: runBrowserExports } : {}),
          // Published releases from content-hash URLs, no activation (plugins 0022 M2).
          hashServing: hostedPlugins && active.published ? catalog.hashAccount() ?? undefined : undefined,
          // Dev only: the local plugin lab's UI origin when it is not on the default :4318.
          ...(import.meta.env.DEV && import.meta.env.VITE_PLUGIN_UI_ORIGIN ? { uiOrigin: import.meta.env.VITE_PLUGIN_UI_ORIGIN as string } : {}),
          onAuthorizationReady:check=>{authorizeOperation=check;},
          storageBinding: () => {
            const user=sessionIdentity()?.slug;
            return user && project ? JSON.stringify([API_BASE_URL,user,project.scope,project.id]) : null;
          },
          openExternal: (proposal, signal) => requestUser<{status:'opened'|'cancelled'}>(signal,finish=>({kind:'external',url:proposal.url,site:proposal.site,finish,signal,authorize:()=>authorizeOperation('ui.openExternal')})),
          saveFile: (proposal, signal) => requestUser<{status:'download-requested'|'cancelled'}>(signal,finish=>({kind:'download',name:proposal.name,content:proposal.kind,bytes:proposal.bytes,finish,signal,authorize:()=>authorizeOperation(SAVE_METHODS[proposal.kind])})),
          context: () => { const { tool, fileName, readOnly } = liveRef.current; return { tool, fileName, readOnly, theme: document.documentElement.classList.contains('dark') ? 'dark' as const : 'light' as const, canEditItems: !readOnly && !!editModule(), canSelectItems: !!selectModule(), canReadGeometry: tool === 'pcbnew' && !!geometryModule(), canPlaceItems: !readOnly && !!placementModule() && (!hostedPlugins || placementModule()?.kicadPluginPlacementVersion?.()===1) }; },
          selectItems: ids => selectItems(ids),
          // Guided tours + pointers (overlay-system 0003): drawn by the host with the plugin's name,
          // cleared when this instance stops (abort.signal).
          tours: toursRef.current = pluginTourAdapter({ pluginKey: pluginKey(active), pluginName: active.manifest.name, project: project?.id ?? null, tool: () => liveRef.current.tool, signal: abort.signal,
            onTourStart: () => setCollapseSignal(n => n + 1),
            onTourEnd: () => { if (panelHiddenRef.current && !abort.signal.aborted && viewRef.current?.kind === 'plugin') onViewChange(null); } }),
          // The shown schematic sheet, on engines that have the reads.
          sheet: (persistent || tool === 'eeschema') && typeof (window as unknown as { Module?: { kicadSheetNets?: unknown } }).Module?.kicadSheetNets === 'function' ? {
            ...pluginSheetAdapter(),
            // The hierarchy's references, each sheet named by its project file (MEMFS paths end with it).
            ...(hierarchyRefs() ? { references: () => (hierarchyRefs() ?? []).map(({ ref, uuid, path, file }) => {
              const named = (projectFilesRef.current ?? []).map(f => f.path).filter(p => file === p || file.endsWith('/' + p)).sort((a, b) => b.length - a.length)[0];
              return { ref, uuid, sheet: path, file: named ?? file.split('/').pop() ?? file };
            }) } : {}),
          } : undefined,
          // Parts the plugin ships (overlay-system 0003): confirmed, then saved into plugin_<id> only.
          savePart: pluginPartSaver({
            pluginId: active.manifest.id,
            confirm: (part, signal) => requestUser<boolean>(signal, finish => ({ kind: 'pluginPart', part, finish })),
            authorize: () => authorizeOperation('parts.save'),
            save: savePartAndPlace,
            onPlacementIssue: message => setNotice(message),
          }),
          chooseFile: (extensions, signal) => requestUser<File | null>(signal, finish => ({ kind: 'file', extensions, finish })),
          // Plugin edits (plugins 0023): one native commit, Undo reverts it. Large edits wait for the
          // user; the operation is authorized again right before the native step.
          editItems: async ({ method, ...edit }, signal) => {
            const { tool, readOnly } = liveRef.current;
            if (readOnly) throw editError('READ_ONLY');
            // A large edit, or one the plugin itself says the user should see first (`ask`: its reason).
            const { ask, ...items } = edit;
            validateEdit(items, tool);
            const mod = editModule();
            if (!mod) throw editError('NO_EDITOR', '. Reload PCBJam.');
            if ((editSize(items) > EDIT_LIMITS.confirmAbove || ask)
                && !await requestUser<boolean>(signal, finish => ({ kind: 'edit', label: edit.label, upserts: edit.upsert.length, removes: edit.remove.length, ...(ask ? { ask } : {}), finish })))
              return { status: 'cancelled' };
            await authorizeOperation(method);
            signal.throwIfAborted();
            // Teammates see "via <plugin>" next to this person while it edits (plugins 0023).
            const done = showPluginActivity(active.manifest.name);
            const outcome = await applyEdit(mod, { ...items, label: `${active.manifest.name}: ${edit.label}` }, signal).finally(done);
            setNotice(`${active.manifest.name} changed this ${tool === 'pcbnew' ? 'board' : 'sheet'}. Undo reverts it.`);
            return outcome;
          },
          // The part open in the symbol editor (also as a window of the schematic editor), on engines
          // that have the bridge: read as shown, changed as one undo step, never saved from here.
          // (The engine module can finish loading after the plugin mounts: looked up on every call.)
          part: {
            read: kind => { const mod = partModule(); return mod ? readPart(mod, kind) : { open: false }; },
            check: kind => { const mod = partModule(); return mod ? checkPart(mod, kind) : { open: false }; },
            save: async (kind, signal) => {
              const mod = partModule();
              if (!mod) throw partError('NO_EDITOR');
              return savePart(mod, kind, signal);
            },
            show: async (request, signal) => {
              const mod = partModule();
              if (!mod) throw partError('NO_EDITOR');
              return showPart(mod, request, signal);
            },
            apply: async (request, signal) => {
              if (liveRef.current.readOnly) throw partError('READ_ONLY');
              const mod = partModule();
              if (!mod) throw partError('NO_EDITOR');
              await authorizeOperation('library.apply');
              signal.throwIfAborted();
              const outcome = await applyPart(mod, { ...request, label: `${active.manifest.name}: ${request.label}` }, signal);
              setNotice(`${active.manifest.name} changed the ${request.kind} in the ${request.kind} editor. Undo reverts it; it is not saved yet.`);
              return outcome;
            },
          },
          // plugins 0025 §5.4: KiCad's Update PCB, approved in this panel's own dialog.
          updatePcb: (request, signal) => updatePcb(request, signal, (changes, s) => requestUser<boolean>(s, finish => ({ kind: 'updatePcb', changes, finish }))),
          pickPoint: (prompt, signal) => pickPoint(prompt, liveRef.current.tool, signal),
          highlight: async (request) => highlight(request),
          simulation: liveAccess,
          frame: async (request) => frameView(request, liveRef.current.tool),
          openFile: async (path, signal) => {
            if (!await requestUser<boolean>(signal, finish => ({ kind: 'openFile', path, finish }))) return { status: 'cancelled' as const };
            window.location.assign(fileUrl(path));
            return { status: 'opened' as const };
          },
          requestPlacement: (proposal, signal) => {
            const { tool, readOnly } = liveRef.current;
            if (readOnly) throw new Error('This document is read-only');
            validatePlacement(proposal.sexpr, tool);
            return requestUser<{ status: string }>(signal, (finish,fail) => ({ kind: 'placement', ...proposal, finish, fail, signal, authorize:()=>authorizeOperation('editor.requestPlacement') }))
              .then(outcome => { instanceRef.current?.emit?.('placement.finished', outcome); return outcome; });
          },
          onDisconnected: fail,
          // A dev page that reloaded itself (its server restarted): start it again.
          onPageReloaded: restart,
        });
      }
      if (abort.signal.aborted) instance?.dispose();
      else instanceRef.current = instance;
      if (!abort.signal.aborted) setStatus(selected === BUILTIN ? 'Read only · Current board' : hostedPlugins ? (active?.source === 'marketplace' ? 'Published by PCBJam · Signed in' : active?.source === 'tutorial' ? 'Tutorial by PCBJam · Signed in' : active?.source === 'platform' ? 'Turned on for you by PCBJam · Signed in' : 'Private plugin · Signed in') : 'Local development plugin');
    })().catch(error => fail(error instanceof Error ? error.message : 'Plugin could not start'));
    return () => { abort.abort(); instance?.dispose(); instanceRef.current = undefined; providerRef.current = undefined; setSignIn(null); doc.off('update', changed); clearHighlight(); };
    // A persistent panel isn't restarted by a file, tool or read-only switch: it follows them below.
  }, [...(persistent ? [] : [doc, fileName, tool, readOnly]), persistent, attempt, selected, active?.digest, active?.generation, active?.enabled, project?.id, project?.scope, project?.name]);

  // A plugin's page follows the editor's theme: told at its start (context, the frame's address), and here on a switch.
  const theme = useThemeValue();
  React.useEffect(() => { instanceRef.current?.emit?.('theme.changed', { theme }); }, [theme]);

  // plugins 0025 §5.3: the persistent panel follows the editor, and hears about selection and edits.
  React.useEffect(() => {
    if (!persistent || !doc || !project) return;
    const instance = instanceRef.current;
    if (!instance?.updateContext) return;
    clearHighlight(); // what it highlighted belongs to the document it was in
    const documents = createDocumentAPI({doc,project,fileName,files:()=>projectFilesRef.current ?? [],signal:new AbortController().signal,
      selection:()=>getLocalSelection().uuids,subscribeSelection:subscribeLocalSelection,geometry:openGeometry});
    void instance.updateContext({ documents }).catch((error: unknown) => setStatus(error instanceof Error ? error.message : 'Plugin stopped'));
  }, [persistent, doc, fileName, tool, readOnly, project?.id]);
  React.useEffect(() => {
    if (!persistent || !doc) return;
    let revision = 0, timer: ReturnType<typeof setTimeout> | undefined;
    const edited = () => {
      revision++;
      if (!timer) timer = setTimeout(() => { timer = undefined; instanceRef.current?.emit?.('document.changed', { revision }); }, 500);
    };
    doc.on('update', edited);
    const offSelection = subscribeLocalSelection(() => instanceRef.current?.emit?.('selection.changed', { ids: getLocalSelection().uuids }));
    return () => { doc.off('update', edited); offSelection?.(); clearTimeout(timer); };
  }, [persistent, doc]);

  const prepare = async (files: File[], zip: boolean) => {
    setBusy(true); setNotice(''); setCandidate(null);
    try { setCandidate(await (await packageHost()).preparePlugin(files, zip)); }
    catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  };
  const install = async () => {
    if (!candidate) return; setBusy(true);
    const installationView = view;
    try {
      await (await packageHost()).installPlugin(candidate); await refresh();
      if (viewRef.current === installationView) {
        if (compatible(candidate)) { openPlugin(pluginKey(candidate)); restart(); }
        else setNotice('Installed. Open a compatible editor to use this plugin.');
      }
      setCandidate(null);
    } catch (error) { setNotice((error as Error).message); } finally { setBusy(false); }
  };
  const remove = async (plugin: Descriptor) => {
    setBusy(true);
    try { await (await packageHost()).removePlugin(plugin.pluginId ?? plugin.manifest.id); await refresh(); }
    catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  };
  const place = async () => {
    if (prompt?.kind !== 'placement' || placing.current) return;
    placing.current = true; setPlacementBusy(true);
    try {
      await prompt.authorize();prompt.signal.throwIfAborted();if(promptRef.current!==prompt)return;
      if (readOnly) throw new Error('This document is read-only');
      if(hostedPlugins){
        const result=await placeClipboard(prompt.sexpr,tool,prompt.signal,{beforeNative:async()=>{
          await prompt.authorize();prompt.signal.throwIfAborted();
          if(promptRef.current!==prompt)throw new Error('Placement superseded');
          setNotice('Move onto the canvas and click to place. Esc cancels.');
        }});
        prompt.finish(result);setNotice(result.status==='placed'?'Symbol placed. Undo removes it.':'Placement cancelled.');return;
      }
      validatePlacement(prompt.sexpr, tool);
      const mod = placementModule(); if (!mod || mod.kicadOpenFileBusy?.()) throw new Error('The editor is not ready for placement');
      const result = JSON.parse(await mod.kicadPlaceImportedItem(prompt.sexpr));
      if (!result.ok) throw new Error(result.error ?? 'Placement was refused');
      prompt.finish({ status: 'queued' });
      setNotice('Move onto the canvas and click to place. Esc cancels; Undo removes a placed item.');
    } catch (error) { const failure=error instanceof Error?error:new Error('Placement failed');setNotice(failure.message);prompt.fail(failure); }
    finally { placing.current = false; setPlacementBusy(false); }
  };
  const [resetCandidate,setResetCandidate]=React.useState<Descriptor|null>(null);
  const title = selected === BUILTIN ? 'Board Inspector' : active?.manifest.name ?? 'Plugin unavailable';
  const panelStorageKey = pluginPanelKey(active?.pluginId ?? selected);
  return <>
    {open && <aside aria-label="Plugins sidebar" className="absolute inset-y-0 right-0 z-[55] flex flex-col border-l border-black/10 bg-white text-neutral-900 shadow-2xl dark:border-white/15 dark:bg-neutral-950 dark:text-white" style={{ width: 'min(360px, 90vw)' }}>
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-black/10 px-4 dark:border-white/10">
        <Puzzle size={17} className="text-sky-500" /><h2 className="flex-1 text-sm font-semibold">Plugins</h2>
        <Tip content="Close plugins">
          <Button type="button" aria-label="Close plugins" onClick={onClose} variant="plain" size="icon-xs" className="p-2 hover:bg-black/5 dark:hover:bg-white/10"><X size={17} /></Button>
        </Tip>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 text-xs">
        <a href={`${PLUGIN_DOCS_URL}/plugins/`} target="_blank" rel="noopener noreferrer" className="mb-4 flex w-fit items-center gap-1.5 rounded text-sky-600 hover:underline dark:text-sky-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4"><BookOpen size={14} /> Developer guide <ExternalLink size={12} aria-hidden="true" /></a>
        {catalog.developer && <>
        <h3 className="text-sm font-semibold">Add a plugin</h3>
        <p className="mt-1 text-neutral-500 dark:text-white/60">Choose a built plugin ZIP or folder. Review its permissions before installing.</p>
        <div className="mt-3 flex gap-2">
          <Button variant="outline" size="xs" disabled={busy} onClick={() => zipInput.current?.click()}>Install ZIP</Button>
          <Button variant="outline" size="xs" disabled={busy} onClick={() => folderInput.current?.click()}>Install folder</Button>
          <input ref={zipInput} type="file" accept=".zip" aria-label="Plugin ZIP" className="hidden" onChange={event => { const files = Array.from(event.target.files ?? []); event.target.value = ''; if (files.length) void prepare(files, true); }} />
          <input ref={folderInput} type="file" multiple aria-label="Plugin folder" className="hidden" onChange={event => { const files = Array.from(event.target.files ?? []); event.target.value = ''; if (files.length) void prepare(files, false); }} />
        </div>
        </>}
        {candidate && <section aria-label="Review plugin permissions" className="mt-4 rounded-lg border border-sky-500/40 bg-sky-500/5 p-3">
          <h3 className="font-semibold">Install {candidate.manifest.name} {candidate.manifest.version}?</h3>
          <p className="mt-2">{candidate.manifest.description}</p>
          <p className="mt-2 text-amber-700 dark:text-amber-200">{hostedPlugins ? "Private upload · Publisher not verified" : "Local package · Publisher not verified"}</p>
          <ul className="my-2 list-disc space-y-1 pl-4">{candidate.manifest.permissions.map(permission => <li key={permission}>{{ ...permissions, ...(isProvider(candidate) ? providerPermissions(candidate.manifest.provider!.origin) : {}), ...directPermissions(candidate.manifest.network) }[permission] ?? permission}</li>)}</ul>
          {!!candidate.manifest.network?.length && <p className="mb-2 break-all">Sends data directly from your browser to {candidate.manifest.network.map(site => new URL(site).hostname).join(', ')}.</p>}
          {isProvider(candidate)
            ? <p className="mb-3 text-neutral-500 dark:text-white/60">This is a parts provider: its own website opens inside PCBJam. It cannot read your project; parts you pick are downloaded through PCBJam, checked, and saved to a team library named after the provider.</p>
            : <p className="mb-3 text-neutral-500 dark:text-white/60">Install only code you trust. Custom UI receives the data returned by its plugin logic.</p>}
          {isProvider(candidate) && candidate.providerMetadata && <div className="my-3 rounded border border-amber-500/40 p-2">
            <p className="break-all font-semibold">{candidate.providerMetadata.providerName} {candidate.providerMetadata.providerVersion}</p>
            <p className="break-all">Panel: {candidate.providerMetadata.panelUrl}</p>
            {candidate.providerMetadata.originSet.length > 1 && <p className="break-all">Downloads from: {candidate.providerMetadata.originSet.join(', ')}</p>}
            <p>Parts: {candidate.providerMetadata.supportedAssetTypes.join(', ')} · up to {Math.round(candidate.providerMetadata.maxDownloadBytes / 1048576)} MiB per part{candidate.providerMetadata.auth ? '' : ' · no sign-in'}</p>
            {candidate.providerMetadata.auth && <p className="[overflow-wrap:anywhere]" data-testid="provider-sign-in">Sign-in: at {new URL(candidate.providerMetadata.auth.issuer).host}, in a window of its own. PCBJam passes the sign-in on to the provider and keeps none of it.</p>}
          </div>}
          {candidate.backends?.filter(b => b.kind === 'hosted-ui').map(backend=><div key={backend.endpoint} className="my-3 rounded border border-amber-500/40 p-2">
            <p className="break-all font-semibold">{backend.origin}</p>
            <p>This plugin's interface is a page from this site, shown inside PCBJam. The site runs its own code and sees what the plugin's interface sends it.</p>
            <p>{backend.ready?'Approved by PCBJam':backend.status==='approved'?'Awaiting PCBJam setup.':'Not ready: '+backend.status+' - ask PCBJam to review this site.'}</p>
          </div>)}
          {candidate.backends?.filter(b => b.kind !== 'remote-provider' && b.kind !== 'hosted-ui').map(backend=><div key={backend.endpoint} className="my-3 rounded border border-amber-500/40 p-2">
            <p className="break-all font-semibold">{backend.origin}</p>
            <p>{backend.methods?.join(', ')}: {backend.paths?.join(', ')}</p>
            <p>This plugin can send data it is allowed to read to this backend.</p>
            <p>{backend.auth==='pcbjam-user'?'The backend can recognize you using a stable ID unique to this plugin. Your email and PCBJam account ID are not shared.':'No PCBJam identity is attached.'}</p>
            <p>{backend.ready?'Approved by PCBJam':backend.status==='approved'?'Awaiting PCBJam setup or renewed domain verification.':'Not ready: '+backend.status+' - ask PCBJam to review this backend.'}</p>
            <p className="mt-1 break-all text-[10px]">Plugin: {candidate.pluginId}</p>
          </div>)}
          {candidate.backends?.filter(b => b.kind === 'remote-provider').map(backend=><div key={backend.endpoint} className="my-3 rounded border border-amber-500/40 p-2">
            <p className="break-all font-semibold">{backend.origin}</p>
            <p>{backend.ready?'Approved by PCBJam':backend.status==='approved'?'Awaiting PCBJam setup.':'Not ready: '+backend.status+' - ask PCBJam to review this provider.'}</p>
            <p className="mt-1 break-all text-[10px]">Package: {candidate.pluginId}</p>
          </div>)}
          <Button variant="outline" size="xs" disabled={busy || candidate.backends?.some(b=>!b.ready)} onClick={() => void install()}>Install plugin</Button>{' '}<Button variant="outline" size="xs" disabled={busy} onClick={() => setCandidate(null)}>Cancel</Button>
        </section>}
        {resetCandidate && <section aria-label="Reset plugin data" className="mt-4 rounded border border-amber-500 p-3">
          <p>Reset local data for {resetCandidate.manifest.name}? Data is cleared in this browser and in other browsers the next time they connect.</p>
          <Button variant="outline" size="xs" disabled={busy} onClick={async()=>{setBusy(true);try{await (await packageHost()).resetPluginData(resetCandidate.pluginId!);await refresh();setResetCandidate(null);}catch(error){setNotice((error as Error).message);}finally{setBusy(false);}}}>Reset plugin data</Button>{' '}
          <Button variant="outline" size="xs" onClick={()=>setResetCandidate(null)}>Cancel</Button>
        </section>}
        <section aria-label="Installed plugins" className="mt-6 border-t border-black/10 pt-4 dark:border-white/10">
          <h3 className="mb-2 text-[10px] font-semibold uppercase tracking-wide text-neutral-500 dark:text-white/50">Installed plugins</h3>
          {!plugins.some(plugin => plugin.source !== 'tutorial') && <p className="text-neutral-500 dark:text-white/60">{catalog.loaded ? 'No added plugins yet.' : 'Loading plugins…'}</p>}
          {/* Tutorials live in the Tutorials menu, not among the user's plugins. */}
          {plugins.filter(plugin => plugin.source !== 'tutorial').map(plugin => <div key={pluginKey(plugin)} className="flex items-center gap-2 border-b border-black/5 py-3 last:border-0 dark:border-white/5">
            <div className="min-w-0 flex-1"><Tip content={plugin.manifest.name}><p className="truncate font-medium">{plugin.manifest.name}</p></Tip><p className="mt-1 text-neutral-500 dark:text-white/50">{plugin.manifest.version}{plugin.source === 'marketplace' ? ' · From the marketplace' : ''}{compatible(plugin) ? '' : ' · Available in another editor'}</p></div>
            <Button variant="outline" size="xs" disabled={busy || !compatible(plugin) || plugin.enabled===false} onClick={() => openPlugin(pluginKey(plugin))}>Open</Button>
            {hostedPlugins && <Button variant="outline" size="xs" disabled={busy} onClick={async()=>{setBusy(true);try{await (await packageHost()).setPluginEnabled(plugin,plugin.enabled===false);await refresh();}catch(error){setNotice((error as Error).message);}finally{setBusy(false);}}}>{plugin.enabled===false?'Enable':'Disable'}</Button>}
            {hostedPlugins && <Button variant="outline" size="xs" disabled={busy} onClick={()=>setResetCandidate(plugin)}>Reset data</Button>}
            <Tip content={'Remove ' + plugin.manifest.name}>
              <Button variant="outline" size="xs" disabled={busy} onClick={() => void remove(plugin)} aria-label={'Remove ' + plugin.manifest.name}><Trash2 size={14} /></Button>
            </Tip>
          </div>)}
        </section>
        {(notice || catalog.error) && <p role="alert" className="mt-3 text-amber-700 dark:text-amber-200">{notice || catalog.error}</p>}
      </div>
    </aside>}
    {selected && <PluginFloatingPanel key={panelStorageKey} storageKey={panelStorageKey} preferredSize={isProvider(active) ? PROVIDER_PANEL_SIZE : active?.manifest.uiSize} title={title} forceExpanded={!!prompt} hidden={panelHidden && !prompt} collapseSignal={collapseSignal} onRestart={restart} onClose={closePanel}>
      {/* While Pro comes from the free trial: the days left, above the chat. */}
      {active?.manifest.id === AI_CHAT_PLUGIN && <AiTrialStrip />}
      <div className="max-h-[55%] shrink-0 overflow-y-auto border-b border-black/10 px-3 py-2 text-xs dark:border-white/10">
        {/* A project's symbol editor has no file: its activation's document is a marker, not a name to show. */}
        {Object.values(LIBRARY_EDITOR_DOCUMENTS).includes(fileName)
          ? <p className="truncate text-neutral-500 dark:text-white/60">{fileName === LIBRARY_EDITOR_DOCUMENTS['editor:footprint_editor'] ? 'Footprint editor' : 'Symbol editor'}</p>
          : <Tip content={fileName}>
              <p className="truncate text-neutral-500 dark:text-white/60">{fileName} · {selection.uuids.length} selected</p>
            </Tip>}
      {prompt?.kind === 'file' && <section aria-label="Plugin file request" className="mt-3 rounded border border-sky-500/40 p-3">
        <p className="mb-2">{active?.manifest.name} wants a file you choose.</p>
        <input type="file" aria-label="Choose file for plugin" accept={prompt.extensions.join(',')} className="max-w-full text-xs" onChange={event => { const file = event.target.files?.[0]; if (file) prompt.finish(file); }} />
        <Button variant="outline" size="xs" className="mt-2" onClick={() => prompt.finish(null)}>Cancel file request</Button>
      </section>}
      {prompt?.kind === 'external' && <section aria-label="Confirm opening a website" className="mt-3 rounded border border-sky-500/40 p-3">
        <p>{active?.manifest.name} wants to open <strong>{prompt.site}</strong> in a new tab.</p>
        <p className="my-2 break-all text-neutral-500 dark:text-white/60">{prompt.url}</p>
        <Button variant="outline" size="xs" disabled={placementBusy} onClick={async () => {
          if(placing.current)return;placing.current=true;setPlacementBusy(true);
          try {await prompt.authorize();prompt.signal.throwIfAborted();if(promptRef.current!==prompt)return;
            // A new tab without a handle back to the editor.
            window.open(prompt.url,'_blank','noopener,noreferrer');prompt.finish({status:'opened'});
          }catch(error){setNotice((error as Error).message);}finally{placing.current=false;setPlacementBusy(false);}
        }}>Open {prompt.site}</Button>{' '}
        <Button variant="outline" size="xs" disabled={placementBusy} onClick={()=>prompt.finish({status:'cancelled'})}>Cancel</Button>
      </section>}
      {prompt?.kind === 'download' && <section aria-label="Confirm plugin download" className="mt-3 rounded border border-sky-500/40 p-3">
        <p>{active?.manifest.name} requests a download of <strong>{prompt.name}</strong>.</p>
        <p className="my-2 text-neutral-500 dark:text-white/60">{prompt.bytes.length.toLocaleString()} bytes. This downloads a file; it does not save changes to your project.</p>
        {prompt.content === 'archive' && <p className="my-2 text-neutral-500 dark:text-white/60">A ZIP archive PCBJam built from this plugin's exports of your design.</p>}
        {prompt.content === 'html' && <p className="my-2 text-neutral-500 dark:text-white/60">This is a web page containing code from this plugin and data from your design. The code runs when you open the file. PCBJam blocks the page from loading or sending anything over the network.</p>}
        <Button variant="outline" size="xs" disabled={placementBusy} onClick={async () => {
          if(placing.current)return;placing.current=true;setPlacementBusy(true);
          try {await prompt.authorize();prompt.signal.throwIfAborted();if(promptRef.current!==prompt)return;
            downloadBytes(prompt.name,prompt.bytes);prompt.finish({status:'download-requested'});
          }catch(error){setNotice((error as Error).message);}finally{placing.current=false;setPlacementBusy(false);}
        }}>Download file</Button>{' '}
        <Button variant="outline" size="xs" disabled={placementBusy} onClick={()=>prompt.finish({status:'cancelled'})}>Cancel download</Button>
      </section>}
      {prompt?.kind === 'part' && <section aria-label="Confirm remote part" className="mt-3 rounded border border-sky-500/40 p-3">
        <p>{active?.manifest.name} offers <strong>{prompt.request.pack.displayName}</strong>{prompt.request.place ? ' to place on the schematic' : ' to save'}.</p>
        <p className="my-2 text-neutral-500 dark:text-white/60">
          {[prompt.request.pack.symbol && `symbol ${prompt.request.pack.symbol.name}`, prompt.request.pack.footprint && `footprint ${prompt.request.pack.footprint.name}`].filter(Boolean).join(' + ')}
          {' · '}{prompt.request.totalBytes.toLocaleString()} bytes from {new URL(prompt.request.pack.providerOrigin).host}. Saved to your team library; {prompt.request.place ? 'you then click the canvas to place it.' : 'nothing is placed.'}
          {(prompt.request.pack.model3d || prompt.request.pack.spice) && ' 3D models and SPICE files are not kept yet.'}
          {prompt.request.skipped.length > 0 && ` Not kept: ${prompt.request.skipped.join(', ')}.`}
        </p>
        <Button variant="outline" size="xs" onClick={() => prompt.finish(true)}>{prompt.request.place ? 'Save and place' : 'Save to library'}</Button>{' '}<Button variant="outline" size="xs" onClick={() => prompt.finish(false)}>Cancel</Button>
      </section>}
      {prompt?.kind === 'pluginPart' && <section aria-label="Confirm plugin part" className="mt-3 rounded border border-sky-500/40 p-3">
        <p>{active?.manifest.name} adds <strong>{prompt.part.displayName}</strong> to your team library{prompt.part.place ? ' and places it on the schematic' : ''}.</p>
        <p className="my-2 text-neutral-500 dark:text-white/60">
          {[prompt.part.symbol && `symbol ${prompt.part.symbol}`, prompt.part.footprint && `footprint ${prompt.part.footprint}`].filter(Boolean).join(' + ')}
          {' · '}{prompt.part.bytes.toLocaleString()} bytes, saved to <Code>{prompt.part.library}</Code>{prompt.part.place ? '; you then click the canvas to place it.' : '; nothing is placed.'}
        </p>
        <Button variant="outline" size="xs" onClick={() => prompt.finish(true)}>{prompt.part.place ? 'Save and place' : 'Save to library'}</Button>{' '}<Button variant="outline" size="xs" onClick={() => prompt.finish(false)}>Cancel</Button>
      </section>}
      {prompt?.kind === 'edit' && <section aria-label="Confirm plugin edit" className="mt-3 rounded border border-sky-500/40 p-3">
        <p>{active?.manifest.name} wants to apply <strong>{prompt.label}</strong>: {prompt.upserts} items added or changed, {prompt.removes} deleted in this {tool === 'pcbnew' ? 'board' : 'sheet'}.</p>
        {prompt.ask && <p className="my-2 rounded border border-amber-500/40 px-2 py-1" data-testid="plugin-edit-ask">{prompt.ask}</p>}
        <p className="my-2 text-neutral-500 dark:text-white/60">Undo reverts the whole edit in one step.</p>
        <Button variant="outline" size="xs" onClick={() => prompt.finish(true)}>Apply edit</Button>{' '}<Button variant="outline" size="xs" onClick={() => prompt.finish(false)}>Cancel</Button>
      </section>}
      {prompt?.kind === 'updatePcb' && <section aria-label="Approve Update PCB" className="mt-3 rounded border border-amber-500/40 p-3">
        <p>{active?.manifest.name} wants to update the board from the schematic. These changes can break a layout:</p>
        <p className="my-1 text-neutral-500 dark:text-white/60">{approvalOrder(prompt.changes).counts.map(c => `${c.count} ${c.kind}`).join(' · ')}</p>
        <ul className="my-2 max-h-40 list-disc overflow-auto pl-4 text-xs">{approvalOrder(prompt.changes).lines.map((line, i) => <li key={i}>{line}</li>)}</ul>
        <p className="my-2 text-neutral-500 dark:text-white/60">Undo reverts the whole update in one step.</p>
        <Button variant="outline" size="xs" onClick={() => prompt.finish(true)}>Approve and update</Button>{' '}<Button variant="outline" size="xs" onClick={() => prompt.finish(false)}>Decline</Button>
      </section>}
      {prompt?.kind === 'openFile' && <section aria-label="Confirm opening a file" className="mt-3 rounded border border-sky-500/40 p-3">
        <p>{active?.manifest.name} wants to open <strong>{prompt.path}</strong> in the editor.</p>
        <Button variant="outline" size="xs" onClick={() => prompt.finish(true)}>Open it</Button>{' '}<Button variant="outline" size="xs" onClick={() => prompt.finish(false)}>Cancel</Button>
      </section>}
      {prompt?.kind === 'placement' && <section aria-label="Confirm plugin placement" className="mt-3 rounded border border-sky-500/40 p-3">
        <p>{active?.manifest.name} requests placement of <strong>{prompt.label}</strong>.</p>
        <p className="my-2 text-neutral-500 dark:text-white/60">This starts the editor's placement tool. You choose the position on the canvas.</p>
        <details className="mb-2"><summary>View clipboard data</summary><pre className="max-h-32 overflow-auto whitespace-pre-wrap text-[10px]">{prompt.sexpr}</pre></details>
        <Button variant="outline" size="xs" disabled={placementBusy} onClick={() => void place()}>Place on canvas</Button>{' '}<Button variant="outline" size="xs" disabled={placementBusy} onClick={() => prompt.finish({ status: 'cancelled' })}>Cancel placement</Button>
      </section>}
      {/* A provider's sign-in happens in a window of its own, at the provider's sign-in server.
          PCBJam says where, opens it from this button when the browser blocked it, and can stop it. */}
      {signIn && <section aria-label="Provider sign-in" className="mt-3 rounded border border-sky-500/40 p-3">
        <p>{signIn.step === 'exchanging' ? <>Signing you in to <strong>{signIn.provider}</strong>…</>
          : signIn.step === 'blocked' ? <>{signIn.provider} asks you to sign in at <strong>{signIn.site}</strong>. Your browser did not open the sign-in window.</>
          : <>Sign in to {signIn.provider} in the window that opened, at <strong>{signIn.site}</strong>.</>}</p>
        <p className="my-2 text-neutral-500 dark:text-white/60">You sign in at {signIn.provider}'s own site. PCBJam never sees your password and keeps no sign-in for you.</p>
        {signIn.step === 'blocked' && <><Button variant="outline" size="xs" onClick={() => providerRef.current?.signIn()}>Sign in to {signIn.provider}</Button>{' '}</>}
        <Button variant="outline" size="xs" onClick={() => providerRef.current?.cancelSignIn()}>{signIn.step === 'exchanging' ? 'Stop' : 'Cancel sign-in'}</Button>
      </section>}
        {notice && <p role="alert" className="mt-3 text-amber-700 dark:text-amber-200">{notice}</p>}
      </div>
      <div ref={container} className="min-h-0 flex-1" />
      <footer className="shrink-0 border-t border-black/10 px-7 py-2 text-[11px] text-neutral-500 dark:border-white/10 dark:text-white/50" role="status">{!doc ? 'Waiting for the editor document…' : status || 'Starting plugin…'}</footer>
    </PluginFloatingPanel>}
  </>;
}
