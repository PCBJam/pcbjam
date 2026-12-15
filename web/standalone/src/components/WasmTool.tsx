import * as React from "react";
import {
  commentAuthorColors,
  commentsLiftedMarker,
  commentsRoomId,
  FILELESS_TOOLS,
  fileToDoc,
  LIBRARY_EDITOR_DOCUMENTS,
  liftLegacyComments,
  listThreads,
  projectPath,
  sidecarKind,
  type Tool,
} from "@pcbjam/shared";
import { Download } from "lucide-react";
import {
  API_BASE_URL,
  APP_URL,
  HAS_BACKEND,
  commentAuthor,
  currentScope,
  libsSourceConfig,
  modelsSourceConfig,
  presenceUser,
  PRESENCE_TUNER_ENABLED,
  simPartsConfig,
  yjsProviderConfig,
  type DocSource,
} from "@/lib/config";
import type { CommentAccess } from "@/lib/read-only-mode";
import { redirectTargetFor } from "@/lib/redirect";
import { loadSessionIdentity, seedSessionIdentity, sessionIdentity } from "@/lib/session-identity";
import { useThemeValue } from "@/lib/theme";
import { bootKicadTool } from "@/wasm/boot";
import { waitForEditorFrame } from "@/wasm/open-flow";
import {
  autoDownloadEnabled,
  isWasmDownloaded,
  markWasmDownloaded,
  resolveWasmMeta,
} from "@/wasm/wasm-assets";
import {
  libIndexEnabled,
  type LibsSource,
} from "@/wasm/libs/source";
import { startLibIndexWarmup } from "@/wasm/libs/lib-index-warmup";

import { TOOL_FRAME } from "@/wasm/constants";
import {
  driveProjectIntoTool,
  readStagedFile,
  restageFile,
  unstageFile,
  usedLibNicknames,
  type ToolFile,
} from "@/wasm/kicad-runner";
import { startFilesWatch, type FilesWatchHandle } from "@/wasm/collab/files-watch";
import { dump as dumpTrace, mark } from "@/wasm/load-trace";
import { errorMessage, isTerminalError } from "@/wasm/terminal-error";
import { registerSaveHook, type SaveBlock, type SaveBytes } from "@/wasm/save-flow";
import type {
  KicadCollabHandle,
  KicadDocSession,
  YjsProvider,
} from "@/wasm/collab";
import {
  createPresence,
  type PresenceHandle,
  type PresencePeer,
} from "@/wasm/collab/presence";
import {
  bindKicadPresence,
  hasPresenceBridge,
  type PresenceKicadModule,
  type PresenceKicadWindow,
  setReviewerSelectionsVisible,
} from "@/wasm/collab/presence-kicad";
import {
  createFollow,
  type FollowHandle,
  type FollowTarget,
} from "@/wasm/collab/follow-user";
import { startCrossAppPresence, type CrossAppHandle } from "@/wasm/collab/cross-app";
import { connectKicadDoc } from "@/wasm/collab";
import { isGatewayFenced, onGatewayFenced } from "@/wasm/collab/gateway";
import { copySegment, currentCopyRef, withCopyParam } from "@/lib/copy-context";
import { makeSyncFolderFetch } from "@/wasm/lazy-fetch";
import type { LazyDirs } from "@/wasm/lazy-dirs";
import { wantsScopedStaging } from "@/wasm/stage-plan";
import { refreshChangedPaths } from "@/lib/git-provenance";
import { fenceReloadsSilently } from "@/lib/git-view";
import {
  startSiblingRestage,
  type SiblingRestageHandle,
} from "@/wasm/collab/sibling-restage";
import {
  createComments,
  hasCommentsBridge,
  type CommentsController,
  type ViewportState,
  type CommentsMode,
} from "@/wasm/collab/comments";
import { PresenceRoster } from "@/components/PresenceRoster";
import { CommentLayer } from "@/components/CommentLayer";
import { LiveLayer } from "@/components/LiveLayer";
import { LiveSound, useLiveSoundMuted } from "@/components/LiveSound";
import { hasTunerBridge, PresenceTuner, type TunerModule } from "@/components/PresenceTuner";
import { hasLayersBridge, LayerPanel, type LayersModule } from "@/components/LayerPanel";
import { ImportItemPanel } from "@/components/ImportItemPanel";
import { LibFilesPanel } from "@/components/LibFilesPanel";
import { LibFontsPanel } from "@/components/LibFontsPanel";
import { WHATS_NEW_PANEL, WhatsNewPanel } from "@/components/whats-new/WhatsNewPanel";
import { roomToDock } from "@/components/whats-new/SidePanel";
import { AI_OFFER_PANEL, AiOfferPanel } from "@/components/whats-new/AiOfferPanel";
import { OPEN_AI_CHAT, announcedRelease, featuredRelease, useWhatsNew, whatsNew } from "@/lib/whats-new";
import { panelDock } from "@/overlay/panel-dock";
import { hasImportBridge, type ImportModule } from "@/wasm/import-item";
import { hasSimSymbols, type SimSymbolsModule } from "@/wasm/sim-parts";
import { putOnWires } from "@/wasm/sim-thermal";
import { giveFirmware, giveSetting, type ChipFirmware } from "@/wasm/chip-firmware";
import type { PartSetting } from "@pcbjam/shared/sim-library";
import { applyEdit, editError, editModule, validateEdit } from "@/plugins/edits";
import { createLiveSession, hasToolbarButton, type LiveReport, type LiveSession, type LiveSessionState } from "@/wasm/live-session";
import { registerLiveSession } from "@/wasm/live-access";
import { tonesFor } from "@/wasm/live-sound";
import { hasSimPlaces } from "@/wasm/live-overlay";
import { AI_CHAT_PLUGIN, localPluginLab, pluginKey, pluginPanelKey, usePluginCatalog, type PluginView } from "@/plugins/plugin-catalog";
import { useSessionFeature } from "@/lib/session-identity";
import { useTutorialFromUrl } from "@/plugins/tutorials";
import { SelectionInspector } from "@/components/SelectionInspector";
import { hasSheetsBridge, SheetPanel, type SheetsModule } from "@/components/SheetPanel";
import { SimPartsPanel } from "@/components/SimPartsPanel";
import { SimConsolePanel } from "@/components/SimConsolePanel";
import { bindLocalSelectionFeed } from "@/wasm/collab/local-selection";
import {
  type SheetCollabManager,
} from "@/wasm/collab/sheet-manager";
import { sidecarPathsFor, startSidecarRooms, type SidecarRooms } from "@/wasm/collab/sidecar-rooms";
import { boardSidecarPaths, createSidecarSweep, type SidecarSweep } from "@/wasm/collab/sidecar-sweep";
import { capturePlotOutputs, type PlotOutputCapture, type PlotOutputWindow } from "@/wasm/plot-outputs";
import * as Y from "yjs";
import { createOomWatch, restartViaAirlock } from "@/recovery/oom-watch";
import { useTabCensus } from "@/recovery/useTabCensus";
import { isFirefox, type EditorTabInfo } from "@/recovery/tab-census";
import { MemoryExhaustedDialog } from "@/recovery/MemoryExhaustedDialog";
import type { SourceDescriptor } from "@/lib/project-source-shared";
import { fetchDocPreload, fetchFileBytes } from "@/lib/api";
import { SourceChip } from "@/components/SourceChip";
import { isMobileMode } from "@/lib/mobile-mode";
import {
  getChromeHidden,
  isChromeToggleHotkey,
  toggleChromeHidden,
  useChromeHidden,
} from "@/lib/chrome-visibility";
import { noteEngineLocked, noteLocalChange, onForkLeaving, openForkOffer } from "@/lib/fork-offer";
import { setViewerLocalChangeListener } from "@/wasm/collab/local-change";
import { glCanvasRect } from "@/wasm/canvas-coords";
import { settleViewerChrome, type ViewerChromeModule } from "@/components/wasm-tool/viewer-chrome";
import { recordFatalLog, showFatalScreen } from "@/wasm/fatal-screen";
import { WasmErrorBoundary } from "@/components/wasm-tool/WasmErrorBoundary";
import { BootOverlay } from "@/components/wasm-tool/BootOverlay";
import { ConsolePanel } from "@/components/wasm-tool/ConsolePanel";
import { FatalOverlay } from "@/components/wasm-tool/FatalOverlay";
import { ReportProblemHost } from "@/components/ReportProblemDialog";
import { FENCE_SAVE_MESSAGE, FenceOverlay } from "@/components/wasm-tool/FenceOverlay";
import { LibLoadingOverlay } from "@/components/wasm-tool/LibLoadingOverlay";
import { NoticeStack, type FileGoneNotice } from "@/components/wasm-tool/NoticeStack";
import { EDITOR_TOP } from "@/lib/top-room";
import { FollowBanner, SessionMenu } from "@/components/wasm-tool/SessionMenu";
import { useLibNotices } from "@/components/wasm-tool/useLibNotices";
import { useLocalFonts } from "@/components/wasm-tool/useLocalFonts";
import { useLibFonts } from "@/components/wasm-tool/useLibFonts";
import {
  gatherConsentInfo,
  type ConsentInfo,
} from "@/components/wasm-tool/DownloadConsent";
import {
  maybeConnectDocSession,
  maybeStartCollab,
  startSheetCollab,
  waitForWxUi,
} from "@/components/wasm-tool/collab-start";
import { installQuitHook } from "@/components/wasm-tool/quit-hook";
import { runDeferredModelPrescan } from "@/wasm/libs/models-bridge";
import {
  chooseToolFile,
  installToolNavigationHook,
  projectToolUrl,
} from "@/components/wasm-tool/tool-navigation";
import {
  crossProbeChannelName,
  installCrossProbe,
  isProbeTool,
} from "@/components/wasm-tool/cross-probe";
import { markDeliberateNavigation } from "@/components/wasm-tool/quit-hook";
import { setActiveEditor } from "@/wasm/active-editor";
import { publishViewport } from "@/wasm/viewport-store";
import { OverlayHost } from "@/overlay/OverlayHost";
import { SnapGuides } from "@/overlay/SnapGuides";
import { DockBackdrops, DockSides, useDockedRoom } from "@/overlay/DockSides";
import { settleDockRoom, stopDockRoom, type DockRoomModule } from "@/overlay/dock-room";
import { setTourDoc } from "@/overlay/tours/checkpoints";
import { savePartAndPlace } from "@/libs/save-part";
import { installPartCopyBridge } from "@/libs/part-copy";
import { openPart, partFromSearch } from "@/libs/open-part";
import { PartCopyDestinationDialog } from "@/components/wasm-tool/PartCopyDestinationDialog";
import { PartCopySaveDialog } from "@/components/wasm-tool/PartCopySaveDialog";
import { startStallWatch } from "@/wasm/stall-watch";
import { startInputWatch } from "@/wasm/input-watch";
import { toast } from "@pcbjam/ui";
import {
  chromeSetter,
  show3DOpener,
  COLLAB_TOOLS,
  INSPECTOR_OPEN_KEY,
  LAYERS_OPEN_KEY,
  LIB_KIND_FOR_TOOL,
  SHEETS_OPEN_KEY,
} from "@/components/wasm-tool/ui-helpers";

// The plugin sidebar (host adapters, document/placement bridges) loads only for
// sessions whose `plugins` toggle is on.
const PluginSidebar = React.lazy(() =>
  import("@/plugins/PluginManagerSidebar").then((m) => ({ default: m.PluginSidebar })),
);

// Every save sink of the session goes through this guard: once fenced, a
// save is refused HERE (a clear not-committed outcome, counted for tests)
// instead of a CAS PUT that could land in the copy's new generation.
function fenceGuarded(sink: SaveBytes | undefined): SaveBytes | undefined {
  if (!sink) return undefined;
  return async (relPath, bytes, signal) => {
    if (isGatewayFenced()) {
      const w = window as { __pcbjamFencedSaves?: number };
      w.__pcbjamFencedSaves = (w.__pcbjamFencedSaves ?? 0) + 1;
      return { kind: "not-committed", message: FENCE_SAVE_MESSAGE };
    }
    return sink(relPath, bytes, signal);
  };
}

/**
 * Boots a KiCad tool directly in this React document (no iframe): builds the
 * Emscripten `Module` config, injects the proven harness scripts (wx.js +
 * <tool>.js, the same artifacts the e2e tests use) into the page, then syncs the
 * project tree into MEMFS and drives File→Open. See src/wasm/boot.ts for why the
 * runtime is single-instance per page load.
 */
const READER_COMMENTS_KEY = "pcbjam-reader-comments";
const REVIEWER_SELECTIONS_KEY = "pcbjam-reviewer-selections";
/** "1": the user closed the serial console of live simulation; it does not open by itself. */
const SIM_CONSOLE_CLOSED_KEY = "pcbjam:sim-console-closed";
/** A docked panel that is open behind another tab of its side comes to the front. */
function frontTab(id: string): void {
  const side = panelDock.sideOf(id);
  if (side) panelDock.activate(side, id);
}

/** The release whose toast this browser has shown (What's new, on a narrow window). */
const WHATS_NEW_TOAST_KEY = "pcbjam:whats-new-toast";

/** What the engine shows of KiCad's own interface: all of it, the canvas alone, or the
 *  viewer layout of a fork-offer session (toolbars, menu bar and status bar; side panels closed). */
type ChromeLayout = "full" | "hidden" | "viewer";

export function WasmTool({
  tool,
  slug,
  scopeId,
  projectId,
  files,
  targetPath,
  fetchBytes,
  fetchSiblingBytes,
  onStagedRevision,
  observedRevision,
  rememberObservedRevision,
  saveBytes: saveBytesProp,
  saveOutput: saveOutputProp,
  createFile,
  docSource,
  assetBaseUrl,
  libsSource,
  libScoped = false,
  libTarget,
  sourceDescriptor,
  readOnly = false,
  forkOffer = false,
  commentAccess,
  onChangeMobileMode,
  onUseMobileLayout,
  boot = null,
}: {
  tool: Tool;
  slug: string;
  /** Owning team's stable id (`"local"` when scope-less) — first room-id segment. */
  scopeId: string;
  /** Stable project id — used to key the collab room (see @pcbjam/shared). */
  projectId: string;
  files: ToolFile[];
  targetPath?: string;
  /** Where this project lives (local / remote-ro / remote-rw) — shown as a chip
   *  so the user knows whether/how Save persists. Omitted ⇒ no chip. */
  sourceDescriptor?: SourceDescriptor;
  /**
   * Override the library source the editor browses. Omitted ⇒ the configured
   * default (`libsSourceConfig`). Used to open a single library scoped to itself
   * — a specific backend lib, or a local `.kicad_sym`/`.kicad_mod` file.
   */
  libsSource?: LibsSource | null;
  /** A library editor opened on one library (`/:scope/libs/:lib`): shows the
   *  library files panel (libs 0020). */
  libScoped?: boolean;
  /** The library of a `libScoped` editor, as its page's address names it: plugins activate on it (no project). */
  libTarget?: { id: string; scope: string };
  /**
   * The composed boot payload (load-path-rework 0001 §6), when the page's ONE
   * boot round-trip answered: seeds identity, the lib listing + stack
   * resolves, and the project sync digest. Null ⇒ each consumer uses its
   * individual endpoint — the pre-boot behavior.
   */
  boot?: import("@/lib/boot-payload").BootPayload | null;
  /** Fetch one project-relative file's bytes (contract loader or local folder). */
  fetchBytes: (relPath: string) => Promise<Uint8Array>;
  /**
   * Fetch a sibling's bytes for a RESTAGE (a peer's write landing in MEMFS)
   * WITHOUT adopting its revision as the save base: the native editor does not
   * reload restaged files, so its next save must still CAS against what it
   * actually holds (proposal 21 S5a). Absent ⇒ `fetchBytes`.
   */
  fetchSiblingBytes?: (relPath: string) => Promise<Uint8Array>;
  /**
   * Files staged from the project sync namespace bundle never pass through
   * `fetchBytes`; this reports their listing revision so the source can record
   * the CAS ancestry `saveBytes` must publish against (see DriveOptions).
   */
  onStagedRevision?: (relPath: string, revision: number) => void;
  /**
   * Files-route change hints (project-sync 0002): the latest server revision
   * this client observed for a path (its own PUT ack — the echo check) and
   * the recorder for revisions learned from a peer's hint. Absent ⇒ hints
   * still restage siblings but every hint stamped with our user is treated
   * as a peer's (no echo suppression).
   */
  observedRevision?: (relPath: string) => number | undefined;
  rememberObservedRevision?: (relPath: string, revision: number) => void;
  /**
   * Persist one file the user saved in the editor (File→Save writes MEMFS, then
   * the wasm fires window.kicadCollab.onSave → this). API upload for backend
   * projects, disk write-back/download for local folders; omit to keep saves
   * MEMFS-only (e.g. Y.Doc-backed sessions).
   */
  saveBytes?: SaveBytes;
  /**
   * Persist a Gerber or drill file KiCad's Plot / Generate Drill Files wrote
   * into the project's folder (0007 P1); the newest one wins. Omit and those
   * outputs stay in this tab's MEMFS. A chip's firmware that is picked in the
   * Simulation parts list is stored through it too (live simulation): a new
   * build replaces the one before it.
   */
  saveOutput?: SaveBytes;
  /**
   * Create a new file in the project (tool-switch auto-create: eeschema's
   * "Switch to PCB Editor" when no board exists yet). Persisted BEFORE the
   * hook navigates, so the next ToolPage load finds it. Omit for sessions
   * that can't persist a new project file (read-only viewers, scratch and
   * local-folder sessions) — a missing switch target then stays a logged
   * no-op.
   */
  createFile?: (relPath: string, bytes: Uint8Array) => Promise<void>;
  /**
   * Where this project's DOCUMENT lives (see lib/config docSourceConfig):
   * "ydoc" materializes the target file from its collab room when the room has
   * state, with `fetchBytes` as the first-open fallback that seeds it. Defaults
   * to "api" (plain fetch + open). Local-folder sessions don't pass this.
   */
  docSource?: DocSource;
  /** Override the resolved WASM asset base (used verbatim, e.g. e2e fixtures).
   *  Default: resolveWasmBase(tool) — the CDN manifest folder, or flat /wasm. */
  assetBaseUrl?: string;
  /**
   * Read-only viewer session (read-only-viewer; see lib/read-only-mode): chrome
   * force-hidden with the toggle disabled, no presence/comments/drift, the
   * collab binding never seeds or pushes local edits, and the wasm frame is
   * locked via kicadSetReadOnly (zoom/pan only) — failing CLOSED when the
   * bundle lacks the export. Pair with an omitted `saveBytes`.
   */
  readOnly?: boolean;
  /**
   * Fork on edit (project-page 0006): this view-only session has the fork
   * offer. It then shows KiCad's toolbars, menu bar and status bar (the
   * engine's viewer layout: side panels closed, editing controls greyed out),
   * and a blocked action offers the fork. Without it, or when the layout is
   * not confirmed at boot, the session is the canvas-only viewer.
   */
  forkOffer?: boolean;
  /**
   * Comment capability (comments-ux 0003; lib/read-only-mode
   * resolveCommentAccess): "write" (default for editors), "comment" (a
   * read-only session that writes comments over the REST comment-op route),
   * "none" (a reader — comments render only behind the reader opt-in).
   */
  commentAccess?: CommentAccess;
  /**
   * Mobile 0002: present when this session may re-choose its mode (a writer
   * on a phone/tablet) — the session menu offers the switch.
   */
  onChangeMobileMode?: () => void;
  /** Undo of the desktop layout chosen on a mobile-detected device. */
  onUseMobileLayout?: () => void;
}) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  // Room the docked panels take at the window's sides. The schematic and the PCB editor
  // make that room inside their own layout (overlay-system 0009); for every other tool the
  // editor's box is narrowed by `docked.inset`.
  const docked = useDockedRoom();
  const rootRef = React.useRef<HTMLDivElement>(null);
  // Reader opt-in (comments-ux 0003 decision 6): plain read-only sessions
  // show comments only when asked, remembered per browser.
  const [readerComments, setReaderComments] = React.useState<boolean>(() => {
    try {
      return localStorage.getItem(READER_COMMENTS_KEY) === "1";
    } catch {
      return false;
    }
  });
  const readerCommentsRef = React.useRef(readerComments);
  readerCommentsRef.current = readerComments;
  // Reviewer selections (comments-ux 0003 §5.2 rule 5): editors may hide
  // commenters' selection outlines; default on, remembered per browser.
  const [reviewerSelections, setReviewerSelections] = React.useState<boolean>(() => {
    try {
      return localStorage.getItem(REVIEWER_SELECTIONS_KEY) !== "0";
    } catch {
      return true;
    }
  });
  const toggleReviewerSelections = React.useCallback(() => {
    setReviewerSelections((v) => {
      const next = !v;
      try {
        localStorage.setItem(REVIEWER_SELECTIONS_KEY, next ? "1" : "0");
      } catch {
        /* session-only */
      }
      setReviewerSelectionsVisible(next);
      presenceBridgeRef.current?.refresh?.();
      return next;
    });
  }, []);
  React.useEffect(() => {
    setReviewerSelectionsVisible(reviewerSelections);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initial sync only
  }, []);
  // KiCad parked on a wait takes no input: say so in the console, with what it waits on.
  React.useEffect(() => startStallWatch(), []);
  // The browser stopped sending mouse moves (clicks land where no move went): say so.
  React.useEffect(
    () =>
      startInputWatch({
        onToast: () =>
          toast.warning(
            "Your browser has stopped sending mouse movements to the editor, so the crosshair won't follow the mouse. A browser extension or the browser itself can cause this: try closing all your browser windows and opening them again.",
            { duration: Infinity, testId: "input-teleport-toast" },
          ),
      }),
    [],
  );
  const lastCommentsDocRef = React.useRef<{ doc: import("yjs").Doc | undefined; docPath: string } | null>(null);
  const startedRef = React.useRef(false);
  // Mobile device (features/mobile): boot installs the touch-gesture shim.
  // Chrome/overlay visibility is the separate runtime toggle below.
  const mobileUi = React.useMemo(() => isMobileMode(), []);
  // Figma-like "hide UI" toggle: small screens (phones, tablets, narrow
  // windows — startsChromeHidden) default to hidden, the floating button /
  // Cmd+\ flips it live; shell overlays key off this, and the layout
  // effect below applies it to the wasm frame.
  const chromeHidden = useChromeHidden();
  // Read-only sessions force-hide the chrome without touching the module-global
  // toggle state (SPA-navigating away keeps normal behavior elsewhere).
  // Since fork on edit this says two things that used to be one. This one: the
  // shell's floating viewer panels (layers, sheets, inspector) stand in for
  // KiCad's side panels. True for every viewer, also the one with toolbars:
  // KiCad's side panels stay closed there.
  const effectiveChromeHidden = readOnly || chromeHidden;
  // The other one: what the engine shows of KiCad's own interface.
  // "viewer" is the fork-offer session whose boot confirmed the viewer layout
  // (settleViewerChrome); a locked session never gets "full".
  const [viewerToolbars, setViewerToolbars] = React.useState(false);
  // The engine gave the viewer layout up (it could not put it back) and shows
  // the canvas alone: for the rest of this session the toolbars stay away.
  const viewerLayoutLostRef = React.useRef(false);
  const chromeLayout: ChromeLayout = readOnly
    ? viewerToolbars
      ? "viewer"
      : "hidden"
    : chromeHidden
      ? "hidden"
      : "full";
  // What the engine was last told (null: nothing yet, the frame is as KiCad built it).
  const appliedRef = React.useRef<ChromeLayout | null>(null);
  const driftRef = React.useRef<{ stop(): void } | null>(null);
  const presenceRef = React.useRef<PresenceHandle | null>(null);
  const presenceBridgeRef = React.useRef<{ destroy(): void; refresh?: () => void } | null>(null);
  // Follow-user (0008): mirror a peer's viewport until local input breaks it.
  const followRef = React.useRef<FollowHandle | null>(null);
  // Project-wide presence room (0006): joined once per session, survives
  // eeschema sheet rebinds — the bridge re-reads it on every startPresence.
  const crossAppRef = React.useRef<CrossAppHandle | null>(null);
  // Project comments document (git-integration 0001): the `~comments` room
  // every session of the project opens beside its file room(s). Joined once
  // per session in the boot fan-out; the comments controller filters it by
  // the bound file and is REBOUND (not recreated) on eeschema sheet switches.
  const commentsDocRef = React.useRef<KicadDocSession | null>(null);
  const siblingRestageRef = React.useRef<SiblingRestageHandle | null>(null);
  const filesWatchRef = React.useRef<FilesWatchHandle | null>(null);
  // Set at the boot effect's cleanup; deferred starters bail on it (the
  // sibling-restage idle stagger can fire after unmount).
  const disposedRef = React.useRef(false);
  const sheetManagerRef = React.useRef<SheetCollabManager | null>(null);
  // Board sidecars KiCad writes outside the save chokepoints (proposal 21 S6).
  const sidecarSweepRef = React.useRef<SidecarSweep | null>(null);
  // Gerbers and drill files the Plot dialogs write outside them (0007 P1).
  const plotOutputsRef = React.useRef<PlotOutputCapture | null>(null);
  // Placeholder folders of a scoped stage (project-sync 0003); null = whole tree staged.
  const lazyDirsRef = React.useRef<LazyDirs | null>(null);
  // The project's .kicad_pro / .kicad_dru as live rooms (proposal 21 WP5).
  const sidecarRoomsRef = React.useRef<SidecarRooms | null>(null);
  // Its owning handle, so unmount tears the room socket + doc down — eeschema's
  // equivalent lives inside sheetManagerRef.
  const collabHandleRef = React.useRef<KicadCollabHandle | null>(null);
  const [status, setStatus] = React.useState("Loading tool…");
  const [logs, setLogs] = React.useState<string[]>([]);
  const [showLog, setShowLog] = React.useState(false);
  const consolePanelRef = React.useRef<HTMLDivElement>(null);
  const [oomExhausted, setOomExhausted] = React.useState(false);
  // Tab census (0009): answer other tabs, warn in Firefox about editors sharing
  // one process, and list them in the out-of-memory dialog.
  const census = useTabCensus(tool);
  const [oomOtherTabs, setOomOtherTabs] = React.useState<EditorTabInfo[]>([]);
  React.useEffect(() => {
    if (oomExhausted) void census.otherTabs().then(setOomOtherTabs);
  }, [oomExhausted, census.otherTabs]);
  // Terminal failure, rendered INDEPENDENTLY of `ready`. The boot overlay only
  // exists while `!ready`, so anything that killed the runtime after the editor
  // came up (a wasm abort/trap, a failed staging fetch surfacing late) used to
  // leave a blank page with no explanation at all — the "white screen of death".
  const [fatal, setFatal] = React.useState<string | null>(null);
  // Generation fence (git-integration 0004 §E): the gateway refused this
  // tab's working-copy generation. Terminal — the banner stays until reload.
  const [fenced, setFenced] = React.useState(() => isGatewayFenced());
  React.useEffect(
    () =>
      onGatewayFenced(() => {
        // A branch-following view (git-integration 0005) advanced to a newer
        // commit: nothing of the viewer's can be lost — reload onto it.
        if (fenceReloadsSilently(currentCopyRef())) {
          window.location.reload();
          return;
        }
        setFenced(true);
      }),
    [],
  );
  const saveBytes = React.useMemo(() => fenceGuarded(saveBytesProp), [saveBytesProp]);
  const saveOutput = React.useMemo(() => fenceGuarded(saveOutputProp), [saveOutputProp]);
  // Editor lifecycle for the loading chrome: false until the tool has booted +
  // opened (covers the big WASM-compile freeze with a full-screen overlay).
  const [ready, setReady] = React.useState(false);
  // Download progress for the (large) wasm, and a "this is taking too long" flag
  // the overlay raises after a while so a stuck load doesn't read as a silent hang.
  const [progress, setProgress] = React.useState<{
    loaded: number;
    total: number;
  } | null>(null);
  const [slow, setSlow] = React.useState(false);
  // Download-consent gate (standalone-load-ux 0001): non-null while the boot
  // waits on the user's OK before pulling the (large) cold wasm + lib bundles.
  const [consent, setConsent] = React.useState<ConsentInfo | null>(null);
  const consentResolveRef = React.useRef<((ok: boolean) => void) | null>(null);
  // This bundle+version finished downloading before (completion marker) — the
  // load overlay says "from cache" instead of the first-download excuse.
  const [warmBoot, setWarmBoot] = React.useState(false);
  // Load-screen pre-sync progress: warming the project's lib bundles into IDB in
  // parallel with the wasm download. Null when idle/done. Counts only (no
  // "current lib") — the fetches run several-at-a-time, so there is no single
  // current one, and a fixed label keeps the line still while it ticks.
  const [libSync, setLibSync] = React.useState<{
    kind: string;
    done: number;
    total: number;
  } | null>(null);
  // Project-file staging progress (fetch + MEMFS write, overlapping the wasm
  // download) for the boot overlay's "Project files" line. Null when idle/done.
  const [fileSync, setFileSync] = React.useState<{
    done: number;
    total: number;
  } | null>(null);
  // The one libs source instance the running editor uses (set by the boot
  // effect) — the libset toast's action needs it to re-list and load.
  const activeLibsSourceRef = React.useRef<LibsSource | null>(null);
  // Every library / document notice (toasts, stale-lib state, load badges) —
  // state + listeners in useLibNotices, rendered by NoticeStack / SessionMenu
  // / LibLoadingOverlay below.
  const notices = useLibNotices({ getLibsSource: () => activeLibsSourceRef.current });
  // A save path entered the DURABLE blocked state (409 conflict / unknown
  // commit state — save-flow's absorbing blockedPaths). Rendered as a
  // persistent banner, never auto-dismissed: further Ctrl+S on the path is
  // silently absorbed, so without this surface the user would keep "saving"
  // into the void.
  const [saveBlocked, setSaveBlocked] = React.useState<SaveBlock | null>(null);
  const [fileGone, setFileGone] = React.useState<FileGoneNotice | null>(null);
  // The OTHER users in this document's collab room (awareness roster) — drives
  // the PresenceRoster chip next to SourceChip. Empty when collab is off, the
  // provider has no awareness (kind "none"), or nobody else is here.
  const [peers, setPeers] = React.useState<PresencePeer[]>([]);
  // "Report a problem" (problem-reports 0001): what the report says was open.
  const reportProject = React.useMemo(
    () => ({
      scope: currentScope(),
      slug,
      projectId,
      tool,
      file: targetPath,
      files,
      sourceKind: libScoped ? undefined : sourceDescriptor?.kind,
      readOnly,
      peers: peers.length,
    }),
    [slug, projectId, tool, targetPath, files, libScoped, sourceDescriptor, readOnly, peers.length],
  );
  // eeschema: the sheet THIS client is bound to — the roster dims peers whose
  // skeleton state says they're on a different sheet (collab-presence 0003).
  const [activeSheetPath, setActiveSheetPath] = React.useState<string | undefined>();
  // Follow-user (0008): the followed roster client, for the ring + banner.
  const [followingTarget, setFollowingTarget] = React.useState<FollowTarget | null>(null);
  // Comments (0005): the bound doc's controller + the live viewport transform
  // the DOM layer maps world→CSS with. Both rebind with the collab session
  // (per sheet in eeschema).
  const [commentsCtl, setCommentsCtl] = React.useState<CommentsController | null>(null);
  // The overlay menu's comments section (0010): a ref-callback slot the
  // CommentLayer portals its bar/panel into; null while the menu is closed.
  const [commentsSlot, setCommentsSlot] = React.useState<HTMLDivElement | null>(null);
  const [viewportState, setViewportState] = React.useState<ViewportState | null>(null);
  const commentsRef = React.useRef<CommentsController | null>(null);
  const startCommentsRef = React.useRef<
    ((doc: import("yjs").Doc | undefined, docPath: string) => void) | null
  >(null);
  const toggleReaderComments = React.useCallback(() => {
    setReaderComments((v) => {
      const next = !v;
      readerCommentsRef.current = next;
      try {
        localStorage.setItem(READER_COMMENTS_KEY, next ? "1" : "0");
      } catch {
        /* storage unavailable — session-only */
      }
      const last = lastCommentsDocRef.current;
      if (last) startCommentsRef.current?.(last.doc, last.docPath);
      return next;
    });
  }, []);
  // Viewer panels (viewer-panels): the SelectionInspector's data doc — the
  // bound collab doc (pcbnew: the board room; eeschema: the ACTIVE sheet's
  // room, re-pointed on navigation). Null without a doc room (?collab=0).
  const [panelDoc, setPanelDoc] = React.useState<Y.Doc | null>(null);
  // Test/debug handle (mirrors __pcbjamComments): the shared document of the board or sheet
  // on screen. The fork-on-edit e2e counts this tab's own transactions on it: a view-only
  // session makes none.
  React.useEffect(() => {
    (window as { __pcbjamCollabDoc?: unknown }).__pcbjamCollabDoc = panelDoc;
  }, [panelDoc]);
  // A tour's Back restores the same room's document (overlay/tours/checkpoints.ts).
  React.useEffect(() => {
    setTourDoc(panelDoc);
    return () => setTourDoc(null);
  }, [panelDoc]);
  // Plugins and tutorials follow the backend's toggles for this session
  // (`/api/me` features, seeded from the boot payload); the dev-only local
  // lab turns plugins on without a backend.
  const pluginsOn = useSessionFeature("plugins");
  const tutorialsOn = useSessionFeature("tutorials");
  // Tutorials run on the plugin machinery without `plugins` (plugins 0021):
  // the server then lists tutorials only, and the Session menu shows the
  // Tutorials section without the Plugins one.
  const tutorialsOnly = !pluginsOn && tutorialsOn && !localPluginLab;
  // A project's own symbol or footprint editor (ai-chat 0034): plugins that name the surface run there too. It
  // has no project file and no shared document; the library page's editor has no project at all.
  const projectSymbolEditor = (tool === "symbol_editor" || tool === "footprint_editor") && !libScoped && projectId !== "local";
  // A library opened in its own editor from its page: plugins run on the library itself, no project. Only a
  // library the backend holds (its id), never a CDN one.
  const libraryEditor = (tool === "symbol_editor" || tool === "footprint_editor") && !!libScoped && !!libTarget?.scope && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(libTarget.id);
  const partEditor = projectSymbolEditor || libraryEditor;
  const pluginPocEnabled = (pluginsOn || tutorialsOn || localPluginLab) && (tool === "pcbnew" || tool === "eeschema" || partEditor);
  const pluginLibrary = React.useMemo(() => (libTarget ? { id: libTarget.id, scope: libTarget.scope, name: libTarget.id, library: { id: libTarget.id } } : null), [libTarget?.id, libTarget?.scope]);
  /** The plugin sidebar reads a shared document; a library editor has none, so it gets an empty one. */
  const [libraryPanelDoc] = React.useState(() => new Y.Doc());
  const [pluginView, setPluginView] = React.useState<PluginView>(null);
  const pluginCatalog = usePluginCatalog(ready && pluginPocEnabled);
  // A tutorial just started here (Tutorials menu / web Tutorials page): open its panel.
  useTutorialFromUrl(pluginCatalog, setPluginView, pluginPocEnabled && tutorialsOn && !localPluginLab);
  // What's new: the release notes' row and panel, the "new" dots, and PCBJam AI's offer for a
  // Free account. No feature toggle: every signed-in session asks (the identity is loaded before
  // `ready`). All of it is decoration: `news` stays null for an anonymous session and when the
  // backend doesn't answer or has no such endpoint.
  const news = useWhatsNew(ready && sessionIdentity() !== null);
  const [newsOpen, setNewsOpen] = React.useState(false);
  // The release the open panel shows.
  const [newsVersion, setNewsVersion] = React.useState<string | null>(null);
  const [aiOfferOpen, setAiOfferOpen] = React.useState(false);
  // Of the two panels, the one opened or pressed last is on top where they overlap.
  const [frontPanel, setFrontPanel] = React.useState<"news" | "ai">("news");
  const newsToFront = React.useCallback(() => setFrontPanel("news"), []);
  const aiToFront = React.useCallback(() => setFrontPanel("ai"), []);
  const pluginRows = pluginPocEnabled && !tutorialsOnly;
  const aiPlugin = pluginRows
    ? pluginCatalog.plugins.find((p) => p.manifest.id === AI_CHAT_PLUGIN && p.source !== "tutorial")
    : undefined;
  const aiPluginKey = aiPlugin ? pluginKey(aiPlugin) : null;
  // On Free, with PCBJam AI part of Pro: the person has no plugin, and gets the row and the offer.
  const aiOffer = pluginRows && !aiPlugin && news?.ai === "offer";
  const aiFresh = !!news?.fresh.includes(OPEN_AI_CHAT) && (!!aiPlugin || aiOffer);
  const showNews = React.useCallback((open: boolean, version?: string) => {
    setNewsOpen(open);
    if (!open) return;
    // Settled before the notes are marked seen: after that nothing is unread.
    setNewsVersion(version ?? featuredRelease(whatsNew.get())?.version ?? null);
    whatsNew.markSeen();
    frontTab(WHATS_NEW_PANEL);
    setFrontPanel("news");
  }, []);
  const openAi = () => {
    whatsNew.markTried(OPEN_AI_CHAT);
    setFrontPanel("ai");
    if (aiPluginKey) {
      setPluginView({ kind: "plugin", id: aiPluginKey });
      frontTab(pluginPanelKey(aiPluginKey));
    } else if (aiOffer) {
      setAiOfferOpen(true);
      frontTab(AI_OFFER_PANEL);
    }
  };
  // `?ai=1` on the page's address (the web app's "Open in editor with AI" beside a part's review): the chat
  // opens once it is there for this person, as its row in the menu would open it.
  const aiAsked = React.useRef(typeof window !== "undefined" && new URLSearchParams(window.location.search).get("ai") === "1");
  React.useEffect(() => {
    if (!aiAsked.current || !aiPluginKey) return;
    aiAsked.current = false;
    openAi();
  }, [aiPluginKey]);
  // The chat is on screen, however it got there (its row, the notes' button, the panel the
  // editor reopened): its "new" dot has done its job.
  const aiShown = !!aiPluginKey && pluginView?.kind === "plugin" && pluginView.id === aiPluginKey;
  React.useEffect(() => {
    if (aiShown && aiFresh) whatsNew.markTried(OPEN_AI_CHAT);
  }, [aiShown, aiFresh]);
  // The offer is open and PCBJam AI became theirs (the trial started here, or they came back
  // from the billing page with Pro): the chat takes the offer's place, on the same side when
  // the offer was docked.
  const onTrialStarted = React.useCallback(() => {
    void whatsNew.refresh();
    void pluginCatalog.refresh();
  }, [pluginCatalog.refresh]);
  React.useEffect(() => {
    if (!aiOfferOpen || !aiPluginKey) return;
    const key = pluginPanelKey(aiPluginKey);
    const side = panelDock.sideOf(AI_OFFER_PANEL);
    if (side && !panelDock.sideOf(key)) panelDock.dock(key, side, "PCBJam AI");
    setAiOfferOpen(false);
    setPluginView({ kind: "plugin", id: aiPluginKey });
  }, [aiOfferOpen, aiPluginKey]);
  // A big release (its file says `modal: true`) with highlights shows them once, by themselves:
  // the panel opens, docked on the right unless the person keeps it elsewhere, and that counts
  // as seen, so the web app's dialog stays away. A narrow window has no room for the panel
  // beside the editor: there a toast says so, once per browser, and the dot stays until the
  // notes were opened. A release of notes only opens nothing, and neither does anything for a
  // person who ticked "Don't show this after updates" (in the web app).
  const announce = announcedRelease(news)?.version;
  React.useEffect(() => {
    if (!announce) return;
    if (roomToDock()) {
      showNews(true, announce);
      return;
    }
    try {
      if (localStorage.getItem(WHATS_NEW_TOAST_KEY) === announce) return;
      localStorage.setItem(WHATS_NEW_TOAST_KEY, announce);
    } catch {
      return; // no storage: no way to show it only once
    }
    toast(`PCBJam ${announce} is out`, {
      id: "whats-new",
      testId: "whats-new-toast",
      duration: 15_000,
      action: { label: "See what's new", onClick: () => showNews(true, announce) },
    });
  }, [announce, showNews]);
  // Read-only sessions never bind presence, so the inspector's selection
  // store is fed by this minimal local handler (+ the C++ input hooks).
  const localSelectionRef = React.useRef<{ destroy(): void } | null>(null);
  // Read-only sessions boot with BOTH panels open as collapsed headers
  // (viewer-panels): discoverable without a trip through the menu; a stored
  // per-browser choice wins over the default.
  const [layersOpen, setLayersOpenState] = React.useState<boolean>(() => {
    try {
      const stored = localStorage.getItem(LAYERS_OPEN_KEY);
      if (stored !== null) return stored === "1";
    } catch {
      /* private mode */
    }
    return readOnly === true;
  });
  const setLayersOpen = React.useCallback((v: boolean) => {
    setLayersOpenState(v);
    try {
      localStorage.setItem(LAYERS_OPEN_KEY, v ? "1" : "0");
    } catch {
      /* private mode */
    }
  }, []);
  // POC import-from-file panel (import-item): session-only, not persisted.
  const [importOpen, setImportOpen] = React.useState<boolean>(false);
  // Simulation parts list (live simulation): session-only, not persisted.
  const [simPartsOpen, setSimPartsOpen] = React.useState<boolean>(false);
  const [inspectorOpen, setInspectorOpenState] = React.useState<boolean>(() => {
    try {
      const stored = localStorage.getItem(INSPECTOR_OPEN_KEY);
      if (stored !== null) return stored === "1";
    } catch {
      /* private mode */
    }
    return readOnly === true;
  });
  const setInspectorOpen = React.useCallback((v: boolean) => {
    setInspectorOpenState(v);
    try {
      localStorage.setItem(INSPECTOR_OPEN_KEY, v ? "1" : "0");
    } catch {
      /* private mode */
    }
  }, []);
  // Sheet navigator (sheet-panel): eeschema's stand-in for the wx hierarchy
  // pane. Open by default like the other viewer panels, but only ever RENDERS
  // when the hierarchy has sub-sheets (see sheetsMod) — a flat schematic
  // shouldn't pay for an empty panel.
  const [sheetsOpen, setSheetsOpenState] = React.useState<boolean>(() => {
    try {
      const stored = localStorage.getItem(SHEETS_OPEN_KEY);
      if (stored !== null) return stored === "1";
    } catch {
      /* private mode */
    }
    return true;
  });
  const setSheetsOpen = React.useCallback((v: boolean) => {
    setSheetsOpenState(v);
    try {
      localStorage.setItem(SHEETS_OPEN_KEY, v ? "1" : "0");
    } catch {
      /* private mode */
    }
  }, []);
  // A doc session that connected but has not been ADOPTED by an owner yet
  // (collab handle / sheet manager). Owned here so a boot failure, an
  // open-never-settled degrade, or unmount can destroy it instead of leaking
  // the socket + doc (findings C-1).
  const pendingDocSessionRef = React.useRef<KicadDocSession | null>(null);
  // Tear down every collab surface that dispatches into the wasm on ws/doc
  // events. Shared by the unmount cleanup AND the terminal-error promote
  // (findings C-7): after a terminal wasm death, a still-connected room kept
  // delivering awareness/doc updates and each one re-entered the dead
  // instance — an unbounded ticket storm underneath the fatal overlay.
  const teardownCollab = React.useCallback(() => {
    localSelectionRef.current?.destroy();
    localSelectionRef.current = null;
    setPanelDoc(null);
    commentsRef.current?.destroy();
    commentsRef.current = null;
    followRef.current?.destroy();
    followRef.current = null;
    presenceBridgeRef.current?.destroy();
    presenceBridgeRef.current = null;
    presenceRef.current?.destroy();
    presenceRef.current = null;
    crossAppRef.current?.destroy();
    crossAppRef.current = null;
    const commentsDoc = commentsDocRef.current;
    commentsDocRef.current = null;
    if (commentsDoc) {
      try {
        commentsDoc.provider.destroy();
        commentsDoc.doc.destroy();
      } catch {
        /* teardown is best-effort */
      }
    }
    siblingRestageRef.current?.destroy();
    siblingRestageRef.current = null;
    sidecarRoomsRef.current?.destroy();
    sidecarRoomsRef.current = null;
    plotOutputsRef.current?.stop();
    plotOutputsRef.current = null;
    filesWatchRef.current?.destroy();
    filesWatchRef.current = null;
    driftRef.current?.stop();
    driftRef.current = null;
    // Tears down every warm room's provider/doc (the only place providers are
    // destroyed — switching sheets keeps them connected) and clears drift via
    // onActiveChange(null).
    sheetManagerRef.current?.destroy();
    sheetManagerRef.current = null;
    // The single-room (pcbnew/pl_editor) counterpart: binding + provider +
    // doc. Without this the board room's socket survived navigation.
    collabHandleRef.current?.destroy();
    collabHandleRef.current = null;
    const pending = pendingDocSessionRef.current;
    pendingDocSessionRef.current = null;
    if (pending) {
      try {
        pending.provider.destroy();
        pending.doc.destroy();
      } catch {
        /* teardown is best-effort */
      }
    }
  }, []);
  // Unread-comments rollup for the FAB badge (comments-ux 0001 C).
  const [commentsUnread, setCommentsUnread] = React.useState({ threads: 0, mentioned: false });
  const onCommentsUnread = React.useCallback(
    (threads: number, mentioned: boolean) => setCommentsUnread({ threads, mentioned }),
    [],
  );
  // Live canvas theme (comments-ux 0002 F4): shell toggles drive the GAL color
  // theme through the bridge when the loaded wasm exposes it; older builds
  // just keep their boot-seeded theme.
  const theme = useThemeValue();
  React.useEffect(() => {
    if (!ready) return;
    const mod = (window as { Module?: { kicadSetColorTheme?: (name: string) => void } }).Module;
    mod?.kicadSetColorTheme?.(theme === "dark" ? "pcbjam-dark" : "_builtin_default");
  }, [theme, ready]);
  // Dev-time presence style tuner (VITE_PRESENCE_TUNER=1) — set once the wasm
  // exposes the style bridge, mounts the floating panel.
  // View-only / commenter sessions have no wx "Tools" menu to switch
  // editors from — offer the counterpart document (same stem preferred) as
  // a menu row instead. Editors keep the native menu item.
  const jumpTool = React.useMemo(() => {
    if (!readOnly || (tool !== "pcbnew" && tool !== "eeschema")) return null;
    const other: Tool = tool === "pcbnew" ? "eeschema" : "pcbnew";
    const path = chooseToolFile(files, other, undefined, targetPath);
    if (!path) return null;
    return {
      tool: other,
      label: other === "pcbnew" ? "Open PCB" : "Open schematic",
      onClick: () => {
        markDeliberateNavigation();
        window.location.assign(projectPath(currentScope(), slug, path) + window.location.search);
      },
    };
  }, [readOnly, tool, files, targetPath, slug]);
  const [tunerMod, setTunerMod] = React.useState<TunerModule | null>(null);
  // Mount as soon as the wasm is up — NOT from the comments start path, which
  // plain readers never enter (comments are opt-in for them since 0003 C).
  React.useEffect(() => {
    if (!ready || !PRESENCE_TUNER_ENABLED) return;
    const mod = (window as { Module?: unknown }).Module;
    if (hasTunerBridge(mod)) setTunerMod(mod);
  }, [ready]);

  // wx's window-level keydown handler forwards Ctrl/Cmd+C to the wasm app and
  // preventDefaults it, so the browser's native "copy selection" never runs —
  // log text could be selected but not copied. When the selection lives in the
  // console panel, or in a panel marked `data-native-copy`,
  // intercept the chord in the CAPTURE phase (ahead of wx's bubble-phase
  // listener) and stop propagation; the default copy still fires.
  // A canvas mousedown would normally collapse a selection, but wx
  // preventDefaults that too — mirror it, or a stale log selection would keep
  // stealing the editor's own Ctrl+C.
  React.useEffect(() => {
    const selectionInConsole = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.anchorNode) return false;
      const el = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode.parentElement;
      return (consolePanelRef.current?.contains(sel.anchorNode) ?? false) || !!el?.closest("[data-native-copy]");
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c" && selectionInConsole())
        e.stopPropagation();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof HTMLCanvasElement && selectionInConsole())
        window.getSelection()?.removeAllRanges();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, []);

  // The same preventDefault keeps a press on the editor from taking focus off an
  // overlay: after typing in the AI chat (an iframe) or a panel's filter, Esc, E and
  // Ctrl+Z went on to that input. A press inside wx's own windows hands focus back to
  // the page, where wx's window-level key listener reads it. wx's DOM controls (dialog
  // fields, in those same windows) keep theirs.
  React.useEffect(() => {
    const inWx = (n: Node | null) =>
      !!n && !!(document.getElementById("main-window")?.contains(n) || document.getElementById("window-container")?.contains(n));
    const onPointerDown = (e: PointerEvent) => {
      const focused = document.activeElement;
      if (!(e.target instanceof Node) || !inWx(e.target)) return;
      if (!focused || focused === document.body || inWx(focused)) return;
      (focused as HTMLElement).blur?.();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, []);

  const append = React.useCallback((msg: string) => {
    // Mirror into the React-independent fatal-screen ring: if React ever
    // unmounts itself on a crash, the DOM floor still has the full log.
    recordFatalLog(msg);
    setLogs((prev) => [...prev.slice(-800), msg]);
  }, []);

  // "Taking too long": once the tool has been loading for a while without
  // becoming ready, surface a hint (slow link / something may be wrong) + a
  // reload, so a stalled boot doesn't look like a frozen blank screen. Paused
  // while the consent dialog is up — waiting on the user isn't "slow".
  React.useEffect(() => {
    if (ready || consent) return;
    const t = setTimeout(() => setSlow(true), 60_000);
    return () => clearTimeout(t);
  }, [ready, consent]);

  // Runtime death AFTER the boot succeeded. A wasm trap ("indirect call
  // signature mismatch", "table index is out of bounds") or an abort() arrives
  // as a window error / unhandled rejection long after `ready` flipped, with the
  // boot overlay already gone — so without this the page just goes blank. Only
  // genuinely terminal signatures promote to the fatal overlay; ordinary app
  // errors must not hijack a working editor.
  React.useEffect(() => {
    // The predicate lives in wasm/terminal-error.ts (unit-tested there) and is
    // shared with the error reporter, so the overlay and Better Stack can never
    // disagree about what "terminal" means.
    //
    // It checks the error's TYPE first — every trap in this family is a
    // `WebAssembly.RuntimeError` whatever the engine calls it — with the message
    // patterns kept only as a fallback for the paths that lose the Error object
    // (a worker ErrorEvent crosses the realm boundary with `error: null`).
    //
    // That ends the per-engine spelling chase this check kept losing. Matching
    // the message alone had three live holes: `RuntimeError` was listed but
    // never appears IN `.message`; Chrome's bare "unreachable" and "null
    // function" (the v0.1.20 prod log) matched nothing; and narrowing
    // "table index is out of bounds" to `\bindex out of bounds` for Firefox's
    // spelling silently stopped matching Chrome's. The type check covers all
    // of them, and the fallback pattern is now a superset of the old one.
    // Promote to the fatal screen AND pop the console open: the log panel is
    // the only account of what was loading, so a fatal must never leave it
    // collapsed behind a mystery blue screen.
    const promote = (kind: string, msg: string) => {
      append(`[fatal] ${kind}: ${msg}`);
      append(dumpTrace());
      // The scheduler flight recorder: event ring + wait/activation state at
      // death — the targeting data for suspension-machinery traps
      // (__wxWaitDump, jspi-scheduler.js).
      const dumper = (
        window as Window & {
          __wxWaitDump?: () => unknown;
        }
      );
      const rec = dumper.__wxWaitDump?.();
      if (rec) append(JSON.stringify(rec));
      // Stop the ticket storm (findings C-7): every ws-driven collab ingress
      // (remote applies, presence push, comment pins, follow fit, drift saves)
      // re-armed on the next event and re-entered the DEAD instance behind
      // the overlay. Terminal means the native lifetime is over — unhook it.
      teardownCollab();
      setFatal(msg);
      setShowLog(true);
      // Arm the React-independent floor too: it stays invisible while our
      // overlay is up, and takes over the instant React dies.
      showFatalScreen(msg);
    };
    const onError = (e: ErrorEvent) => {
      const msg = errorMessage(e.error, e.message);
      if (!isTerminalError(e.error, msg)) return;
      promote("window error", msg);
    };
    const onRejection = (e: PromiseRejectionEvent) => {
      const msg = errorMessage(e.reason);
      if (!isTerminalError(e.reason, msg)) return;
      promote("unhandled rejection", msg);
    };
    // With PROXY_TO_PTHREAD, main()/wx/timers — and therefore every wasm
    // trap in this family — throw INSIDE a pthread worker. A worker's uncaught
    // error fires an ErrorEvent on the Worker OBJECT, never on `window`, so the
    // two listeners below can't see the very traps this overlay exists for
    // (v0.1.19 prod: three "Uncaught RuntimeError"s, overlay never promoted).
    // Wrap the constructor attach-only: the glue spawns all pthread workers
    // from this realm, so every one gets an error tap.
    const NativeWorker = window.Worker;
    const onWorkerError = (e: ErrorEvent) => {
      const msg = errorMessage(e.error, e.message);
      if (!isTerminalError(e.error, msg)) return;
      promote("worker error", msg);
    };
    const PatchedWorker = function (
      this: unknown,
      ...args: ConstructorParameters<typeof Worker>
    ) {
      const w = new NativeWorker(...args);
      w.addEventListener("error", onWorkerError);
      return w;
    } as unknown as typeof Worker;
    PatchedWorker.prototype = NativeWorker.prototype;
    window.Worker = PatchedWorker;
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.Worker = NativeWorker;
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, [append]);

  React.useEffect(() => {
    const win = window as ToolWindow;
    const removeNavigationHook = installToolNavigationHook(win, {
      slug,
      files,
      targetPath,
      createFile,
      log: append,
    });

    // File→Quit leaves the editor for the project overview. Lib editors
    // (/:scope/libs/:name) go back to where they were opened from: a
    // same-origin `?return=` path the management app passes, else its library
    // page (libs 0020 P8); a plain standalone has no library page, so home.
    // Both are non-editor surfaces: on a backed deploy (APP_URL set) they
    // belong to the management app, so quit goes straight there (one hop
    // instead of letting App.tsx's 0006 redirect bounce it).
    const segments = win.location.pathname.split("/").filter(Boolean);
    const exitPath =
      segments[1] === "libs"
        ? libExitPath(segments[2], win.location.search)
        : projectPath(currentScope(), slug);
    const removeQuitHook = installQuitHook(win, {
      exitUrl: redirectTargetFor(APP_URL, exitPath) ?? exitPath,
      log: append,
    });

    return () => {
      removeNavigationHook();
      removeQuitHook();
    };
  }, [slug, files, targetPath, createFile, append]);

  React.useEffect(() => {
    // Guard re-entry: the WASM runtime is process-global and must boot exactly
    // once (see boot.ts). StrictMode is disabled app-wide for the same reason.
    if (startedRef.current) return;
    startedRef.current = true;

    const container = containerRef.current;
    if (!container) {
      setStatus("Error: tool container not mounted");
      return;
    }

    // Fresh mount (or StrictMode re-run): re-arm the deferred starters.
    disposedRef.current = false;
    // This mount's name for the docked panels' room (dock-room.ts): an answer that comes for
    // a mount that is gone must not touch the next one's.
    const dockOwner = {};

    const win = window as ToolWindow;

    // OOM recovery (feature 0002): watch for soft aborts + a stale hard-kill
    // sentinel, respawning a fresh tab (capped). If the chain is already
    // exhausted, skip boot and show the terminal dialog.
    const oom = createOomWatch({
      channelKey: `${slug}:${targetPath ?? tool}`,
      showExhaustedDialog: () => setOomExhausted(true),
      log: append,
    });
    const { proceed } = oom.start();
    if (!proceed) return;

    // (Re)bind presence to a collab room's awareness (collab-presence 0001):
    // publish this user's identity and mirror the peers into the roster chip.
    // pcbnew/pl_editor bind once; eeschema rebinds per active sheet, so the
    // roster shows who is on the SAME sheet (room = sheet).
    const startPresence = (
      provider: YjsProvider | undefined,
      sheetPath?: string,
      doc?: import("yjs").Doc,
    ) => {
      // Invisible observer (read-only-viewer): never bind presence — no roster,
      // no cursor/selection emit, no awareness state (peers stays empty).
      // Commenters (comments-ux 0003 §5.2) are the exception: they publish
      // a role-pinned state — cursor + selection, never a lock.
      const commenter = readOnly && commentAccess === "comment";
      if (readOnly && !commenter) return;
      followRef.current?.destroy();
      followRef.current = null;
      setFollowingTarget(null);
      presenceBridgeRef.current?.destroy();
      presenceBridgeRef.current = null;
      presenceRef.current?.destroy();
      presenceRef.current = null;
      const awareness = provider?.awareness;
      if (!awareness) {
        setPeers([]);
        return;
      }
      const presence = createPresence({
        awareness,
        user: presenceUser(),
        tool,
        sheetPath,
        ...(commenter ? { role: "commenter" as const } : {}),
        // Round-robin colors seeded by the doc's comment authors (0009 C):
        // claims avoid their slots, an author rejoining adopts their own.
        // The authors live in the project comments document (0001); the
        // file doc only still carries them in legacy single-doc sessions.
        ...(commentsDocRef.current || doc
          ? { seedColors: () => commentAuthorColors(commentsDocRef.current?.doc ?? doc!) }
          : {}),
      });
      presenceRef.current = presence;
      // Test/debug handle (mirrors __pcbjamComments): peers as this tab sees them.
      (win as { __pcbjamPresence?: typeof presence }).__pcbjamPresence = presence;
      presence.subscribe(setPeers);
      setPeers(presence.peers());
      setActiveSheetPath(sheetPath);
      // Canvas presence (0002 pcbnew / 0003 eeschema): cursor + selection emit
      // and the remote VIEW_OVERLAY render. The bridge gate skips tools without
      // the exports and wasm builds predating them.
      if ((tool === "pcbnew" || tool === "eeschema") && hasPresenceBridge(win.Module)) {
        // Follow-user (0008): available when the wasm exports FitViewport.
        const fitFn = (win.Module as PresenceKicadModule).kicadCollabFitViewport;
        if (fitFn) {
          const follow = createFollow({
            presence,
            fit: (cx, cy, halfW, halfH) => fitFn.call(win.Module, cx, cy, halfW, halfH),
            ownSheetPath: () => sheetPath,
          });
          follow.subscribe(setFollowingTarget);
          followRef.current = follow;
        }
        presenceBridgeRef.current = bindKicadPresence({
          mod: win.Module,
          win: win as unknown as PresenceKicadWindow,
          presence,
          // Cross-app selection (0006): the project presence room, if joined.
          crossApp: crossAppRef.current ?? undefined,
          // Live world↔screen transform for the DOM comment layer (0005) +
          // the follow controller's echo/break detection (0008).
          onViewport: (vp) => {
            setViewportState(vp);
            publishViewport(vp);
            followRef.current?.noteLocalViewport(vp);
          },
        });
      }
    };

    // (Re)bind the comments controller to the collab doc (collab-presence 0005):
    // GAL pin dots + the DOM layer's thread data. Follows the same lifecycle as
    // presence — eeschema rebinds per active sheet.
    const startComments = (doc: import("yjs").Doc | undefined, docPath: string) => {
      lastCommentsDocRef.current = { doc, docPath };
      const stop = () => {
        commentsRef.current?.destroy();
        commentsRef.current = null;
        setCommentsCtl(null);
      };
      // Comment capability (comments-ux 0003 §4.5): editors write into the
      // ydoc; commenters (read-only frame) through the REST comment-op route;
      // plain readers only behind the "Show comments" opt-in. A writer who
      // locked their own frame (mobile 0002 "comment only") keeps the ydoc
      // path: their socket is a write socket, only the frame is locked.
      const access: CommentAccess = commentAccess ?? (readOnly ? "none" : "write");
      const cmode: CommentsMode = !readOnly
        ? "write"
        : access === "comment"
          ? "comment"
          : access === "write"
            ? "write"
            : "read";
      if (cmode === "read" && !readerCommentsRef.current) return stop();
      if (!doc || (tool !== "pcbnew" && tool !== "eeschema") || !hasCommentsBridge(win.Module)) {
        return stop();
      }
      // Project comments document (git-integration 0001): threads come from
      // the project room, anchors resolve against the bound file doc. Without
      // the project room (provider "none", connect failure) the controller
      // falls back to the legacy single-doc shape so comments keep working.
      const commentsDoc = commentsDocRef.current?.doc;
      if (commentsDoc && cmode === "write") {
        // Lazy lift (design-comments §8, C-D9): a file doc still carrying its
        // pre-0001 threads moves them into the project document once. The
        // closed backend lifts at boot too — the helper is idempotent by id
        // and both converge. Read/comment sessions never write the file doc.
        try {
          if (!commentsLiftedMarker(doc) && listThreads(doc).length > 0) {
            const r = liftLegacyComments(doc, commentsDoc, docPath);
            append(`[comments] lifted ${r.moved} legacy thread(s) of ${docPath} into the project document`);
          }
        } catch (err) {
          append(`[comments] legacy lift failed: ${String(err)}`);
        }
      }
      const existing = commentsRef.current;
      if (existing && commentsDoc && existing.mode() === cmode && existing.document()) {
        // Sheet switch (eeschema): rebind items + filter, keep the controller.
        existing.setDocument(doc, docPath);
        return;
      }
      stop();
      const ctl = createComments({
        doc: commentsDoc ?? doc,
        ...(commentsDoc ? { itemsDoc: doc, filePath: docPath } : {}),
        mod: win.Module,
        user: commentAuthor(),
        tool,
        // Author colors follow the live nth-in-room assignment when the
        // author is present; offline authors fall back to the name hash.
        colorFor: (id) => presenceRef.current?.colorOf(id),
        mode: cmode,
        rest: { apiBase: API_BASE_URL, scope: currentScope(), project: slug, docPath },
      });
      commentsRef.current = ctl;
      setCommentsCtl(ctl);
      // Test/debug handle (mirrors window.kicadCollab): lets the e2e reset
      // persisted threads deterministically without driving the whole UI.
      (win as { __pcbjamComments?: CommentsController }).__pcbjamComments = ctl;
      // Seed the transform (pushes only happen on input events after this).
      try {
        const vp = JSON.parse(win.Module.kicadCollabGetViewport() || "null");
        if (vp && vp.w > 0) {
          setViewportState(vp);
          publishViewport(vp);
        }
      } catch {
        /* frame not up yet — the first input push seeds it */
      }
    };

    startCommentsRef.current = startComments;

    // Cmd/Ctrl+S belongs to the editor: preventDefault suppresses ONLY the
    // browser's "save page" dialog (observed in Firefox) — the keydown still
    // propagates to the wx canvas handler, which performs the actual save.
    const swallowBrowserSave = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
      }
    };
    win.addEventListener("keydown", swallowBrowserSave, true);

    // Cmd/Ctrl+\ (Figma's hide-UI chord) is ours alone: unlike Cmd+S it must
    // NOT reach the wx layer, so also stop propagation — capture on window
    // fires before wx's bubble-phase window listeners (wasm/app.cpp).
    const chromeHotkey = (e: KeyboardEvent) => {
      if (readOnly) return; // viewers can't reveal the chrome (read-only-viewer)
      if (!isChromeToggleHotkey(e)) return;
      if (!chromeSetter(win)) return; // bundle without the export
      e.preventDefault();
      e.stopImmediatePropagation();
      toggleChromeHidden();
    };
    win.addEventListener("keydown", chromeHotkey, true);

    // The background lib pre-sync outlives the boot IIFE (it keeps warming IDB
    // long after the editor is interactive), so unmount has to be able to stop
    // it: `presync` checks this signal between libs. Declared out here — the
    // cleanup below closes over it — and never rejected, so aborting mid-sync
    // leaks nothing and throws nothing.
    const presyncAbort = new AbortController();
    // The save sink is a global slot (D-9): keep its teardown edge so a
    // remount can't leave the dead mount uploading + publishing status.
    let unregisterSaveHook: (() => void) | null = null;
    // The libs source THIS boot created (vs. one injected via props, which the
    // caller owns) — cleanup disposes it so its SyncStack sockets don't outlive
    // the editor.
    let ownedLibsSource: LibsSource | null = null;
    let removePartCopyBridge: (() => void) | null = null;

    void (async () => {
      try {
        // Real identity (collab-presence 0009 A): resolve the session user in
        // parallel with the WASM download; awaited after boot, before anything
        // binds presence/comments, so presenceUser()/userSlug() speak for the
        // authenticated user (anonymous/example backends resolve to null and
        // the pre-auth slug fallback stays). A boot payload already carries
        // the /api/me shape — seeding it makes this a resolved no-op flight.
        if (boot?.me) seedSessionIdentity(boot.me);
        // No backend (the demo): nobody to ask, the session stays anonymous.
        const identityReady = HAS_BACKEND ? loadSessionIdentity(API_BASE_URL) : Promise.resolve(null);
        // Resolve the per-tool asset base at runtime (CDN manifest → versioned
        // folder, or the flat local /wasm in dev). See wasm/wasm-assets.ts.
        const meta = await resolveWasmMeta(tool, assetBaseUrl);
        const base = meta.base;
        // One source instance, shared by the wasm provider AND the pre-sync below
        // (libsSourceConfig builds a fresh one each call — their SyncStack caches
        // must be the same object for the warm-up to benefit the editor). A boot
        // payload pre-seeds its lib listing + stack resolves (zero lib HTTP).
        const source =
          libsSource !== undefined
            ? libsSource
            : libsSourceConfig(
                projectId,
                boot
                  ? {
                      libs: boot.libs,
                      stacks: boot.stacks,
                      ...(boot.mirrors ? { mirrors: boot.mirrors } : {}),
                    }
                  : undefined,
              );
        if (libsSource === undefined) ownedLibsSource = source;
        activeLibsSourceRef.current = source;
        // The one live libs source, for callers outside the React tree (part saves).
        // The scope SLUG: the lib routes are addressed by slug, like every other lib call here.
        setActiveEditor({ source, tool, scope: currentScope(), projectId });
        // libs 0031: KiCad's read-only banner and save gate ask the page (copy to a team library).
        // Without a backend there is no team library to copy into: no bridge, and KiCad
        // shows its own read-only notice.
        if (HAS_BACKEND) removePartCopyBridge = installPartCopyBridge({ libScoped });
        if (import.meta.env.DEV) (window as unknown as { __pcbjamSavePart?: typeof savePartAndPlace }).__pcbjamSavePart = savePartAndPlace;
        // Download-consent gate (standalone-load-ux 0001): before pulling the
        // (large) cold wasm + lib bundles, say how many MB and wait for the OK.
        // Runs only on versioned CDN deploys (`meta.ver` — flat dev roots and
        // e2e assetBaseUrl overrides have no version and skip it), when this
        // exact bundle+version hasn't finished downloading before, and the user
        // hasn't opted into silent downloads. Only small JSON/HEAD requests
        // happen before consent.
        const warm = isWasmDownloaded(meta.bundle, meta.ver);
        setWarmBoot(warm);
        if (meta.ver && !warm && !autoDownloadEnabled()) {
          const info = await gatherConsentInfo(meta, source, tool);
          const ok = await new Promise<boolean>((resolve) => {
            consentResolveRef.current = resolve;
            setConsent(info);
          });
          consentResolveRef.current = null;
          setConsent(null);
          if (!ok) return; // unmounted while waiting — never start the download
        }
        // Boot fan-out (load-fanout): everything that doesn't need the wasm
        // starts NOW, in parallel with the (large) wasm download.
        //
        // - Lib presync: warms the per-lib IDB bundles. It briefly lived AFTER
        //   the project open (2a47103) because opening a board took minutes —
        //   but the real problem was ordering (libs awaited before the project
        //   files, which fetched serially), not bandwidth: the ~155 lib
        //   requests are latency-bound, and the files now stage 8-wide the
        //   moment FS is up. So the presync overlaps the whole download again.
        // - Doc-room connect: the collab websocket is up BEFORE the project
        //   files are fetched, so a file changed while we load still reaches
        //   this client (the room materializes the target; sheet/sibling rooms
        //   bind after open, as before).
        // - Project files: driveProjectIntoTool below starts fetching as soon
        //   as the glue scripts have evaluated — the non-modularized glue runs
        //   FS.staticInit() at script-eval, so MEMFS staging overlaps the wasm
        //   download/compile rather than following it.
        const libKind = LIB_KIND_FOR_TOOL[tool];
        // Best-effort and NEVER rejects: `presyncSettled` resolves when the
        // warm-up finished, failed, or was aborted (immediately when the source
        // has none). A lib that fails to presync still loads lazily later, and
        // the SyncStack dedups — a lib the wasm reaches mid-presync just awaits
        // the same in-flight fetch. The signal stops the walk on unmount; the
        // setLibSync guards keep a late progress callback from re-lighting the
        // indicator of a torn-down session.
        const startLibPresync = (): Promise<void> => {
          if (!source?.presync || !libKind) return Promise.resolve();
          return source
            .presync({
              kind: libKind,
              signal: presyncAbort.signal,
              onProgress: ({ done, total }) => {
                if (presyncAbort.signal.aborted) return;
                setLibSync(done >= total ? null : { kind: libKind, done, total });
              },
            })
            .then(() => setLibSync(null))
            .catch((e) => {
              append(`[presync] ${String(e)}`);
              setLibSync(null);
            });
        };
        const presyncSettled = startLibPresync();
        void presyncSettled.then(() => append(mark("presync:settled")));
        // The library index (libs 0028): once the bodies are local, have every
        // symbol library's rows ready (server rows, or computed off the main
        // thread) before the first Add Symbol asks, then the footprint
        // libraries' (the warm-up pulls them page by page after the symbols,
        // and an answer that isn't ready yet is "~", never a wait). Not on the
        // mobile layout.
        const libIndexPrepared: Promise<boolean> =
          tool === "eeschema" && source?.prepareLibIndexes && libIndexEnabled() && !isMobileMode()
            ? presyncSettled
                .then(() => source.prepareLibIndexes!("symbol", presyncAbort.signal))
                .then(() => {
                  append(mark("libindex:ready"));
                  void source.prepareLibIndexes!("footprint", presyncAbort.signal).then(() =>
                    append(mark("libindex:footprints-ready")),
                  );
                  return true;
                })
            : Promise.resolve(false);
        // Lib editors (fileless): their frame eagerly enumerates EVERY lib of
        // its kind at boot, one mutex-serialized bridge crossing at a time
        // (g_pcbjamProxyMutex in the plugins) — a cold lib would network-fetch
        // inside its serial crossing. Hold enumerates until the 8-wide presync
        // settles so the crossings read warm IDB. pcbnew/eeschema are NOT
        // gated: their choosers open on demand, and a mid-session park with no
        // overlay would read as a hang.
        const enumerateGate =
          FILELESS_TOOLS.has(tool) && libKind
            ? (kind: string) =>
                kind === libKind ? presyncSettled : Promise.resolve()
            : undefined;
        // ?collab=0 is a FULL kill-switch as of 2026-08-02: it now also skips
        // the doc-room join below, so the target file falls back to the plain
        // fetch path instead of ydoc materialization. Before, it only gated
        // the attach — which made the flag useless as a crash-hunt bisection
        // lever (the 8/2 "collab=0" prod test still materialized from the
        // room and even attached).
        const collabOptOut =
          new URLSearchParams(win.location.search).get("collab") === "0" ||
          new URLSearchParams(win.location.search).get("collab") === "false";
        // Connect the doc's collab room in parallel with the wasm download (it
        // needs identity, not the wasm). Errors are captured and rethrown at
        // the await below — rejecting here would surface as an unhandled
        // rejection while the download is still running.
        const docSessionReady: Promise<
          | { session?: KicadDocSession; targetBytes?: Uint8Array }
          | { error: unknown }
        > = (async () => {
          if (collabOptOut) {
            append("[collab] ?collab=0 - doc room skipped, file loads from plain fetch");
            return {};
          }
          try {
            await identityReady;
            return await maybeConnectDocSession(win, {
              docSource,
              tool,
              scopeId,
              projectId,
              targetPath,
              signal: presyncAbort.signal,
              // selfhost 0004 part 1: the room's state over HTTP first.
              ...(targetPath ? { preload: () => fetchDocPreload(slug, targetPath) } : {}),
              log: append,
            });
          } catch (error) {
            return { error };
          }
        })();
        // Project presence room, same fan-out slot as the doc room: it needs
        // identity and a socket, NOT the wasm, so the websocket handshake
        // happens while the wasm still downloads instead of queueing behind a
        // multi-second board load (which also starves the handshake — Firefox
        // drops it as "interrupted while the page was loading"). Only the
        // wasm-bound half (bindKicadPresence) waits for the open to settle.
        // Never rejects: presence is best-effort, exactly as before.
        // Read-only viewers skip the room entirely — the server rejects their
        // connection anyway (presence requires write).
        const crossAppReady: Promise<CrossAppHandle | undefined> =
          // pl_editor joins too (proposal 21 S8): its announced .kicad_wks is
          // what a board/schematic tab's drawing-sheet mirror scopes to.
          (tool === "pcbnew" || tool === "eeschema" || tool === "pl_editor") &&
          !collabOptOut &&
          (!readOnly || commentAccess === "comment")
            ? (async () => {
                try {
                  await identityReady;
                  return await startCrossAppPresence({
                    scopeId,
                    projectId,
                    provider: yjsProviderConfig(),
                    user: presenceUser(),
                    tool,
                    ...(readOnly ? { role: "commenter" as const } : {}),
                    // Announce the open document (the active sheet for
                    // eeschema, re-published on navigation below) — peers'
                    // sibling-restage scopes its sockets to announced files.
                    docPath: targetPath,
                  });
                } catch (err) {
                  append(`[collab] cross-app presence connect failed: ${String(err)}`);
                  return undefined;
                }
              })()
            : Promise.resolve(undefined);
        // Take ownership the moment it lands — a boot that dies before the
        // handoff below would otherwise leave this socket open, since unmount
        // only tears down what reached crossAppRef.
        void crossAppReady.then((h) => {
          if (!h) return;
          if (presyncAbort.signal.aborted) h.destroy(); // unmounted mid-connect
          else crossAppRef.current = h;
        });
        // Project comments document (git-integration 0001): the `~comments`
        // room, same fan-out slot and opt-out as the presence room. Readers
        // join too (they render pins behind the "Show comments" opt-in; the
        // gateway drops any doc write from a read-only subscription). Never
        // rejects: without it the controller falls back to the file doc.
        const commentsDocReady: Promise<KicadDocSession | undefined> =
          (tool === "pcbnew" || tool === "eeschema") && !collabOptOut
            ? (async () => {
                try {
                  await identityReady;
                  const session = await connectKicadDoc({
                    provider: yjsProviderConfig(),
                    room: commentsRoomId(scopeId, projectId),
                    signal: presyncAbort.signal,
                  });
                  append(`[comments] project comments document joined (${listThreads(session.doc).length} thread(s))`);
                  return session;
                } catch (err) {
                  append(`[comments] project comments document connect failed: ${String(err)}`);
                  return undefined;
                }
              })()
            : Promise.resolve(undefined);
        void commentsDocReady.then((s) => {
          if (!s) return;
          if (presyncAbort.signal.aborted) {
            s.provider.destroy();
            s.doc.destroy();
          } else commentsDocRef.current = s;
        });
        await bootKicadTool({
          tool,
          base,
          container,
          log: append,
          onStatus: setStatus,
          onAbort: oom.onAbort,
          onProgress: (loaded, total) => setProgress({ loaded, total }),
          // Truthful loading states (standalone-load-ux 0001): the manifest's
          // raw wasm size fixes the progress total under br/gzip; the marker
          // flips the label to "Loading" (HTTP cache) vs "Downloading"; the
          // completion marker is recorded once download + compile succeeded.
          expectedWasmBytes: meta.sizes?.wasm ?? null,
          warmStart: warm,
          onWasmInstantiated: () => markWasmDownloaded(meta.bundle, meta.ver),
          libsSource: source,
          enumerateGate,
          // 3D models: lazy per-board source (null unless a model backing is
          // configured) — feeds the board prescan + the viewer's ensure
          // fallback. Registry mode reuses the boot payload's lib listing +
          // stack resolves (zero extra model requests on a preloaded boot).
          modelsSource: modelsSourceConfig(
            boot ? { libs: boot.libs, stacks: boot.stacks } : undefined,
          ),
          // View-only sessions: the team libraries' referenced models (libs 0027).
          modelLibs: boot?.modelLibs ?? null,
          // footprint_editor/symbol_editor load the pcbnew/eeschema bundle; the
          // frame token tells its single_top launcher which editor frame to open.
          frame: TOOL_FRAME[tool],
          mobile: mobileUi,
          // Viewers can't write: skip the boot-time default-lib create (a
          // session-gated POST that 401s anonymously and used to blank the
          // lib tables — anonymous public-schematic open on staging).
          readOnly,
          // Team library fonts (fonts 0002): their list, read alongside boot. Viewers get
          // public libraries' fonts only and read them through the item route.
          libFontsUrl: slug && HAS_BACKEND
            ? `${API_BASE_URL}/api/scopes/${encodeURIComponent(currentScope())}/projects/${encodeURIComponent(slug)}/fonts`
            : null,
          libFontsItemBase:
            slug && readOnly && HAS_BACKEND ? `${API_BASE_URL}/api/scopes/${encodeURIComponent(currentScope())}/libs` : null,
        });
        // Identity must be settled before the doc session / presence binds
        // below — effectively instant, it raced the multi-second wasm boot.
        await identityReady;
        // Cross-tab cross-probing (cross-probe 0001): join the user's
        // project channel now (as "loading", so a sender never opens a second
        // tab for us); probes are accepted once the open below settles.
        const crossProbe = isProbeTool(tool)
          ? installCrossProbe(win, {
              tool,
              channelName: crossProbeChannelName({
                user: sessionIdentity()?.slug ?? null,
                scope: currentScope(),
                slug,
                copy: copySegment(),
              }),
              urlFor: (other) => projectToolUrl(win, slug, files, other, targetPath),
              exec: (cmd, force) =>
                Boolean(
                  (
                    win.Module as
                      | { kicadCrossProbeExec?: (c: string, force: boolean) => boolean }
                      | undefined
                  )?.kicadCrossProbeExec?.(cmd, force),
                ),
              log: append,
            })?.crossProbe
          : undefined;
        // Register the save sink before the file opens: from here on, every
        // editor File→Save (MEMFS write) is routed onward through saveBytes.
        // Read-only sessions register neither upload nor the save-driven room
        // writers (onSaved onboarding, onSavedText layout sync) — saves, were
        // any reachable past the wasm lock, stay MEMFS-only.
        // Room-backed files (ydoc/live in the boot listing) never upload on
        // save in ydoc mode: the room owns their state (save-flow uploadPolicy).
        // A file created this session, or one whose room is first seeded now,
        // has no ydoc row yet and still uploads — that is the registration +
        // first fallback copy the backend file list needs.
        const roomBacked = new Set(
          docSource === "ydoc"
            ? files.filter((f) => f.hasYdoc || f.isLive).map((f) => f.path)
            : [],
        );
        const saveHookHandle = registerSaveHook(win, {
          slug,
          saveBytes: readOnly ? undefined : saveBytes,
          // Sidecars go through their room only while it is connected (WP5);
          // before that — or if it failed — they keep the plain upload.
          uploadPolicy: (relPath) =>
            sidecarKind(relPath)
              ? sidecarRoomsRef.current?.isRoomPath(relPath)
                ? "room"
                : "upload"
              : roomBacked.has(relPath)
                ? "room"
                : "upload",
          log: append,
          onStatus: setStatus,
          ...(readOnly
            ? {}
            : {
                // Durable per-path block (409 conflict / unknown commit
                // state): surface it as the persistent save-blocked banner.
                onBlocked: (block: SaveBlock) => setSaveBlocked(block),
                // A sheet created mid-session ("Add Sheet") saves to a new .kicad_sch path the
                // page-load file list can't contain — warm its collab room so it stays in sync.
                onSaved: (relPath: string) => {
                  if (relPath.endsWith(".kicad_sch"))
                    void sheetManagerRef.current?.onboard(relPath);
                  // A board save — or a live project-settings save after Board
                  // Setup (WP5) — is when the rules file may have changed too:
                  // carry the sidecars KiCad doesn't route itself (S6).
                  if (relPath === targetPath || relPath.endsWith(".kicad_pro"))
                    sidecarSweepRef.current?.sweep("board/project save");
                },
                // Non-item document state (title block, paper, setup…) only reaches the
                // room at seed time; reconcile it from every save (miss 08B).
                onSavedText: (relPath: string, text: string) => {
                  // Project sidecars patch their own room (WP5).
                  if (sidecarRoomsRef.current?.onSaved(relPath, text)) return;
                  if (sheetManagerRef.current) {
                    sheetManagerRef.current.syncLayoutFromSave(relPath, text);
                    return;
                  }
                  if (collabHandleRef.current && relPath === targetPath) {
                    try {
                      // The handle owns the layout baseline — shared with the
                      // live header sync (proposal 21 WP4), merged per field (WP1).
                      collabHandleRef.current.layout.syncFromSave(fileToDoc(text), relPath);
                    } catch (err) {
                      append(`[save] layout sync failed: ${String(err)}`);
                    }
                  }
                },
              }),
        });
        unregisterSaveHook = () => saveHookHandle.stop();
        // The room connect started in the fan-out above — settle it before
        // staging so the target file materializes from the doc when it has one.
        const docResult = await docSessionReady;
        if ("error" in docResult) throw docResult.error;
        const { session, targetBytes } = docResult;
        // The session is connected but ownerless until a collab handle or the
        // sheet manager adopts it below — register it so every failure exit
        // (boot throw, open-never-settled, degrade, unmount) destroys it
        // instead of leaking the socket + doc (findings C-1).
        pendingDocSessionRef.current = session ?? null;
        const projectUrl = `${API_BASE_URL}/api/scopes/${encodeURIComponent(currentScope())}/projects/${encodeURIComponent(slug)}`;
        const openResult = await driveProjectIntoTool(win, {
          tool,
          slug,
          files,
          targetPath,
          // Viewers fetch 3D bodies only if they open the viewer (session menu).
          deferModelPrescan: readOnly,
          viewerLocalSettings: readOnly,
          // ydoc source with a populated room: the target file's bytes come
          // from the doc; everything else (sibling files) still fetches.
          fetchBytes:
            targetBytes && targetPath
              ? (relPath) =>
                  relPath === targetPath ? Promise.resolve(targetBytes) : fetchBytes(relPath)
              : fetchBytes,
          // Plain files stage via the project sync namespace — one bundle GET
          // cold, a manifest diff warm (0001 §4 full). Backend projects only:
          // the gallery/local sources have no sync routes and no CAS rows.
          projectSync:
            sourceDescriptor?.kind === "remote-rw" && scopeId !== "local"
              ? {
                  apiBase: API_BASE_URL,
                  scope: currentScope(),
                  scopeId,
                  projectId,
                  // Per-copy IDB namespace (git-integration 0004).
                  copyId: copySegment(),
                  // Boot's fresh digest: a warm match stages with ZERO HTTP.
                  digest: boot?.projectSync.digest,
                }
              : null,
          onStagedRevision,
          // Project-sync 0003: a big project stages its folder and what the
          // design references; the rest loads when KiCad looks into it.
          scoped: wantsScopedStaging(win.location.search, files.length, import.meta.env.VITE_STAGE_ALL === "1")
            ? {
                fetchFolder: makeSyncFolderFetch({
                  folderUrl: `${projectUrl}/sync/folder`,
                  fileUrl: (relPath) =>
                    withCopyParam(`${projectUrl}/files/${relPath.split("/").map(encodeURIComponent).join("/")}`),
                  withParams: withCopyParam,
                  onRevision: onStagedRevision,
                  log: append,
                }),
                onLazyDirs: (lazy) => {
                  lazyDirsRef.current = lazy;
                },
              }
            : undefined,
          log: append,
          onStatus: setStatus,
          onFileProgress: (done, total) =>
            setFileSync(done >= total ? null : { done, total }),
        });
        if (openResult !== "failed") crossProbe?.markReady();
        // Staged: remember the sidecars' bytes so a later sweep uploads only
        // what the editor changed (proposal 21 S6).
        if (!readOnly && saveBytes && tool === "pcbnew" && targetPath) {
          sidecarSweepRef.current = createSidecarSweep({
            win: win as unknown as Parameters<typeof createSidecarSweep>[0]["win"],
            slug,
            paths: boardSidecarPaths(targetPath),
            log: append,
          });
        }
        // Plot / Generate Drill Files write straight to MEMFS: carry the
        // Gerbers and drill files to the project (0007 P1).
        if (!readOnly && saveOutput && tool === "pcbnew") {
          plotOutputsRef.current = capturePlotOutputs({
            win: win as unknown as PlotOutputWindow,
            slug,
            save: (relPath, bytes) => saveOutput(relPath, bytes),
            log: append,
            onStatus: setStatus,
          });
        }
        // Project settings + custom rules as live rooms (proposal 21 WP5): a
        // peer's Board/Schematic Setup change reloads here without a save.
        if (!readOnly && !collabOptOut && yjsProviderConfig().kind !== "none") {
          const paths = sidecarPathsFor(tool, targetPath);
          if (paths.length) {
            type ReloadModule = {
              kicadReloadDesignRules?: () => boolean;
              kicadPcbReloadProjectSettings?: () => boolean;
              kicadSchReloadProjectSettings?: () => boolean;
            };
            void startSidecarRooms({
              win: win as unknown as Parameters<typeof startSidecarRooms>[0]["win"],
              slug,
              scopeId,
              projectId,
              paths,
              provider: yjsProviderConfig(),
              log: append,
              onRestaged: (p, text) => {
                sidecarSweepRef.current?.noteRestaged(p, new TextEncoder().encode(text));
                const m = win.Module as ReloadModule | undefined;
                if (p.endsWith(".kicad_dru")) m?.kicadReloadDesignRules?.();
                else if (tool === "pcbnew") m?.kicadPcbReloadProjectSettings?.();
                else m?.kicadSchReloadProjectSettings?.();
                append(`[sidecar-room] ${p}: peer change applied`);
              },
            }).then((handle) => {
              if (disposedRef.current) handle.destroy();
              else sidecarRoomsRef.current = handle;
            });
          }
        }
        // Read-only viewer (read-only-viewer): lock the wasm frame BEFORE the
        // boot overlay drops — the file is open, so the frame exists; poll the
        // export like the chrome toggle does. Fails CLOSED (boot error overlay):
        // a viewer must never get a writable-feeling frame. gerbview/calculator
        // bundles have no lock export and nothing project-mutating to lock —
        // they proceed (saves are already MEMFS-only above).
        if (readOnly) {
          // A route with no file (a library editor, a bare /-/pcbnew) opened
          // nothing, so nothing above waited for the runtime: the export lands
          // after the FS, and the lock refuses until the frame exists.
          if (openResult === "none" && tool !== "gerbview" && tool !== "calculator") {
            await waitForEditorFrame(win, 60_000);
          }
          const setRo = (
            win.Module as
              | { kicadSetReadOnly?: (v: boolean) => boolean | Promise<boolean> }
              | undefined
          )?.kicadSetReadOnly;
          if (typeof setRo === "function") {
            // The scheduler's mutator lane returns the boolean synchronously
            // when the wasm side is idle, and a Promise for the SAME call when
            // it queued behind a live open — await covers both. (The old
            // poll-until-literal-true loop could spin forever under JSPI: a
            // queued call re-enqueues on every retry and never compares true.)
            const applied = await Promise.race([
              Promise.resolve(setRo(true)),
              new Promise<never>((_, reject) =>
                setTimeout(
                  () => reject(new Error("read-only lock did not apply")),
                  30_000,
                ),
              ),
            ]);
            if (applied !== true) {
              throw new Error("read-only lock did not apply");
            }
            append("[readonly] wasm frame locked (kicadSetReadOnly)");
            // The fork dialog drops KiCad's unload question only on a locked engine.
            if (!disposedRef.current) noteEngineLocked(true);
          } else if (tool !== "gerbview" && tool !== "calculator") {
            throw new Error(
              "read-only mode is not supported by this build (kicadSetReadOnly missing)",
            );
          }
        }
        // Everything below drives BARE embind entries that walk the loaded
        // model (collab snapshot/adopt, presence bind, drift). Deferred until
        // the open chain settled (openResult) — calling them while the
        // kicadOpenFile activation is still parked mid-load walks a
        // half-built model and traps ("indirect call signature mismatch").
        const attachCollabAndPresence = async () => {
        // Drift detection: while a sheet is collaboratively edited, periodically (every N
        // edits + at session end) compare the WASM serialization to the Y.Doc and report
        // divergence. Gated on a real collab session; re-targeted per active sheet below.
        const { startDriftDetection } = await import("@/wasm/collab/drift-detect");

        // Cross-app selection (0006): join the project-wide presence room BEFORE
        // the per-file collab starts, so the first startPresence bind already
        // routes xsel. Honors the same ?collab=0 opt-out as the room collab.
        // Cross-app presence: the ROOM was joined back in the boot fan-out
        // (pure network + Y.Doc, no wasm) — only the handoff to the wasm-bound
        // presence below has to wait for the open. Settle it here.
        const crossAppHandle = (await crossAppReady) ?? null;
        // The project comments document settles here too — the first
        // startComments below must see it (0001), else it would bind the
        // legacy single-doc shape for the whole session.
        const commentsDocSession = (await commentsDocReady) ?? null;
        if (disposedRef.current) {
          // Unmounted while awaiting — cleanup already ran; adopting now would
          // leak a live socket behind a dead component (findings C-1).
          crossAppHandle?.destroy();
          if (commentsDocSession) {
            commentsDocSession.provider.destroy();
            commentsDocSession.doc.destroy();
          }
          return;
        }
        crossAppRef.current = crossAppHandle;
        commentsDocRef.current = commentsDocSession;
        // Test/debug handle (mirrors __pcbjamComments): lets the e2e assert
        // the project-room peer view without driving pixels.
        (win as { __pcbjamCrossApp?: CrossAppHandle | null }).__pcbjamCrossApp =
          crossAppRef.current;

        if (tool === "eeschema") {
          // Multi-room (subschema) collab: every .kicad_sch is its own warm room; the
          // active sheet is bound, navigation re-routes it (C++ onSheetChanged hook).
          sheetManagerRef.current =
            (await startSheetCollab(win, {
              slug,
              scopeId,
              projectId,
              targetPath,
              files,
              session,
              saveBytes: readOnly ? undefined : saveBytes,
              editorMatchesDoc: !!targetBytes,
              readOnly,
              // Re-point drift detection + presence at whichever sheet is bound.
              onActiveChange: (activeRoom) => {
                driftRef.current?.stop();
                driftRef.current = null;
                // Re-announce the actively-edited sheet in the project room —
                // peers' sibling-restage tracks it (a pcbnew tab only mirrors
                // sheets someone actually has open).
                crossAppRef.current?.setDocPath(activeRoom?.sheetPath);
                startPresence(activeRoom?.provider, activeRoom?.sheetPath, activeRoom?.doc);
                startComments(activeRoom?.doc, activeRoom?.sheetPath ?? targetPath ?? "");
                setPanelDoc(activeRoom?.doc ?? null);
                if (activeRoom && !readOnly) {
                  driftRef.current = startDriftDetection({
                    doc: activeRoom.doc,
                    mod: win.Module,
                    win,
                    tool,
                    slug,
                    targetPath: activeRoom.sheetPath,
                    log: append,
                  });
                }
              },
              log: append,
              onStatus: setStatus,
            })) ?? null;
          if (sheetManagerRef.current) {
            // The manager's room pool now owns the entry session (destroy()
            // tears it down with every other warm room).
            pendingDocSessionRef.current = null;
          }
          if (disposedRef.current) {
            // Late handoff after unmount (findings C-1): cleanup already ran.
            sheetManagerRef.current?.destroy();
            sheetManagerRef.current = null;
            return;
          }
          // The project drawing sheet is read once at open: mirror a pl_editor
          // peer's live edits of it and reload (proposal 21 S8). Presence-scoped
          // like the pcbnew sibling mirror — zero sockets unless someone has it
          // open in pl_editor.
          if (sheetManagerRef.current && !readOnly) {
            void startSiblingRestage({
              win,
              slug,
              scopeId,
              projectId,
              files,
              targetPath,
              presence: crossAppRef.current ?? undefined,
              provider: yjsProviderConfig(),
              log: append,
              extensions: [".kicad_wks"],
              onRestaged: () =>
                (win.Module as { kicadSchReloadDrawingSheet?: () => boolean } | undefined)
                  ?.kicadSchReloadDrawingSheet?.(),
            }).then((handle) => {
              if (disposedRef.current) {
                handle?.destroy();
                return;
              }
              siblingRestageRef.current = handle;
            });
          }
        } else {
          const collabHandle = await maybeStartCollab(win, {
            tool,
            slug,
            scopeId,
            projectId,
            targetPath,
            collabSession: session,
            editorMatchesDoc: !!targetBytes,
            readOnly,
            log: append,
            onStatus: setStatus,
          });
          if (collabHandle) {
            // The handle owns the session now (destroy() covers binding +
            // provider + doc).
            pendingDocSessionRef.current = null;
          }
          if (disposedRef.current) {
            // Late handoff after unmount (findings C-1): cleanup already ran.
            collabHandle?.destroy();
            return;
          }
          collabHandleRef.current = collabHandle ?? null;
          startPresence(collabHandle?.provider, undefined, collabHandle?.doc);
          startComments(collabHandle?.doc, targetPath ?? "");
          setPanelDoc(collabHandle?.doc ?? null);
          // Live sibling mirror (project-sync 0001 bug 3): keep the schematic
          // files a PCB session syncs from fresh in MEMFS, instead of the
          // one-shot boot snapshot. Same opt-out as the room collab; read-only
          // viewers skip it (they can't run the sync anyway).
          //
          // STAGGERED out of the settle window (2026-08-02, the ladder
          // result): warm sibling-heavy projects crash at exactly this moment
          // (V1/V4 fail 2/2 warm, V2/V3 without siblings never do), and the
          // scheduler flight recorder places the fatal interleave inside the
          // settle-time wake windows. The restage's room connects + restage
          // fetches were the only sibling-specific traffic contending with
          // those windows. Nothing here is needed for first paint — the boot
          // snapshot staged every sibling seconds ago — so it starts when the
          // main thread is idle (or after 5s, whichever first), well clear of
          // the settle storm. Unmount-safety: the ref may be populated after
          // unmount, so the cleanup check runs inside the callback too.
          if (tool === "pcbnew" && collabHandle && !readOnly) {
            const startRestageIdle = () => {
              if (disposedRef.current) return;
              void startSiblingRestage({
                win,
                slug,
                scopeId,
                projectId,
                files,
                targetPath,
                // Presence-scoped: connect a sheet's room only while a peer
                // announces it open (zero sibling sockets when alone). Absent
                // (provider "none" / connect failed) ⇒ eager fallback.
                presence: crossAppRef.current ?? undefined,
                provider: yjsProviderConfig(),
                log: append,
                extensions: [".kicad_sch", ".kicad_wks"],
                onRestaged: (p) => {
                  if (!p.endsWith(".kicad_wks")) return;
                  (win.Module as { kicadPcbReloadDrawingSheet?: () => boolean } | undefined)
                    ?.kicadPcbReloadDrawingSheet?.();
                },
              }).then((handle) => {
                if (disposedRef.current) {
                  handle?.destroy();
                  return;
                }
                siblingRestageRef.current = handle;
              });
            };
            type IdleWindow = Window & {
              requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
            };
            const w = window as IdleWindow;
            if (typeof w.requestIdleCallback === "function") {
              w.requestIdleCallback(startRestageIdle, { timeout: 5000 });
            } else {
              window.setTimeout(startRestageIdle, 3000);
            }
          }
          if (collabHandle && targetPath && COLLAB_TOOLS.has(tool) && !readOnly) {
            driftRef.current = startDriftDetection({
              doc: collabHandle.doc,
              mod: win.Module,
              win,
              tool,
              slug,
              targetPath,
              log: append,
            });
          }
        }
        // Files-route change hints (project-sync 0002 §3): peers' PUT-channel
        // writes (.kicad_pro after assign-footprints, uploads, job resaves)
        // restage into MEMFS; a hint for the open non-room target becomes a
        // reload/conflict notice. Rides the same gateway socket as presence.
        if ((tool === "pcbnew" || tool === "eeschema") && !readOnly && !collabOptOut) {
          const reloadsNatively = (p: string): boolean =>
            tool === "pcbnew" && !!targetPath && boardSidecarPaths(targetPath).includes(p);
          void startFilesWatch({
            scopeId,
            projectId,
            provider: yjsProviderConfig(),
            targetPath,
            selfUser: presenceUser().id,
            knownPaths: files.map((f) => f.path),
            isRoomBacked: (p) => roomBacked.has(p) || !!sidecarRoomsRef.current?.isRoomPath(p),
            observedRevision: (p) => observedRevision?.(p),
            rememberObserved: (p, r) => rememberObservedRevision?.(p, r),
            // A sidecar the editor reloads natively (the rules file) is
            // adopted as the model's base; anything else only lands in MEMFS
            // and must not move the CAS base (proposal 21 S5a).
            fetchBytes: (p) =>
              reloadsNatively(p) ? fetchBytes(p) : (fetchSiblingBytes ?? fetchBytes)(p),
            restage: (p, bytes) => {
              restageFile(win, slug, p, bytes, append);
              if (reloadsNatively(p)) {
                sidecarSweepRef.current?.noteRestaged(p, bytes);
                const reload = (win.Module as { kicadReloadDesignRules?: () => boolean } | undefined)
                  ?.kicadReloadDesignRules;
                append(`[sidecar] ${p} restaged → ${reload?.() ? "rules reloaded" : "no native reload"}`);
              }
            },
            // A peer's file op (project-page 0003). Not on screen: drop it
            // from MEMFS + the sheet pool so nothing reads a file that is gone.
            isLoaded: (p) => lazyDirsRef.current?.noteChanged(p) ?? true,
            onPathRemoved: (c) => {
              lazyDirsRef.current?.noteRemoved(c.path);
              roomBacked.delete(c.path);
              sheetManagerRef.current?.invalidate(c.path);
              unstageFile(win, slug, c.path, append);
            },
            isOpenPath: (p) => sheetManagerRef.current?.active()?.sheetPath === p,
            // Connected copies (git-integration 0006): keep the uncommitted-
            // files list fresh for new threads' `dirtyAtWrite`.
            onHint: () => void refreshChangedPaths(),
            // On screen: keep MEMFS (the frame is on it) and say what happened.
            onTargetRemoved: (c) =>
              setFileGone({
                path: c.path,
                by: c.by ?? null,
                ...(c.movedTo
                  ? {
                      movedTo: {
                        path: c.movedTo,
                        href: projectPath(currentScope(), slug, c.movedTo) + window.location.search,
                      },
                    }
                  : {}),
              }),
            onNewPath: (p) => {
              if (p.endsWith(".kicad_sch")) void sheetManagerRef.current?.onboard(p);
            },
            // A cold room replaced at rest (re-upload / resave install, 0004
            // §2.5): a parked sheet doc must not carry the old epoch.
            onRoomBackedChanged: (p) => sheetManagerRef.current?.invalidate(p),
            onTargetChanged: (c) => {
              const who = c.by ?? "a collaborator";
              setStatus(
                `${c.path} was updated by ${who} (rev ${c.revision}) - reload to see it; your next save will report a conflict`,
              );
            },
            onListingStale: () => append("[files] hint gap - project listing is stale until reload"),
            log: append,
          }).then((handle) => {
            if (!handle) return;
            if (disposedRef.current) handle.destroy();
            else filesWatchRef.current = handle;
          });
        }
        // Viewer selection feed (viewer-panels): read-only sessions never
        // bind presence (no room, no awareness), so the SelectionInspector's
        // store is fed by a minimal onSelection handler + the C++ canvas
        // input hooks. Edit sessions get the same store fed from
        // bindKicadPresence's handler instead.
        // Commenters (comments-ux 0003 F) DO bind presence, whose handler
        // feeds the same store — binding the feed too would replace the
        // presence hook and the reviewer's selection would never publish.
        if (readOnly && commentAccess !== "comment" && (tool === "pcbnew" || tool === "eeschema")) {
          localSelectionRef.current = bindLocalSelectionFeed({
            mod: win.Module,
            win: win as unknown as PresenceKicadWindow,
          });
        }
        };
        // Degrading without an adoption must not strand the pre-connected doc
        // session (findings C-1: the open-never-settled path was the most
        // reproducible leak — a live socket + doc with no owner, forever).
        const releasePendingDocSession = (why: string) => {
          const pending = pendingDocSessionRef.current;
          if (!pending) return;
          pendingDocSessionRef.current = null;
          try {
            pending.provider.destroy();
            pending.doc.destroy();
          } catch {
            /* best-effort */
          }
          append(`[collab] released unadopted doc session (${why})`);
        };
        if (openResult === "failed") {
          // The load never settled (or a legacy-wasm open timed out): entering
          // the wasm now would race the parked open chain. Boot on without
          // collab/presence — the board stays viewable, saves still route.
          append("[collab] file open never settled - collab/presence disabled for this session");
          releasePendingDocSession("open never settled");
        } else {
          try {
            await attachCollabAndPresence();
          } catch (err) {
            // Version-skew refusal must still surface as the boot error.
            if ((err as { name?: string } | undefined)?.name === "SexprVersionError") throw err;
            // Degrade, don't die: a residual wasm trap here (reentrancy during
            // some other parked chain) used to fail the whole boot.
            append(`[collab] attach failed - continuing without collab: ${String(err)}`);
            releasePendingDocSession("attach failed");
          }
          // A no-op attach (bridge missing / non-collab tool) adopts nothing.
          releasePendingDocSession("not adopted");
        }
        // Deferred-realtime upgrade: the scope libs source opens its stacks
        // channel-less (no socket per org lib), so promote the libs the OPEN
        // DOCUMENT references — a peer editing a PLACED symbol must still
        // reach this session live (lib-update toast); everything else syncs
        // on the next load. Fire-and-forget: boot never waits on sockets.
        // Read-only sessions carry no editable libs (the boot payload is
        // model3d-only for them) and may not open the team's scope room —
        // skip the socket rather than collect a 401.
        if (targetPath && source?.enableRealtime && !readOnly) {
          const staged = readStagedFile(win, slug, targetPath);
          const nicks = staged
            ? usedLibNicknames(new TextDecoder().decode(staged))
            : [];
          append(
            `[libs] doc references ${nicks.length} lib nickname(s)` +
              (staged ? "" : " (target not staged?)"),
          );
          if (nicks.length) {
            void source
              .enableRealtime(nicks)
              .catch((e) => append(`[libs] realtime upgrade: ${String(e)}`));
          }
        }
        // Lib editors: the enumerate gate holds their whole-set hydrate until
        // the presync settles — wait for it here too, so the boot overlay (with
        // its ticking lib line) stays up instead of revealing an empty tree.
        if (enumerateGate) await presyncSettled;
        // Tool booted + project opened. Wait for the wx UI to actually build
        // before dropping the overlay, so we don't reveal a still-blank editor.
        // First paint reached. Past this point the GAL is initialized, so the
        // refresh-timer self-rearm loop — the precondition for the production
        // load trap — is over. A crash report that contains this mark rules
        // that mechanism out; one that stops before it does not.
        await waitForWxUi(win);
        append(mark("ui:ready"));
        // Fork on edit: settle what this view-only session shows of KiCad's
        // interface while the boot cover is still up. The toolbars only with
        // the collab binding attached (its local-change reports are the safety
        // net) and in a window that does not start with its interface hidden.
        // Not confirmed either way: the boot fails, like a lock that did not apply.
        if (readOnly && forkOffer && (tool === "pcbnew" || tool === "eeschema")) {
          // "Attached" is the binding itself. A schematic has a manager of its sheets' rooms
          // from the start, and that alone listens to nothing: the sheet on screen has to be bound.
          const bound = sheetManagerRef.current ? !!sheetManagerRef.current.active() : !!collabHandleRef.current;
          const chrome = await settleViewerChrome(win.Module as ViewerChromeModule | undefined, {
            toolbars: bound && !getChromeHidden(),
            log: append,
          });
          if (disposedRef.current) return;
          const toolbars = chrome === "toolbars" && !viewerLayoutLostRef.current;
          // A layout the engine gave up meanwhile is hidden already; the effect below confirms it.
          appliedRef.current = toolbars ? "viewer" : chrome === "toolbars" ? null : "hidden";
          setViewerToolbars(toolbars);
        }
        // Docked panels (overlay-system 0009): can this editor make room for them inside its
        // own layout, below its top toolbars? Asked once, here: the panels mount after
        // `ready`, so nothing is docked yet. No: the editor's box is narrowed, as before.
        await settleDockRoom(win.Module as DockRoomModule | undefined, dockOwner, { log: append });
        if (disposedRef.current) {
          stopDockRoom(dockOwner);
          return;
        }
        // libs 0028 8.3: once the JS side has every symbol library's rows, let
        // the wasm side pull them in, in short background steps.
        void libIndexPrepared.then((prepared) => {
          if (prepared && !presyncAbort.signal.aborted) void startLibIndexWarmup(win.Module, append);
        });
        setStatus("");
        setReady(true);
        // `?part=LIBRARY:NAME` on a part editor: that part is loaded (a link to a part opens it).
        const linked = partFromSearch(tool, win.location.search);
        if (linked) void openPart(linked, { module: () => win.Module as never, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log: append, stopped: () => disposedRef.current });
      } catch (err) {
        append(`[fatal] ${String(err)}`);
        append(dumpTrace());
        setStatus(`Error: ${String(err)}`);
        setFatal(String(err));
        // A boot that died between the doc-room connect and its adoption
        // (open failure, read-only lock, version skew) must not strand the
        // live session behind the error overlay (findings C-1).
        const pending = pendingDocSessionRef.current;
        pendingDocSessionRef.current = null;
        if (pending) {
          try {
            pending.provider.destroy();
            pending.doc.destroy();
          } catch {
            /* best-effort */
          }
        }
      }
    })();

    return () => {
      // Deferred starters (the sibling-restage idle stagger) check this
      // before creating anything after unmount.
      disposedRef.current = true;
      // The next editor is asked again whether it makes room for docked panels itself.
      stopDockRoom(dockOwner);
      // A consent dialog pending at unmount resolves false — the boot IIFE
      // bails without ever starting the download.
      consentResolveRef.current?.(false);
      consentResolveRef.current = null;
      // Stop the background lib warm-up: presync checks the signal between libs,
      // so in-flight bundle fetches finish (their IDB writes are still useful for
      // the next mount) and no further ones start.
      presyncAbort.abort();
      win.removeEventListener("keydown", swallowBrowserSave, true);
      win.removeEventListener("keydown", chromeHotkey, true);
      // The global save sink must not outlive this mount (D-9).
      unregisterSaveHook?.();
      unregisterSaveHook = null;
      // Every collab surface + any not-yet-adopted doc session (C-1/C-7).
      teardownCollab();
      // Close the lib SyncStacks this boot opened (mirror mux + any dedicated
      // sockets); IDB caches stay. Injected sources belong to the caller.
      ownedLibsSource?.dispose?.();
      ownedLibsSource = null;
      removePartCopyBridge?.();
      removePartCopyBridge = null;
      setActiveEditor(null);
      noteEngineLocked(false);
      oom.stop();
    };
    // Boot is one-shot per mount; deps intentionally exclude files/targetPath so
    // they don't retrigger a (rejected) second boot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool, slug, assetBaseUrl, append]);

  // kicadSetChrome, once the editor is up (null on bundles without it).
  const setChromeFn = React.useMemo(
    () => (ready ? chromeSetter(window) : null),
    [ready],
  );

  // kicadShow3DViewer — the session-menu 3D entry (read-only-viewer / hide-UI
  // have no wx View menu). Runs the deferred model prescan first so a viewer's
  // first open resolves its refs from MEMFS instead of one C++ ensure each.
  const localFonts = useLocalFonts(ready);
  const libFonts = useLibFonts(ready);
  const [fontsOpen, setFontsOpen] = React.useState(false);
  const show3DFn = React.useMemo(() => {
    if (!ready || tool !== "pcbnew") return null;
    const open = show3DOpener(window);
    if (!open) return null;
    return () => {
      void runDeferredModelPrescan()
        .catch((e) => append(`[3d] deferred prescan failed: ${String(e)}`))
        .then(() => {
          if (!open()) append("[3d] kicadShow3DViewer: no board frame");
        });
    };
  }, [ready, tool, append]);

  // Layer bridge (viewer-panels), pcbnew sessions only — the merged bundle
  // exports the names for every frame, but they no-op on a non-PCB frame.
  const layersMod = React.useMemo<LayersModule | null>(() => {
    if (!ready || tool !== "pcbnew") return null;
    const mod = (window as { Module?: unknown }).Module;
    return hasLayersBridge(mod) ? mod : null;
  }, [ready, tool]);

  // Items-apply bridge for the POC import panel (import-item): pcbnew + eeschema.
  const importMod = React.useMemo<ImportModule | null>(() => {
    if (!ready || (tool !== "pcbnew" && tool !== "eeschema")) return null;
    const mod = (window as { Module?: unknown }).Module;
    return hasImportBridge(mod) ? mod : null;
  }, [ready, tool]);

  // Simulation parts (live simulation), eeschema sessions only: the build knows
  // where the part library is published, and the editor build has the read.
  // There is no feature toggle: a build with the library's address has it.
  const simParts = React.useMemo(() => simPartsConfig(), []);
  const simPartsMod = React.useMemo<SimSymbolsModule | null>(() => {
    if (!ready || tool !== "eeschema" || !simParts) return null;
    const mod = (window as { Module?: unknown }).Module;
    return hasSimSymbols(mod) ? mod : null;
  }, [ready, tool, simParts]);

  // Live simulation's Play and Stop (wasm/live-session.ts). The button is on
  // the schematic editor's own toolbar, at its far end; the Session menu has
  // the same click, for a window too narrow to show that end and for a session
  // with the toolbars hidden. The same gates as the parts list, and an editor
  // build that can write the netlist and show a button of the page. Leaving
  // the editor stops what runs and takes the button away.
  const [liveSession, setLiveSession] = React.useState<LiveSession | null>(null);
  const [liveState, setLiveState] = React.useState<LiveSessionState>("idle");
  // What became of the run that was tried last, and what it left out. Kept after a failure
  // and after Stop: the Simulation parts list shows it.
  const [liveReport, setLiveReport] = React.useState<LiveReport | null>(null);
  // Counts up at a click on a run's notice: the Simulation parts list opens, and unfolds.
  const [simPartsShow, setSimPartsShow] = React.useState(0);
  // A chip that runs firmware takes its image from the project (wasm/chip-parts.ts).
  const readProjectFile = React.useCallback(
    async (path: string): Promise<Uint8Array | null> => {
      try {
        return await fetchFileBytes(slug, path, undefined, { adoptAsBase: false });
      } catch (e) {
        // "the project has no such file" is an answer; anything else is a failure
        if (/\(404\)|file not found/.test(String(e))) return null;
        throw e;
      }
    },
    [slug],
  );
  React.useEffect(() => {
    if (!simPartsMod || !simParts || !simPartsMod.kicadSimNetlist || !hasToolbarButton(simPartsMod)) return;
    const session = createLiveSession({
      mod: simPartsMod,
      reader: simParts,
      readFile: readProjectFile,
      // a view-only session runs like any other, and is not told where to choose a file
      canChoose: !readOnly,
      onError: (text) => toast.error(text, { duration: 15_000, testId: "live-sim-error" }),
      onNote: (text, about) =>
        about === "chip"
          ? // a chip that does not run as its firmware expects: its console says the same
            toast.warning(text, { duration: 20_000, testId: "live-sim-chip" })
          : about === "power"
            ? toast.info(text, { duration: 15_000, testId: "live-sim-power" })
            : about === "heat"
              ? toast.info(text, { duration: 15_000, testId: "live-sim-heat" })
            : about === "clock"
              ? toast.info(text, { duration: 15_000, testId: "live-sim-clock" })
            : about === "commands"
              ? toast.info(text, { duration: 15_000, testId: "live-sim-commands" })
            : // what the run left out, in counts: the list has every symbol, and what to do
              toast.info(text, {
                duration: 15_000,
                testId: "live-sim-note",
                action: {
                  label: "Show the list",
                  onClick: () => {
                    setSimPartsShow((n) => n + 1);
                    setSimPartsOpen(true);
                  },
                },
              }),
      onState: setLiveState,
      onReport: setLiveReport,
      log: (msg) => append(`[live-sim] ${msg}`),
    });
    setLiveSession(session);
    // A plugin reads and drives the same session (pcbjam.simulation.*): the person is told what it did.
    const unregister = registerLiveSession(session, (text) => toast.info(`A plugin ${text}.`, { duration: 6_000, testId: "live-sim-plugin" }));
    return () => {
      unregister();
      session.dispose();
      setLiveSession(null);
      setLiveState("idle");
      setLiveReport(null);
    };
  }, [simPartsMod, simParts, append, readProjectFile, readOnly]);
  // Fork on edit (project-page 0006, D10): the page leaves for the visitor's copy. The run
  // of this tab ends there, so the copy opens with nothing running and no sound plays on
  // while the browser loads it. The page waits for the stop (the engine's own answer, not
  // the button's state) before it leaves. A fork that is cancelled or fails leaves the run alone.
  React.useEffect(() => {
    if (!liveSession) return;
    return onForkLeaving(() => {
      append("[live-sim] the page leaves for the fork: the run ends");
      return liveSession.stop();
    });
  }, [liveSession, append]);
  const liveLayerLog = React.useCallback((msg: string) => append(`[live-sim] ${msg}`), [append]);
  // A chip's firmware on its line of the Simulation parts list (wasm/chip-firmware.ts):
  // which file it runs, whether the project has it, and "Choose file...". The picked file
  // is stored like a plot's output (the newest wins), and its name is written onto the
  // chip's symbol as one edit of the shown sheet. A session that cannot write only reads.
  const [storedFirmware, setStoredFirmware] = React.useState<ReadonlySet<string>>(() => new Set());
  const simPartsFirmware = React.useMemo(
    () => ({
      // the project's files as this page loaded them, and what it stored since
      inProject: (name: string) => storedFirmware.has(name) || files.some((f) => f.path === name),
      choose:
        readOnly || !saveOutput
          ? undefined
          : async (chip: ChipFirmware, file: File) => {
              const name = await giveFirmware({
                chip,
                file,
                doc: panelDoc,
                save: (relPath, bytes) => saveOutput(relPath, bytes),
                edit: (request) => {
                  const mod = editModule();
                  if (!mod) throw editError("NO_EDITOR");
                  validateEdit(request, "eeschema");
                  return applyEdit(mod, request, new AbortController().signal);
                },
              });
              setStoredFirmware((names) => new Set(names).add(name));
              append(`[live-sim] ${chip.ref}: firmware ${name} stored in the project`);
              return name;
            },
      // a setting of a chip (its clock), written onto its symbol as one edit of the shown sheet
      set: readOnly
        ? undefined
        : async (chip: ChipFirmware, setting: PartSetting, value: string) => {
            await giveSetting({
              chip,
              setting,
              value,
              doc: panelDoc,
              edit: (request) => {
                const mod = editModule();
                if (!mod) throw editError("NO_EDITOR");
                validateEdit(request, "eeschema");
                return applyEdit(mod, request, new AbortController().signal);
              },
            });
            append(`[live-sim] ${chip.ref}: ${setting.name} = ${value}`);
          },
    }),
    [storedFirmware, files, readOnly, saveOutput, panelDoc, append],
  );
  // The wires of a part's thermal pins on its line of the list (wasm/sim-thermal.ts): typing
  // a name writes it onto the part's symbol as one edit of the shown sheet. A session that
  // cannot write only reads.
  const simPartsThermal = React.useMemo(
    () => ({
      put: readOnly
        ? undefined
        : async (row: { uuid: string; ref: string }, names: string[]) => {
            const said = await putOnWires({
              uuid: row.uuid,
              ref: row.ref,
              names,
              doc: panelDoc,
              edit: (request) => {
                const mod = editModule();
                if (!mod) throw editError("NO_EDITOR");
                validateEdit(request, "eeschema");
                return applyEdit(mod, request, new AbortController().signal);
              },
            });
            append(said.length ? `[live-sim] ${row.ref}: on the heat wires ${said.join(" ")}` : `[live-sim] ${row.ref}: off its heat wires`);
            return said;
          },
    }),
    [readOnly, panelDoc, append],
  );
  // What is heard of it (wasm/live-sound.ts): the menu has the mute switch while a
  // circuit runs that has a part with a tone of its own.
  const [liveSoundIsMuted, setLiveSoundMuted] = useLiveSoundMuted();
  const liveSoundParts = React.useMemo(
    () => (liveSession?.run && liveState === "running" ? tonesFor(liveSession.run).length : 0),
    [liveSession, liveState],
  );
  // The serial console of the run's chips. It opens by itself when a chip prints for the
  // first time in a run, or when the simulator tells of a problem with a chip (it does not
  // start, its firmware restarts it without end), unless the user closed it: then it stays
  // away until they ask for it in the Session menu. That wish is kept over a reload.
  const [simConsoleOpen, setSimConsoleOpenState] = React.useState<boolean>(false);
  const simConsoleClosedByUser = React.useRef<boolean>(false);
  React.useEffect(() => {
    try {
      simConsoleClosedByUser.current = localStorage.getItem(SIM_CONSOLE_CLOSED_KEY) === "1";
    } catch {
      /* private mode: it opens by itself each time */
    }
  }, []);
  const setSimConsoleOpen = React.useCallback((open: boolean) => {
    setSimConsoleOpenState(open);
    simConsoleClosedByUser.current = !open;
    try {
      localStorage.setItem(SIM_CONSOLE_CLOSED_KEY, open ? "0" : "1");
    } catch {
      /* private mode */
    }
  }, []);
  React.useEffect(() => {
    if (!liveSession) return;
    // a chip of the run printed, or the simulator told of a problem with one
    const hasSomething = () => liveSession.console.printed || liveSession.console.troubled;
    let seen = hasSomething();
    return liveSession.console.onChange(() => {
      const now = hasSomething();
      if (now && !seen && !simConsoleClosedByUser.current) setSimConsoleOpenState(true);
      seen = now;
    });
  }, [liveSession]);

  const liveSimMenu = React.useMemo(
    () =>
      liveSession
        ? {
            state: liveState,
            // While it starts the row is Stop at once: the menu closes with the click, so the
            // second click of a double-click cannot land on it (the toolbar button waits, see
            // SAME_CLICK_MS).
            onClick: () => void (liveSession.state === "starting" ? liveSession.stop() : liveSession.click()),
            sound: liveSoundParts > 0 ? { muted: liveSoundIsMuted, onMuted: setLiveSoundMuted } : null,
            console: { open: simConsoleOpen, onOpen: setSimConsoleOpen },
          }
        : null,
    [liveSession, liveState, liveSoundParts, liveSoundIsMuted, setLiveSoundMuted, simConsoleOpen, setSimConsoleOpen],
  );

  // Sheet bridge (sheet-panel), eeschema sessions only. Re-evaluated on every
  // sheet switch (activeSheetPath) so a hierarchy that only gains sub-sheets
  // later ("Add Sheet") surfaces the panel; hidden for a flat schematic.
  const sheetsMod = React.useMemo<SheetsModule | null>(() => {
    if (!ready || tool !== "eeschema") return null;
    const mod = (window as { Module?: unknown }).Module;
    if (!hasSheetsBridge(mod)) return null;
    try {
      const raw = mod.kicadSheetsGetTree() || "null";
      const parsed = JSON.parse(raw) as { sheets?: unknown[] } | null;
      return (parsed?.sheets?.length ?? 0) > 1 ? mod : null;
    } catch {
      return null;
    }
  }, [ready, tool, activeSheetPath]);

  // Apply the chrome-visibility state to the wasm frame. A LAYOUT effect with
  // a synchronous first attempt: `ready` unmounts the opaque boot overlay in
  // this same commit, and a passive effect would let one frame of full chrome
  // paint on mobile. appliedRef skips the initial "shown" apply — never
  // relayout a frame this component never hid.
  // The viewer layout ("viewer") is never applied from here: the boot applied
  // and confirmed it before `ready` (settleViewerChrome), and this effect must
  // not answer it with kicadSetChrome, which would end it.
  React.useLayoutEffect(() => {
    if (!setChromeFn) return;
    if (appliedRef.current === chromeLayout) return;
    if (appliedRef.current === null && chromeLayout === "full") return;
    if (chromeLayout === "viewer") return;

    const apply = () => {
      try {
        return setChromeFn(chromeLayout === "full") === true;
      } catch (err) {
        append(`[chrome] kicadSetChrome failed: ${String(err)}`);
        return true; // don't retry a throwing binding
      }
    };
    if (apply()) {
      appliedRef.current = chromeLayout;
      return;
    }
    // The editor frame can lag `ready` (waitForWxUi falls through after 25 s)
    // — retry briefly rather than dropping the toggle.
    const t0 = Date.now();
    const tick = window.setInterval(() => {
      if (apply()) {
        appliedRef.current = chromeLayout;
        window.clearInterval(tick);
      } else if (Date.now() - t0 > 30_000) {
        window.clearInterval(tick);
      }
    }, 300);
    return () => window.clearInterval(tick);
  }, [setChromeFn, chromeLayout, append]);

  // The engine checks the viewer layout by itself (a message strip of KiCad
  // can come up at any time) and puts it back. When it cannot, it shows the
  // canvas alone and says so here: the page follows, so that it never shows
  // toolbars the engine does not vouch for. A session whose engine could not
  // even hide its interface ends like a lock that did not apply.
  React.useEffect(() => {
    const onLost = (ev: Event) => {
      const detail = (ev as CustomEvent<{ hidden?: boolean; faults?: string }>).detail;
      append(`[viewer-chrome] the engine gave the viewer layout up (${detail?.faults || "no reason given"}): canvas only`);
      viewerLayoutLostRef.current = true;
      setViewerToolbars(false);
      if (detail?.hidden !== true) {
        setStatus("Error: the view-only layout did not hold");
        setFatal("the view-only layout did not hold");
      }
    };
    window.addEventListener("pcbjam:viewer-layout-lost", onLost);
    return () => window.removeEventListener("pcbjam:viewer-layout-lost", onLost);
  }, [append]);

  // The toolbars belong to the fork offer. An offer that goes away in a
  // running session (the visitor signed out in another tab; the page fetches
  // its payload again on every return to this one) takes them along: the
  // engine goes back to the canvas alone, as for every other viewer. The other
  // way round, an offer that arrives later, stays the canvas alone until the
  // page is loaded again: the viewer layout is settled once, under the boot cover.
  React.useEffect(() => {
    if (!forkOffer) setViewerToolbars(false);
  }, [forkOffer]);

  // Fork on edit, the safety net: with KiCad's toolbars on screen, a local
  // change of the design in this view-only session means a control got past
  // the lock. The collab bindings report it (wasm/collab/local-change) and the
  // offer logic opens the dialog; nothing is written anywhere.
  React.useEffect(() => {
    if (!ready || chromeLayout !== "viewer") return;
    return setViewerLocalChangeListener((kind) => {
      append(`[fork-offer] local change in a view-only session (${kind})`);
      noteLocalChange();
    });
  }, [ready, chromeLayout, append]);

  // With KiCad's toolbars on screen the floating viewer panels start inside
  // the drawing area, not over the menu bar and the toolbars: how far the
  // drawing area is from the window's edges (CSS variables the panels' default
  // positions add; zero in every other session).
  const [chromeInsets, setChromeInsets] = React.useState<{ top: number; left: number; right: number } | null>(null);
  React.useEffect(() => {
    if (!ready || chromeLayout !== "viewer") {
      setChromeInsets(null);
      return;
    }
    const measure = () => {
      const r = glCanvasRect();
      if (!r) return;
      const next = {
        top: Math.max(0, Math.round(r.y)),
        left: Math.max(0, Math.round(r.x)),
        right: Math.max(0, Math.round(window.innerWidth - (r.x + r.width))),
      };
      setChromeInsets((cur) =>
        cur && cur.top === next.top && cur.left === next.left && cur.right === next.right ? cur : next,
      );
    };
    measure();
    // The toolbars are rebuilt now and then (theme, the Play button): measure
    // again on a resize and at a slow beat, which costs one rectangle read.
    window.addEventListener("resize", measure);
    const tick = window.setInterval(measure, 1000);
    return () => {
      window.removeEventListener("resize", measure);
      window.clearInterval(tick);
    };
  }, [ready, chromeLayout]);

  // Where the drawing area is in this element, in every layout: the session button's
  // default spot is its top right corner, so that it covers neither a toolbar button nor a
  // pane of KiCad's. Zero while only the drawing area is on screen.
  const [drawingInsets, setDrawingInsets] = React.useState<{ top: number; right: number }>({ top: 0, right: 0 });
  React.useEffect(() => {
    if (!ready) return;
    const measure = () => {
      const r = glCanvasRect();
      const root = rootRef.current?.getBoundingClientRect();
      if (!r || !root) return;
      const next = {
        top: Math.max(0, Math.round(r.y - root.top)),
        right: Math.max(0, Math.round(root.right - (r.x + r.width))),
      };
      setDrawingInsets((cur) => (cur.top === next.top && cur.right === next.right ? cur : next));
    };
    measure();
    // KiCad moves the drawing area without telling anyone (a pane opens, a toolbar is
    // rebuilt): a resize, the editor's note that a docked side moved, and a slow beat.
    window.addEventListener("resize", measure);
    window.addEventListener("pcbjam:dock-rects", measure);
    const tick = window.setInterval(measure, 1000);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("pcbjam:dock-rects", measure);
      window.clearInterval(tick);
    };
  }, [ready, chromeLayout, docked.left, docked.right]);

  return (
    <div ref={rootRef} data-dock-root="" className="relative w-screen overflow-hidden bg-[#1a1a2e]" style={{
      // The window below the bars above it (maintenance, preflight, the editor's
      // own banners: lib/top-room, issue #70).
      marginTop: EDITOR_TOP,
      height: `calc(100vh - ${EDITOR_TOP})`,
      // What covers the window's right edge: the plugin manager's sidebar, and the panels docked right.
      "--plugin-sidebar-offset": `calc(${ready && pluginPocEnabled && pluginView?.kind === 'manager' ? "min(360px, 90vw)" : "0px"} + ${docked.right}px)`,
      "--drawing-top": `${drawingInsets.top}px`,
      "--drawing-right": `${drawingInsets.right}px`,
      // Fork on edit: where the drawing area starts while KiCad's toolbars are shown to a viewer.
      ...(chromeInsets
        ? {
            "--viewer-chrome-top": `${chromeInsets.top}px`,
            "--viewer-chrome-left": `${chromeInsets.left}px`,
            "--viewer-chrome-right": `${chromeInsets.right}px`,
          }
        : {}),
    } as React.CSSProperties} data-chrome-layout={chromeLayout}>
      {/*
        wx.js addresses the DOM by id: #main-window is its top-level (id=0)
        window — it owns #canvas (created in boot's preRun) — and #window-container
        parents every child window. Both ids must exist before the runtime boots,
        mirroring the harness HTML (tests/apps/kicad/<tool>.html).
      */}
      {/* The editor's box. wx sizes its main window to it (wx.js's __wxViewportSize reads this
          mark). The whole window where the editor makes room for docked panels itself
          (overlay-system 0009), else the window minus the docked sides (0008). */}
      <div data-wx-viewport="" className="absolute inset-y-0" style={{ left: docked.inset.left, right: docked.inset.right }}>
        <div ref={containerRef} id="main-window" className="absolute inset-0 h-full w-full" />
      </div>
      <div id="window-container" />
      {/* Before the panels in the page: where the editor makes the room, a docked side's
          backdrop and its panels share one z-index, and the later element is on top. */}
      {ready && !fatal && <DockBackdrops />}

      {/* Everything that can throw into React's commit lives INSIDE the
          boundary; the fatal screen and the console panel live OUTSIDE it, so
          a runtime death can no longer white-screen the very UI that reports
          it (see WasmErrorBoundary). */}
      <WasmErrorBoundary
        onFatal={(msg) => {
          append(`[fatal] react tree died: ${msg}`);
          append(dumpTrace());
          setFatal(msg);
          setShowLog(true);
          showFatalScreen(msg);
        }}
      >
      {oomExhausted && (
        <MemoryExhaustedDialog
          firefox={isFirefox()}
          otherTabs={oomOtherTabs}
          onRestart={() => restartViaAirlock()}
          onReload={() => window.location.reload()}
        />
      )}

      {!ready && (
        <BootOverlay
          status={status}
          consent={consent}
          onConsentAccept={() => consentResolveRef.current?.(true)}
          progress={progress}
          fileSync={fileSync}
          libSync={libSync}
          warmBoot={warmBoot}
          slow={slow}
        />
      )}

      {ready && notices.libLoading && <LibLoadingOverlay libLoading={notices.libLoading} />}

      {/* Transient post-boot status (e.g. file open). */}
      {ready && status && (
        <div className="pointer-events-none absolute left-3 top-3 z-20 rounded bg-black/70 px-3 py-2 font-mono text-xs text-white">
          {status}
        </div>
      )}

      {ready && followingTarget && (
        <FollowBanner target={followingTarget} onStop={() => followRef.current?.unfollow()} />
      )}

      {/* Session menu (0010): the draggable FAB + its sections. */}
      {ready && (
        <SessionMenu
          tool={tool}
          readOnly={readOnly}
          theme={theme}
          peers={peers}
          activeSheetPath={activeSheetPath}
          followingTarget={followingTarget}
          onFollow={(t) => {
            if (t) followRef.current?.follow(t);
            else followRef.current?.unfollow();
          }}
          sourceDescriptor={sourceDescriptor}
          staleLibItems={notices.staleLibItems}
          staleUpdating={notices.staleUpdating}
          onUpdateStale={() => void notices.updateStaleFromLibrary()}
          onDismissStale={() => notices.clearStale()}
          commentsUnread={commentsUnread}
          hasComments={commentsCtl !== null}
          commentAccess={commentAccess ?? (readOnly ? "none" : "write")}
          readerComments={readerComments}
          onToggleReaderComments={readOnly ? toggleReaderComments : undefined}
          onChangeMobileMode={onChangeMobileMode}
          onUseMobileLayout={onUseMobileLayout}
          reviewerSelections={reviewerSelections}
          onToggleReviewerSelections={readOnly ? undefined : toggleReviewerSelections}
          setCommentsSlot={setCommentsSlot}
          effectiveChromeHidden={effectiveChromeHidden}
          hasLayers={layersMod !== null}
          layersOpen={layersOpen}
          setLayersOpen={setLayersOpen}
          hasSheets={sheetsMod !== null}
          sheetsOpen={sheetsOpen}
          setSheetsOpen={setSheetsOpen}
          inspectorOpen={inspectorOpen}
          setInspectorOpen={setInspectorOpen}
          hasImport={importMod !== null}
          importOpen={importOpen}
          setImportOpen={setImportOpen}
          hasSimParts={simPartsMod !== null}
          simPartsOpen={simPartsOpen}
          setSimPartsOpen={setSimPartsOpen}
          liveSim={liveSimMenu}
          canToggleChrome={setChromeFn !== null}
          chromeHidden={chromeHidden}
          onToggleChrome={() => toggleChromeHidden()}
          onShow3D={show3DFn}
          jumpTool={jumpTool}
          plugins={pluginPocEnabled ? {
            tool, catalog: pluginCatalog, view: pluginView, onViewChange: setPluginView, tutorialsOnly,
            ai: { fresh: aiFresh, offer: aiOffer, offerOpen: aiOfferOpen, onOffer: openAi },
          } : undefined}
          whatsNew={news?.releases[0] ? { version: news.releases[0].version, unread: news.unread !== null, open: newsOpen, setOpen: showNews } : undefined}
          fresh={!!news && (news.unread !== null || aiFresh)}
          localFonts={localFonts}
          libFonts={libFonts}
          fontsOpen={fontsOpen}
          setFontsOpen={setFontsOpen}
        />
      )}

      {/* Figma-like comments (0005): GAL pin dots + this DOM layer (hit targets,
          thread popovers, comment mode, panel). The bar + list panel render
          into the overlay menu's comments slot (0010). */}
      {ready && commentsCtl && (
        <CommentLayer
          controller={commentsCtl}
          viewport={viewportState}
          currentUser={presenceUser().id}
          mentionProject={slug}
          menuSlot={commentsSlot}
          onUnreadChange={onCommentsUnread}
          mentionPeers={peers.map((p) => ({
            slug: p.user.id,
            name: p.user.name || p.user.id,
          }))}
        />
      )}

      {/* Live simulation: while a circuit runs, its parts' widgets on the open
          sheet (a zone over a push button, a glow on an LED). Mounted per run. */}
      {ready && liveSession && liveState === "running" && hasSimPlaces(simPartsMod) && (
        <LiveLayer session={liveSession} mod={simPartsMod} log={liveLayerLog} project={projectId} />
      )}
      {/* And what is heard of it: a buzzer of the circuit, on whatever sheet. */}
      {ready && liveSession && liveState === "running" && <LiveSound session={liveSession} />}

      {/* Viewer panels (viewer-panels): floating layer selector + selection
          inspector for canvas-only sessions — the React stand-ins for the wx
          Appearance/Properties panes that kicadSetChrome(false) hides. */}
      {ready && effectiveChromeHidden && layersOpen && layersMod && (
        <LayerPanel
          mod={layersMod}
          defaultCollapsed={readOnly}
          onClose={() => setLayersOpen(false)}
        />
      )}
      {ready && effectiveChromeHidden && sheetsOpen && sheetsMod && (
        <SheetPanel
          mod={sheetsMod}
          defaultCollapsed={readOnly}
          onClose={() => setSheetsOpen(false)}
        />
      )}
      {ready &&
        effectiveChromeHidden &&
        inspectorOpen &&
        (tool === "pcbnew" || tool === "eeschema") && (
          <SelectionInspector
            doc={panelDoc}
            defaultCollapsed={readOnly}
            onClose={() => setInspectorOpen(false)}
          />
        )}

      {/* POC (import-item): add a local .kicad_sym / .kicad_mod to the canvas. */}
      {ready && importOpen && importMod && (
        <ImportItemPanel mod={importMod} tool={tool} onClose={() => setImportOpen(false)} />
      )}

      {/* Live simulation, first piece: what the part library has for each symbol. */}
      {ready && simConsoleOpen && liveSession && (
        <SimConsolePanel console={liveSession.console} onClose={() => setSimConsoleOpen(false)} />
      )}
      {ready && simPartsOpen && simPartsMod && simParts && (
        <SimPartsPanel mod={simPartsMod} reader={simParts} doc={panelDoc} firmware={simPartsFirmware} thermal={simPartsThermal} report={liveReport} show={simPartsShow} onFork={readOnly && forkOffer ? openForkOffer : undefined} onClose={() => setSimPartsOpen(false)} />
      )}

      {/* Team fonts (fonts 0002): the session menu's "Team fonts" row opens it. */}
      {ready && fontsOpen && libFonts && globalThis.__pcbjamLibFonts && (
        <LibFontsPanel
          provider={globalThis.__pcbjamLibFonts}
          scope={currentScope()}
          apiBase={API_BASE_URL}
          canUpload={!readOnly}
          onClose={() => setFontsOpen(false)}
        />
      )}

      {/* What's new: the newest release's highlights (the session menu's row or the toast opens it). */}
      {ready && newsOpen && news && (
        <WhatsNewPanel
          state={news}
          version={newsVersion}
          canOpenAi={!!aiPlugin || aiOffer}
          front={frontPanel === "news"}
          onFront={newsToFront}
          onOpenAi={openAi}
          onClose={() => setNewsOpen(false)}
        />
      )}
      {/* PCBJam AI for a Free account: the Pro offer, where the chat would be. It stays up
          between the trial starting and the plugin arriving, when the chat replaces it. */}
      {ready && aiOfferOpen && pluginRows && !aiPlugin && news && news.ai !== "none" && (
        <AiOfferPanel
          front={frontPanel === "ai"}
          onFront={aiToFront}
          onStarted={onTrialStarted}
          onClose={() => setAiOfferOpen(false)}
        />
      )}

      {ready && libScoped && !readOnly && activeLibsSourceRef.current && (
        <LibFilesPanel source={activeLibsSourceRef.current} tool={tool} />
      )}

      {ready && pluginPocEnabled && (
        <React.Suspense fallback={null}>
          <PluginSidebar project={libraryEditor ? pluginLibrary! : {id:projectId,scope:scopeId,name:slug}} projectFiles={files} doc={partEditor ? libraryPanelDoc : panelDoc} tool={tool} readOnly={!!readOnly} fileName={partEditor ? LIBRARY_EDITOR_DOCUMENTS[`editor:${tool}`]! : (targetPath ?? "Current document")}
            view={pluginView} onViewChange={setPluginView} catalog={pluginCatalog} />
        </React.Suspense>
      )}

      {/* DEV: presence style tuner (VITE_PRESENCE_TUNER=1). */}
      {ready && tunerMod && <PresenceTuner mod={tunerMod} tool={tool} />}

      {/* Guided-tour overlay (overlay-system 0002): coachmarks over the editor. */}
      {ready && !fatal && <OverlayHost tool={tool} />}
      {ready && !fatal && <SnapGuides />}
      {ready && !fatal && <DockSides />}

      {/* libs 0031: Save reached parts of a read-only library. */}
      <PartCopySaveDialog />
      <PartCopyDestinationDialog />

      <NoticeStack
        ready={ready}
        libSync={libSync}
        modelsSync={notices.modelsSync}
        libBusy={notices.libBusy}
        saveBlocked={saveBlocked}
        fileGone={fileGone}
        libError={notices.libError}
        onDismissLibError={notices.dismissLibError}
        libUpdate={notices.libUpdate}
        onDismissLibUpdate={notices.dismissLibUpdate}
        libSetNotice={notices.libSetNotice}
        onLibSetClick={notices.onLibSetClick}
        onDismissLibSet={notices.dismissLibSetNotice}
        openPartNotice={notices.openPartNotice}
        onLoadLatestOpenPart={() => void notices.loadLatestOpenPart()}
        onDismissOpenPart={notices.dismissOpenPartNotice}
        docReverted={notices.docReverted}
        onDismissDocReverted={notices.dismissDocReverted}
        embeddedTooLarge={notices.embeddedTooLarge}
        onDismissEmbeddedTooLarge={notices.dismissEmbeddedTooLarge}
        syncTooLarge={notices.syncTooLarge}
        crossProbeNotice={notices.crossProbeNotice}
        onDismissCrossProbeNotice={notices.dismissCrossProbeNotice}
        sharedTabs={census.notice}
        onDismissSharedTabs={census.dismissNotice}
      />

      </WasmErrorBoundary>

      {fatal && <FatalOverlay message={fatal} />}
      {/* Outside the error boundary and independent of `ready`, like the
          fatal overlay: a crashed session can still be reported. */}
      <ReportProblemHost
        project={reportProject}
        consentAllowed={!libScoped && !readOnly && sourceDescriptor?.kind === "remote-rw" && scopeId !== "local"}
      />
      {fenced && !fatal && <FenceOverlay />}

      {/* The log console (z-40, above boot + fatal overlays) — forced visible
          on a fatal even with chrome hidden: the log is the only account of
          WHY a load failed. */}
      {(!effectiveChromeHidden || fatal) && (
        <ConsolePanel ref={consolePanelRef} logs={logs} open={showLog} setOpen={setShowLog} append={append} />
      )}
    </div>
  );
}

/** "~173 MB" — coarse on purpose; these are quotes, not meters. */

/**
 * Where File→Quit leaves a lib editor for: a same-origin `?return=` path
 * (absolute path only, no protocol-relative `//host`), else the management
 * app's library page when there is one, else home.
 */
function libExitPath(libSegment: string | undefined, search: string): string {
  const ret = new URLSearchParams(search).get("return");
  if (ret && ret.startsWith("/") && !ret.startsWith("//") && !ret.includes("\\")) {
    return ret;
  }
  return APP_URL && libSegment ? `/libs/${libSegment}` : "/";
}
