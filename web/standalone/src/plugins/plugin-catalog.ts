import * as React from "react";
import type { createDocumentAPI } from "./document-api";
import type { PluginTourAdapter } from "@/overlay/plugin-tours";
import { API_BASE_URL } from "@/lib/config";
import { sessionIdentity } from "@/lib/session-identity";

export interface Descriptor {
  pluginId?: string;
  generation?: number;
  storageEpoch?: number;
  policyDigest?: string;
  grants?: string[];
  installed?: boolean;
  enabled?: boolean;
  /** Installed from the marketplace (published by PCBJam), a private upload, or by starting a
   *  tutorial (overlay-system 0005: runs like any plugin, hidden from the plugin lists). */
  source?: 'marketplace' | 'upload' | 'tutorial' | 'platform';
  /** Published in the marketplace: may load from content-hash URLs (plugins 0022 M2). */
  published?: boolean;
  fileMetadata?: Record<string, { sha256: string; bytes: number }>;
  backends?: Array<{endpoint:string;origin:string;paths?:string[];methods?:('GET'|'POST')[];auth?:'none'|'pcbjam-user';kind?:'remote-provider'|'hosted-ui';path?:string;registrationId?:string;policyDigest:string;status:string;ready:boolean;audience?:string;issuer?:string}>;
  /** Snapshot of a remote provider's /.well-known document (kind: "remote-provider" only). */
  providerMetadata?: { providerName: string; providerVersion: string; panelUrl: string; originSet: string[]; maxDownloadBytes: number; supportedAssetTypes: string[]; authType: string;
    /** Present when the provider signs its users in: where. */
    auth?: { type: 'oauth2'; issuer: string } };
  digest: string;
  manifest: {
    kind?: 'plugin' | 'remote-provider';
    id: string;
    name: string;
    version: string;
    description: string;
    surfaces: string[];
    permissions: string[];
    uiSize?: { width: number; height: number };
    endpoints?: Record<string,{origin:string;paths:string[];methods:('GET'|'POST')[];auth:'none'|'pcbjam-user'}>;
    /** HTTPS sites the plugin calls directly from its Worker (plugins 0022 M3). */
    network?: string[];
    provider?: { origin: string };
  };
}
export interface PackageHost {
  configurePlatform(config: { apiBase: string; runtimeVersion: string }): void;
  setPluginEnabled(plugin: Descriptor, enabled: boolean): Promise<Descriptor>;
  resetPluginData(id: string): Promise<void>;
  cleanupPluginStorage(
    apiBase: string,
    userId: string,
    plugins: Descriptor[]
  ): Promise<void>;
  listPlugins(): Promise<{
    plugins: Descriptor[];
    permissions: Record<string, string>;
    userId?: string;
    /** The isolated origin plugin UI pages are served from. */
    uiOrigin?: string;
    placementEnabled?: boolean;
    /** Plugin edits (plugins 0023) for this account. */
    editsEnabled?: boolean;
    runtimeVersion?: string;
    /** Account may upload private plugins (hosted platform only). */
    developer?: boolean;
  }>;
  preparePlugin(files: File[], zip: boolean): Promise<Descriptor>;
  installPlugin(plugin: Descriptor | string): Promise<Descriptor>;
  removePlugin(id: string): Promise<void>;
  mountPackagePlugin(
    container: HTMLElement,
    options: {
      plugin: Descriptor;
      signal: AbortSignal;
      context(): {
        tool: string;
        fileName: string;
        readOnly: boolean;
        canPlaceItems: boolean;
        canEditItems?: boolean;
        canSelectItems?: boolean;
        canReadGeometry?: boolean;
      };
      chooseFile(
        extensions: string[],
        signal: AbortSignal
      ): Promise<File | null>;
      requestPlacement(
        proposal: { label: string; sexpr: string },
        signal: AbortSignal
      ): Promise<{ status: string }>;
      onDisconnected(message: string): void;
      /** Exports run in the editor on the open board (plugins 0029), with the export's options (plugins 0027). */
      browserExports?(kinds: string[], signal: AbortSignal, options?: import("@pcbjam/plugin-platform/api").ExportOptions): Promise<{ kind: string; files: { name: string; bytes: Uint8Array }[] }[]>;
      /** A dev page (localhost) reloaded itself: start the plugin again (plugins 0025 §12). */
      onPageReloaded?(): void;
      documents?: ReturnType<typeof createDocumentAPI>;
      storageBinding?(): string | null;
      authorize?(signal: AbortSignal): Promise<void>;
      onAuthorizationReady?(check: (method: string) => Promise<void>): void;
      localChecks?: boolean;
      network?: boolean;
      editItems?(proposal: { method: 'board.edit' | 'schematic.edit'; label: string; upsert: { sexpr: string }[]; remove: string[]; libSymbols?: string[]; ask?: string }, signal: AbortSignal): Promise<{ status: 'applied'; added: string[]; changed: string[]; removed: string[] } | { status: 'cancelled' }>;
      // plugins 0025 §5.4: Update PCB (approved in the editor), a clicked point, another file.
      updatePcb?(request: { dryRun: boolean; deleteUnused: boolean; relinkByReference?: boolean }, signal: AbortSignal): Promise<unknown>;
      pickPoint?(prompt: string, signal: AbortSignal): Promise<{ x: number; y: number } | null>;
      openFile?(path: string, signal: AbortSignal): Promise<{ status: 'opened' | 'cancelled' }>;
      /** The editor's live simulation (wasm/live-access.ts). */
      simulation?: typeof import("@/wasm/live-access").liveAccess;
      highlight?(request: { ids: string[]; nets: string[]; durationMs: number }): Promise<{ highlighted: string[]; missing: string[]; nets: string[]; missingNets: string[] }>;
      frame?(request: { x?: number; y?: number; halfW?: number; halfH?: number; refs?: string[]; file?: string }): Promise<{ framed: { x: number; y: number; halfW: number; halfH: number } | null; ids: string[]; missing: string[]; sheet?: string }>;
      hashServing?: { userId: string; uiOrigin: string; placementEnabled: boolean; editsEnabled?: boolean };
      selectItems?(ids: string[], signal: AbortSignal): Promise<{ selected: string[]; held: string[]; missing: string[] }>;
      saveFile?(
        proposal: { name: string; text?: string; kind: "text" | "html" | "image" | "archive"; bytes: Uint8Array; method: string },
        signal: AbortSignal
      ): Promise<{ status: "download-requested" | "cancelled" }>;
      openExternal?(
        proposal: { url: string; site: string },
        signal: AbortSignal
      ): Promise<{ status: "opened" | "cancelled" }>;
      /** Dev/test only: where the local plugin lab serves plugin UIs (default :4318). */
      uiOrigin?: string;
      /** Parts the plugin ships, into its own team library (overlay-system 0003). */
      savePart?(
        request: import("./plugin-parts").PluginPartRequest,
        signal: AbortSignal
      ): Promise<import("./plugin-parts").PluginPartResult>;
      /** Guided tours + pointers (overlay-system 0003). */
      tours?: PluginTourAdapter;
      /** The shown schematic sheet (overlay-system 0003). */
      sheet?: { symbols(): unknown[]; connectivity(): unknown[]; references?(): unknown[] };
      /** The part open in the symbol editor: read as shown, replaced as one undo step (never saved). */
      part?: {
        read(kind: 'symbol' | 'footprint'): unknown;
        check?(kind: 'symbol' | 'footprint'): unknown;
    save?(kind: 'symbol' | 'footprint', signal: AbortSignal): Promise<unknown>;
        show?(request: { kind: 'symbol' | 'footprint'; pins?: string[]; pads?: string[]; uuids?: string[] }, signal: AbortSignal): Promise<unknown>;
        apply(request: { kind: 'symbol' | 'footprint'; label: string; body: string; rev: string }, signal: AbortSignal): Promise<unknown>;
      };
    }
  ): Promise<{ dispose(): void; updateContext?(next: { documents?: unknown }): Promise<void>; emit?(name: string, data: unknown): void }>;
}

export const BUILTIN = "__board-inspector";
export type PluginView =
  | { kind: "manager" }
  | { kind: "plugin"; id: string }
  | null;
/**
 * The dev-only local plugin lab (`VITE_PLUGIN_POC=1` under `vite dev`):
 * packages come from the plugin development server, not the backend.
 */
export const localPluginLab = import.meta.env.DEV && import.meta.env.VITE_PLUGIN_POC === "1";
/**
 * Hosted mode: plugins come from the backend's plugin platform. Whether they
 * are on at all is what the backend says the deployment runs
 * (`useSessionFeature("plugins")`), read at runtime — every build is the same.
 */
export const hostedPlugins = !localPluginLab;
export const packageHost = async (): Promise<PackageHost> => {
  const url =
    (import.meta.env.VITE_PLUGIN_RUNTIME_BASE ?? "/plugin-runtime/") +
    "package-host.js";
  const host: PackageHost = await import(/* @vite-ignore */ url);
  if (hostedPlugins)
    host.configurePlatform({
      apiBase: API_BASE_URL,
      runtimeVersion: import.meta.env.VITE_PLUGIN_RUNTIME_BASE!.split("/")[2]!,
    });
  return host;
};

export function usePluginCatalog(enabled: boolean) {
  const [plugins, setPlugins] = React.useState<Descriptor[]>([]);
  const [permissions, setPermissions] = React.useState<Record<string, string>>(
    {}
  );
  const [error, setError] = React.useState("");
  const [loaded, setLoaded] = React.useState(false);
  // Local development always uploads; hosted accounts need developer access.
  const [developer, setDeveloper] = React.useState(!hostedPlugins);
  const generation = React.useRef(0);
  // What loading a published plugin by hash needs from the installed list (plugins 0022 M2).
  // Read when a plugin starts; a refresh must not restart a running one.
  const account = React.useRef<{ userId: string; uiOrigin: string; placementEnabled: boolean; editsEnabled: boolean } | null>(null);
  const refresh = React.useCallback(async () => {
    if (!enabled) return;
    const current = ++generation.current;
    try {
      const host = await packageHost();
      const result = await host.listPlugins();
      // Housekeeping, not waited for: the records it drops are keyed by an old storage epoch or an
      // uninstalled plugin, so nothing reads them. While the editor's first boot fills IndexedDB a
      // transaction waits up to ~40 s, and the plugins menu said "Loading plugins…" meanwhile.
      if (hostedPlugins && result.userId)
        void host.cleanupPluginStorage(API_BASE_URL, result.userId, result.plugins).catch(() => {});
      if (current !== generation.current) return;
      account.current = hostedPlugins && result.userId && result.uiOrigin
        ? { userId: result.userId, uiOrigin: result.uiOrigin, placementEnabled: result.placementEnabled === true, editsEnabled: result.editsEnabled === true } : null;
      setPlugins(result.plugins.filter((p) => p.installed !== false));
      setPermissions(result.permissions);
      setDeveloper(!hostedPlugins || result.developer === true);
      setError("");
    } catch {
      if (current === generation.current) {
        // An old account's catalog must not survive a failed fresh identity check.
        account.current = null;
        setPlugins([]);
        setPermissions({});
        setDeveloper(!hostedPlugins);
        setError(
          hostedPlugins
            ? "Plugins unavailable. Sign in to PCBJam and try again."
            : "Plugin list unavailable. Check the plugin development server and try again."
        );
      }
    } finally {
      if (current === generation.current) setLoaded(true);
    }
  }, [enabled]);
  React.useEffect(() => {
    if (!enabled) return;
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      generation.current++;
      window.removeEventListener("focus", refresh);
    };
  }, [enabled, refresh]);
  const hashAccount = React.useCallback(() => account.current, []);
  return { plugins, permissions, developer, error, loaded, refresh, hashAccount };
}
export type PluginCatalog = ReturnType<typeof usePluginCatalog>;
/**
 * Identity of an installed plugin in the editor. The server's plugin id, since
 * one account may have a private upload and a marketplace plugin with the same
 * manifest id; local development packages only have the manifest id.
 */
export const pluginKey = (plugin: Descriptor) => plugin.pluginId ?? plugin.manifest.id;
/** PCBJam AI's manifest id: it has a row of its own in the session menu. */
export const AI_CHAT_PLUGIN = "ai-chat";
/**
 * A plugin panel's layout key (its position, size, pin and dock are remembered under it), by
 * the plugin's key: per backend and account, so two accounts in one browser don't share it.
 */
export const pluginPanelKey = (key: string) =>
  "pcbjam:plugin-panel-layout:" + JSON.stringify([API_BASE_URL, sessionIdentity()?.slug ?? null, key]);
