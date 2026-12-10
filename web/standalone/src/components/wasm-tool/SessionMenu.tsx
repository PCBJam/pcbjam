// Extracted from WasmTool.tsx (2026-08-25 split) — behavior unchanged.
import * as React from "react";
import {
  Activity,
  AlertTriangle,
  Box,
  Crosshair,
  EyeOff,
  FilePlus,
  GitFork,
  Layers,
  LifeBuoy,
  ListTree,
  Megaphone,
  Moon,
  PanelsTopLeft,
  Play,
  RefreshCw,
  Square,
  Sun, MessageSquare, Eye, ArrowRightLeft, Smartphone, Type, Magnet, LayoutGrid, Check, Pin, PinOff, Volume2, VolumeX, SquareTerminal, ExternalLink } from "lucide-react";
import type { Tool } from "@pcbjam/shared";
import { PRODUCT_URL } from "@/lib/config";
import { setTheme } from "@/lib/theme";
import type { SourceDescriptor } from "@/lib/project-source-shared";
import type { PresencePeer } from "@/wasm/collab/presence";
import type { FollowTarget } from "@/wasm/collab/follow-user";
import { LIVE_BUTTON_PLAY, LIVE_BUTTON_STOP, type LiveSessionState } from "@/wasm/live-session";
import { PresenceRoster } from "@/components/PresenceRoster";
import { SourceChip } from "@/components/SourceChip";
import { OverlayMenu, OverlayMenuSection, OverlayMenuSub, overlayKbdClass, overlayPressedClass, overlayRowClass, useCloseOverlayMenu } from "@/components/OverlayMenu";
import { openReportProblem } from "@/lib/diagnostics/report-problem-events";
import { openForkOffer, useForkOffer } from "@/lib/fork-offer";
import { CHROME_HOTKEY_LABEL } from "./ui-helpers";
import { panelLayout, usePanelLayout } from "@/overlay/panel-layout";
import type { StaleLibEntry } from "./useLibNotices";
import type { LocalFontsMenuState } from "./useLocalFonts";
import type { LibFontsMenuState } from "./useLibFonts";
import { PluginMenu, type PluginMenuProps } from "@/plugins/PluginMenu";
import { NewDot } from "@/components/whats-new/SidePanel";
import { Button, Kbd, Tip, Toggle } from "@pcbjam/ui";
import { cn } from "@/lib/utils";

/**
 * Behind-the-library state (libs 0017 §2b/2c): placed items a peer updated in
 * the library. Persistent — unlike the toast — and actionable without a page
 * reload: "Update from library" re-reads just those items into the placed
 * instances.
 */
export function StaleLibsRow({
  items,
  updating,
  readOnly,
  onUpdate,
  onDismiss,
}: {
  items: Map<string, StaleLibEntry>;
  updating: boolean;
  readOnly: boolean;
  onUpdate: () => void;
  onDismiss: () => void;
}) {
  const entries = [...items.values()];
  return (
    <div
      data-testid="stale-libs-row"
      className="flex w-full flex-col gap-1 rounded-md bg-amber-500/10 px-2 py-1.5 text-xs text-neutral-800 dark:text-white/90"
    >
      <div className="flex items-center gap-2">
        <AlertTriangle size={14} className="shrink-0 text-amber-500" />
        <span>
          {entries.reduce((n, e) => n + e.names.size, 0)} placed{" "}
          {entries.every((e) => e.kind === "footprint")
            ? "footprint(s)"
            : entries.every((e) => e.kind === "symbol")
              ? "symbol(s)"
              : "item(s)"}{" "}
          behind the library
        </span>
      </div>
      <ul className="ml-6 list-disc font-mono text-[11px] text-neutral-600 dark:text-white/70">
        {entries.flatMap((e) =>
          [...e.names].map((n) => (
            <li key={`${e.kind}:${e.lib}:${n}`} data-testid="stale-lib-item">
              {e.lib}:{n}
            </li>
          )),
        )}
      </ul>
      <div className="ml-6 flex gap-2">
        <Button
          type="button"
          data-testid="update-from-library"
          disabled={updating || readOnly}
          onClick={onUpdate}
          size="xs"
          className="bg-warning text-background hover:bg-warning/90"
        >
          <RefreshCw size={11} className={updating ? "animate-spin" : ""} />
          Update from library
        </Button>
        <Button
          type="button"
          data-testid="stale-libs-dismiss"
          onClick={onDismiss}
          variant="ghost"
          size="xs"
        >
          Dismiss
        </Button>
      </div>
    </div>
  );
}

/**
 * Follow-user (0008): who we're following + how to stop. Esc also works
 * because any canvas key input breaks the follow via noteLocalViewport only
 * when the viewport moves — this banner is the explicit out.
 */
export function FollowBanner({
  target,
  onStop,
}: {
  target: FollowTarget;
  onStop: () => void;
}) {
  return (
    <div
      data-testid="follow-banner"
      className="dark absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full bg-black/70 px-3 py-1 text-xs text-white shadow-sm ring-1 ring-inset ring-white/20"
    >
      <span>
        Following <span className="font-semibold">{target.name}</span> - move to stop
      </span>
      <Button
        type="button"
        variant="secondary"
        size="xs"
        className="h-6 rounded-full"
        onClick={onStop}
      >
        Stop
      </Button>
    </div>
  );
}

/**
 * Overlay menu (0010): the single draggable circular icon replacing the old
 * top-right row. Its badge is the peer count; the panel stacks the session
 * sections — roster, source chip, view-only pill, stale-libs row, comments
 * (portal slot filled by CommentLayer), viewer-panel toggles, chrome toggle,
 * theme. It is the one control that stays up in canvas-only (chrome-hidden)
 * mode.
 */
export function SessionMenu({
  tool,
  readOnly,
  theme,
  peers,
  activeSheetPath,
  followingTarget,
  onFollow,
  sourceDescriptor,
  staleLibItems,
  staleUpdating,
  onUpdateStale,
  onDismissStale,
  commentsUnread,
  hasComments,
  commentAccess,
  readerComments,
  onToggleReaderComments,
  onChangeMobileMode,
  onUseMobileLayout,
  reviewerSelections,
  onToggleReviewerSelections,
  setCommentsSlot,
  effectiveChromeHidden,
  hasLayers,
  layersOpen,
  setLayersOpen,
  hasSheets,
  sheetsOpen,
  setSheetsOpen,
  inspectorOpen,
  setInspectorOpen,
  hasImport,
  importOpen,
  setImportOpen,
  hasSimParts,
  simPartsOpen,
  setSimPartsOpen,
  liveSim,
  canToggleChrome,
  chromeHidden,
  onToggleChrome,
  onShow3D,
  jumpTool,
  plugins,
  localFonts,
  libFonts,
  fontsOpen,
  setFontsOpen,
  whatsNew,
  fresh,
}: {
  tool: Tool;
  readOnly: boolean;
  theme: string;
  peers: PresencePeer[];
  activeSheetPath: string | undefined;
  followingTarget: FollowTarget | null;
  onFollow: (target: FollowTarget | null) => void;
  sourceDescriptor: SourceDescriptor | undefined;
  staleLibItems: Map<string, StaleLibEntry>;
  staleUpdating: boolean;
  onUpdateStale: () => void;
  onDismissStale: () => void;
  commentsUnread: { threads: number; mentioned: boolean };
  /** A comments controller is bound — the Comments section renders its slot. */
  hasComments: boolean;
  /** Comment capability (comments-ux 0003): flavours the view-only pill. */
  commentAccess?: "none" | "comment" | "write";
  /** Reader opt-in (comments-ux 0003 decision 6): show comments in a plain
   *  read-only session. Off by default, remembered per browser. */
  readerComments?: boolean;
  onToggleReaderComments?: () => void;
  /** Mobile 0002: re-choose view / comment / full editor (writers on a
   *  phone/tablet only — absent otherwise). */
  onChangeMobileMode?: () => void;
  onUseMobileLayout?: () => void;
  /** Editors: show/hide reviewers' (commenters') selection outlines
   *  (comments-ux 0003 §5.2 rule 5). Default on, remembered per browser. */
  reviewerSelections?: boolean;
  onToggleReviewerSelections?: () => void;
  /** Ref-callback slot the CommentLayer portals its bar/panel into. */
  setCommentsSlot: (el: HTMLDivElement | null) => void;
  effectiveChromeHidden: boolean;
  /** The layers bridge is available (pcbnew sessions). */
  hasLayers: boolean;
  layersOpen: boolean;
  setLayersOpen: (v: boolean) => void;
  /** The sheet bridge is available AND the schematic has sub-sheets. */
  hasSheets: boolean;
  sheetsOpen: boolean;
  setSheetsOpen: (v: boolean) => void;
  inspectorOpen: boolean;
  setInspectorOpen: (v: boolean) => void;
  /** The items-apply bridge is available (POC import-from-file panel). */
  hasImport: boolean;
  importOpen: boolean;
  setImportOpen: (v: boolean) => void;
  /** Live simulation is on for this session and the schematic can be read for it. */
  hasSimParts: boolean;
  simPartsOpen: boolean;
  setSimPartsOpen: (v: boolean) => void;
  /**
   * Play and Stop of live simulation, when this session has it: where the run
   * stands, and what a click does. The same as the button on KiCad's toolbar.
   */
  liveSim: {
    state: LiveSessionState;
    onClick: () => void;
    /** Set while a circuit runs that has a part that is heard: muted or not, and the way to change it. */
    sound?: { muted: boolean; onMuted: (muted: boolean) => void } | null;
    /** The serial console of the circuit's chips: shown or not, and the way to change it. */
    console?: { open: boolean; onOpen: (open: boolean) => void } | null;
  } | null;
  /** The loaded bundle exports kicadSetChrome. */
  canToggleChrome: boolean;
  chromeHidden: boolean;
  onToggleChrome: () => void;
  /** Open the board's 3D viewer (pcbnew only); null when the bundle lacks
   *  the bridge. The only 3D entry point once the wx menus are hidden. */
  onShow3D: (() => void) | null;
  /** View-only / commenter sessions: navigate to the project's counterpart
   *  document (PCB ⇄ schematic); null when there is none. */
  jumpTool?: { tool: Tool; label: string; onClick: () => void } | null;
  /** `tutorialsOnly`: the session has `tutorials` but not `plugins` (plugins 0021) — no Plugins section. */
  plugins?: PluginMenuProps & { tutorialsOnly?: boolean };
  /** Installed fonts (Local Font Access); null in browsers without the API. */
  localFonts?: LocalFontsMenuState | null;
  /** Team library fonts (fonts 0002): their count (the panel reads the list again on open). */
  libFonts?: LibFontsMenuState | null;
  /** The team fonts panel (LibFontsPanel) is open. */
  fontsOpen?: boolean;
  setFontsOpen?: (v: boolean) => void;
  /** What's new: the newest release, whether its notes are unread, and its panel. Absent
   *  without the backend's feature or before there is a release. */
  whatsNew?: WhatsNewMenuState;
  /** Something in the menu is new: the dot on the menu's button. */
  fresh?: boolean;
}) {
  // Fork on edit: set when the backend offers this visitor a fork (lib/fork-offer.ts).
  const forkOffer = useForkOffer();
  // The child menus show only with something in them.
  const hasViewRows =
    !!onToggleReviewerSelections ||
    (effectiveChromeHidden && (hasLayers || hasSheets || tool === "pcbnew" || tool === "eeschema")) ||
    (tool === "pcbnew" && !!onShow3D);
  const hasFontRows = (hasImport && !readOnly) || !!localFonts || (!!libFonts && (libFonts.count > 0 || !readOnly));
  return (
    <OverlayMenu
      badge={peers.length}
      unread={commentsUnread.threads}
      unreadMention={commentsUnread.mentioned}
      alert={staleLibItems.size > 0}
      fresh={fresh}
    >
      {/* PEOPLE — who else is here, and whose view you're locked to. The
          follow state lives on each person's own row (PresenceRoster), so
          there is no separate "Following…" banner to keep in sync. */}
      {peers.length > 0 && (
        <OverlayMenuSection label="People">
          <PresenceRoster
            peers={peers}
            activeSheetPath={activeSheetPath}
            following={followingTarget}
            onFollow={onFollow}
          />
        </OverlayMenuSection>
      )}

      {/* DOCUMENT — where this file came from and whether you may edit it.
          SourceChip is shared with the light project pages, so instead of
          restyling it we ask for its `muted` tone: colour drops to a dot,
          and the chip sits in a normal row like everything else. */}
      {(sourceDescriptor || readOnly || staleLibItems.size > 0 || onChangeMobileMode || onUseMobileLayout) && (
        <OverlayMenuSection label="Document">
          {staleLibItems.size > 0 && (
            <StaleLibsRow
              items={staleLibItems}
              updating={staleUpdating}
              readOnly={readOnly}
              onUpdate={onUpdateStale}
              onDismiss={onDismissStale}
            />
          )}
          {sourceDescriptor && (
            <div className={`${overlayRowClass} cursor-default`}>
              <SourceChip descriptor={sourceDescriptor} tone="muted" />
            </div>
          )}
          {readOnly && forkOffer.session && <ForkToEditRow />}
          {readOnly && !forkOffer.session && (
            <div
              data-testid="view-only-pill"
              className={`${overlayRowClass} cursor-default`}
            >
              <EyeOff size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
              <span>{commentAccess !== "none" ? "View only · can comment" : "View only"}</span>
              <span className="ml-auto text-[10px] text-neutral-400 dark:text-white/40">
                {commentAccess === "comment"
                  ? "commenter"
                  : commentAccess === "write"
                    ? "your choice"
                    : "read-only"}
              </span>
            </div>
          )}
          {readOnly && jumpTool && (
            <Tip content={`${jumpTool.label} of this project`}>
              <Button
                data-testid="jump-tool"
                data-tool={jumpTool.tool}
                onClick={jumpTool.onClick}
                variant="plain"
                size="row"
                className={overlayRowClass}
              >
                <ArrowRightLeft size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
                <span>{jumpTool.label}</span>
              </Button>
            </Tip>
          )}
          {readOnly && commentAccess === "none" && onToggleReaderComments && (
            <Tip content="Show other people's comments on this document">
              <Toggle
                data-testid="reader-comments-toggle"
                variant="ghost"
                size="row"
                pressed={!!readerComments}
                onPressedChange={onToggleReaderComments}
                className={cn(overlayRowClass, overlayPressedClass)}
              >
                <MessageSquare size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
                <span>{readerComments ? "Hide comments" : "Show comments"}</span>
              </Toggle>
            </Tip>
          )}
          {onChangeMobileMode && (
            <Tip content="Choose again: view only, comment only or the full editor (reloads)">
              <Button
                data-testid="mobile-mode-change"
                onClick={onChangeMobileMode}
                variant="plain"
                size="row"
                className={overlayRowClass}
              >
                <Smartphone size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
                <span>{readOnly ? "Open the full editor…" : "Lighter mode (view / comment)…"}</span>
              </Button>
            </Tip>
          )}
          {onUseMobileLayout && (
            <Tip content="This device was set to the desktop layout; switch back to the touch layout (reloads)">
              <Button
                data-testid="use-mobile-layout"
                onClick={onUseMobileLayout}
                variant="plain"
                size="row"
                className={overlayRowClass}
              >
                <Smartphone size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
                <span>Use the mobile layout…</span>
              </Button>
            </Tip>
          )}
        </OverlayMenuSection>
      )}

      {hasComments && (
        <OverlayMenuSection label="Comments">
          <div
            data-testid="overlay-menu-comments"
            ref={setCommentsSlot}
            className="flex w-full flex-col items-start gap-2"
          />
        </OverlayMenuSection>
      )}

      {/* No Tutorials here: the Tutorials page starts them, and the remembered panel reopens one. */}
      <OverlayMenuSection>
        {whatsNew && <WhatsNewRow {...whatsNew} />}
        {plugins && !plugins.tutorialsOnly && <PluginMenu {...plugins} />}
        {hasViewRows && (
          <OverlayMenuSub id="view" label="View" icon={Eye}>
            {onToggleReviewerSelections && (
              <Tip content="Show or hide reviewers' selection outlines (their cursors stay)">
                <Toggle
                  data-testid="reviewer-selections-toggle"
                  variant="ghost"
                  size="row"
                  pressed={reviewerSelections !== false}
                  onPressedChange={onToggleReviewerSelections}
                  className={cn(overlayRowClass, overlayPressedClass)}
                >
                  <Eye size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
                  <span>{reviewerSelections !== false ? "Hide reviewer selections" : "Show reviewer selections"}</span>
                </Toggle>
              </Tip>
            )}
            {/* Viewer panels (viewer-panels): canvas-only stand-ins for the
                chrome-hidden wx panes — available to viewers and to editors
                in hide-UI mode alike. */}
            {effectiveChromeHidden && hasLayers && (
              <Tip content="Board layers - visibility and active layer">
                <Toggle
                  data-testid="layers-panel-toggle"
                  variant="ghost"
                  size="row"
                  pressed={layersOpen}
                  onPressedChange={setLayersOpen}
                  className={overlayRowClass}
                >
                  <Layers size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
                  <span>{layersOpen ? "Hide layers" : "Layers"}</span>
                </Toggle>
              </Tip>
            )}
            {effectiveChromeHidden && hasSheets && (
              <Tip content="Schematic sheets - navigate the hierarchy">
                <Toggle
                  data-testid="sheet-panel-toggle"
                  variant="ghost"
                  size="row"
                  pressed={sheetsOpen}
                  onPressedChange={setSheetsOpen}
                  className={overlayRowClass}
                >
                  <ListTree size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
                  <span>{sheetsOpen ? "Hide sheets" : "Sheets"}</span>
                </Toggle>
              </Tip>
            )}
            {effectiveChromeHidden && (tool === "pcbnew" || tool === "eeschema") && (
              <Tip content="Properties of the selected items">
                <Toggle
                  data-testid="inspector-panel-toggle"
                  variant="ghost"
                  size="row"
                  pressed={inspectorOpen}
                  onPressedChange={setInspectorOpen}
                  className={overlayRowClass}
                >
                  <Crosshair size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
                  <span>{inspectorOpen ? "Hide inspector" : "Inspector"}</span>
                </Toggle>
              </Tip>
            )}
            {tool === "pcbnew" && onShow3D && (
              <Tip content="Open the 3D viewer">
                <Button
                  data-testid="show-3d-viewer"
                  variant="plain"
                  size="row"
                  className={overlayRowClass}
                  onClick={onShow3D}
                >
                  <Box size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
                  <span>3D viewer</span>
                </Button>
              </Tip>
            )}
          </OverlayMenuSub>
        )}
        <OverlayMenuSub id="panels" label="Panels" icon={LayoutGrid}>
          <PanelLayoutToggles />
        </OverlayMenuSub>
        {/* Live simulation (simulation 0004): its rows are one child menu. */}
        {(liveSim || hasSimParts) && (
          <OverlayMenuSub id="simulation" label="Simulation" icon={Activity}>
            {liveSim && <LiveSimRow state={liveSim.state} onClick={liveSim.onClick} />}
            {liveSim?.sound && <LiveSoundRow muted={liveSim.sound.muted} onMuted={liveSim.sound.onMuted} />}
            {liveSim?.console && (
              <Tip content="Live simulation - what the program of a chip prints, and a line to type to it">
                <Toggle
                  data-testid="sim-console-panel-toggle"
                  variant="ghost"
                  size="row"
                  pressed={liveSim.console.open}
                  onPressedChange={liveSim.console.onOpen}
                  className={overlayRowClass}
                >
                  <SquareTerminal size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
                  <span>{liveSim.console.open ? "Hide serial console" : "Serial console"}</span>
                </Toggle>
              </Tip>
            )}
            {hasSimParts && (
              <Tip content="Live simulation - what the part library has for each symbol">
                <Toggle
                  data-testid="sim-parts-panel-toggle"
                  variant="ghost"
                  size="row"
                  pressed={simPartsOpen}
                  onPressedChange={setSimPartsOpen}
                  className={overlayRowClass}
                >
                  <Activity size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
                  <span>{simPartsOpen ? "Hide simulation parts" : "Simulation parts"}</span>
                </Toggle>
              </Tip>
            )}
          </OverlayMenuSub>
        )}
        {hasFontRows && (
          <OverlayMenuSub id="fonts" label="Fonts & import" icon={Type}>
            {/* Installed fonts (fonts 0001): the browser asks for the permission once, on this
                click; after that KiCad's font lists include the computer's fonts. */}
            {localFonts && (
              <Tip
                content={
                  localFonts.state === "granted"
                    ? "KiCad's font lists include this computer's fonts. Click to read them again after installing a font."
                    : localFonts.state === "denied"
                      ? "Allow fonts for this site in the browser's site settings, then reload."
                      : "Show this computer's fonts in KiCad's font lists. The browser asks once."
                }
              >
                <Button
                  data-testid="local-fonts"
                  variant="plain"
                  size="row"
                  className={overlayRowClass}
                  disabled={localFonts.state === "denied"}
                  onClick={localFonts.request}
                >
                  <Type size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
                  <span>
                    {localFonts.state === "granted"
                      ? `Installed fonts (${localFonts.count})`
                      : localFonts.state === "denied"
                        ? "Installed fonts blocked"
                        : "Use installed fonts"}
                  </span>
                </Button>
              </Tip>
            )}
            {/* Team library fonts (fonts 0002): listed in KiCad's font lists, fetched when a
                document uses one. The row opens the team fonts panel (LibFontsPanel), where
                members upload more; viewers see it only when public libraries give fonts. */}
            {libFonts && (libFonts.count > 0 || !readOnly) && (
              <LibFontsRow count={libFonts.count} readOnly={readOnly} open={fontsOpen ?? false} setOpen={setFontsOpen} />
            )}
            {hasImport && !readOnly && (
              <Tip content="POC: add a symbol / footprint from a local file to the canvas">
                <Toggle
                  data-testid="import-panel-toggle"
                  variant="ghost"
                  size="row"
                  pressed={importOpen}
                  onPressedChange={setImportOpen}
                  className={overlayRowClass}
                >
                  <FilePlus size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
                  <span>{importOpen ? "Hide import" : "Import from file"}</span>
                </Toggle>
              </Tip>
            )}
          </OverlayMenuSub>
        )}
        {canToggleChrome && !readOnly && (
          <Tip content={`${chromeHidden ? "Show" : "Hide"} UI (${CHROME_HOTKEY_LABEL})`}>
            <Toggle
              data-testid="chrome-toggle"
              variant="ghost"
              size="row"
              pressed={chromeHidden}
              onPressedChange={onToggleChrome}
              className={overlayRowClass}
            >
              {chromeHidden ? (
                <PanelsTopLeft size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
              ) : (
                <EyeOff size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
              )}
              <span>{chromeHidden ? "Show UI" : "Hide UI"}</span>
              <Kbd className={cn("ml-auto", overlayKbdClass)}>{CHROME_HOTKEY_LABEL}</Kbd>
            </Toggle>
          </Tip>
        )}
        {/* Light/dark toggle (comments-ux 0002): flips the shell theme;
            the F4 effect in WasmTool re-themes the GAL canvas through the
            bridge. Available to viewers too — theming isn't editing. */}
        <Tip content={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}>
          <Toggle
            data-testid="overlay-theme-toggle"
            variant="ghost"
            size="row"
            pressed={theme === "dark"}
            onPressedChange={(dark) => setTheme(dark ? "dark" : "light")}
            className={overlayRowClass}
          >
            {theme === "dark" ? (
              <Sun size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
            ) : (
              <Moon size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
            )}
            <span>{theme === "dark" ? "Light mode" : "Dark mode"}</span>
          </Toggle>
        </Tip>
      </OverlayMenuSection>

      <OverlayMenuSection label="Help">
        <ReportProblemRow />
        {PRODUCT_URL && <OpenProductRow url={PRODUCT_URL} />}
      </OverlayMenuSection>
    </OverlayMenu>
  );
}

/**
 * Fork on edit: for a visitor the backend offers a fork to, the "View only"
 * pill is a button. It opens the fork dialog.
 */
function ForkToEditRow() {
  const closeMenu = useCloseOverlayMenu();
  return (
    <Tip content="This project is view only for you. Make your own copy to edit it.">
      <Button
        data-testid="view-only-pill"
        data-fork-offer="1"
        onClick={() => {
          closeMenu();
          openForkOffer();
        }}
        variant="plain"
        size="row"
        className={overlayRowClass}
      >
        <GitFork size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
        <span>Fork to edit</span>
        <span className="ml-auto text-[10px] text-neutral-400 dark:text-white/40">view only</span>
      </Button>
    </Tip>
  );
}

/** Closes the menu first, so the report's screenshot shows the editor, not the menu. */
/** Opens the team fonts panel and closes the menu, which would cover the panel. */
function LibFontsRow({ count, readOnly, open, setOpen }: { count: number; readOnly: boolean; open: boolean; setOpen?: (v: boolean) => void }) {
  const closeMenu = useCloseOverlayMenu();
  return (
    <Tip
      content={
        readOnly
          ? "Fonts from public libraries, in KiCad's font lists"
          : "Your team's fonts, in KiCad's font lists. Upload more without leaving the editor."
      }
    >
      <Toggle
        data-testid="lib-fonts-toggle"
        variant="ghost"
        size="row"
        pressed={open}
        onPressedChange={(v) => {
          if (v) closeMenu();
          setOpen?.(v);
        }}
        className={overlayRowClass}
      >
        <Type size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
        <span>{count > 0 ? `Team fonts (${count})` : "Add team fonts"}</span>
      </Toggle>
    </Tip>
  );
}

/**
 * Play and Stop of live simulation: what the button on KiCad's toolbar does.
 * KiCad puts that button at the far end of its toolbar, where a narrow window
 * does not show it, and a session with the toolbars hidden has none. Closes
 * the menu, which would cover the schematic.
 */
function LiveSimRow({ state, onClick }: { state: LiveSessionState; onClick: () => void }) {
  const closeMenu = useCloseOverlayMenu();
  // also while it starts: a start that waits for a download can be given up
  const stops = state !== "idle";
  const label =
    state === "starting"
      ? "Starting live simulation... Stop"
      : state === "stopping"
        ? "Stopping live simulation..."
        : stops
          ? LIVE_BUTTON_STOP.tooltip
          : LIVE_BUTTON_PLAY.tooltip;
  const Icon = stops ? Square : Play;
  return (
    <Tip content={state === "starting" ? "Give this start up" : stops ? "Stop the circuit that runs" : "Run the circuit of this schematic, live"}>
      <Button
        data-testid="live-sim-toggle"
        data-live-state={state}
        variant="plain"
        size="row"
        className={overlayRowClass}
        disabled={state === "stopping"}
        onClick={() => {
          closeMenu();
          onClick();
        }}
      >
        <Icon size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
        <span>{label}</span>
      </Button>
    </Tip>
  );
}

/**
 * The sound of live simulation, on or off: a buzzer of the running circuit is played
 * through the computer's speakers. Only there while such a circuit runs.
 */
function LiveSoundRow({ muted, onMuted }: { muted: boolean; onMuted: (muted: boolean) => void }) {
  const Icon = muted ? VolumeX : Volume2;
  return (
    <Tip content="The buzzers of the running circuit are played through this computer's speakers">
      <Toggle
        data-testid="live-sim-sound"
        data-muted={muted}
        variant="ghost"
        size="row"
        pressed={!muted}
        onPressedChange={(on) => onMuted(!on)}
        className={overlayRowClass}
      >
        <Icon size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
        <span>{muted ? "Unmute simulation sound" : "Mute simulation sound"}</span>
      </Toggle>
    </Tip>
  );
}

export interface WhatsNewMenuState {
  version: string;
  unread: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
}

/** Opens the release notes' panel and closes the menu, which would cover it. */
function WhatsNewRow({ version, unread, open, setOpen }: WhatsNewMenuState) {
  const closeMenu = useCloseOverlayMenu();
  return (
    <Toggle
      data-testid="whats-new-toggle"
      variant="ghost"
      size="row"
      pressed={open}
      onPressedChange={(v) => {
        if (v) closeMenu();
        setOpen(v);
      }}
      className={overlayRowClass}
    >
      <Megaphone size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
      <span className="min-w-0 flex-1 truncate">What&apos;s new</span>
      <span className="text-[10px] text-neutral-400 dark:text-white/40">{version}</span>
      {unread && <NewDot />}
    </Toggle>
  );
}

function ReportProblemRow() {
  const closeMenu = useCloseOverlayMenu();
  return (
    <Tip content="Tell us what went wrong; logs and a screenshot are attached">
      <Button
        data-testid="report-problem-open"
        variant="plain"
        size="row"
        className={overlayRowClass}
        onClick={() => {
          closeMenu();
          openReportProblem();
        }}
      >
        <LifeBuoy size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
        <span>Report a problem</span>
      </Button>
    </Tip>
  );
}

/**
 * A no-backend build (the demo) links to the hosted product: projects there are
 * saved online and shared. In a new tab, so the open editor and its unsaved
 * work stay where they are.
 */
function OpenProductRow({ url }: { url: string }) {
  const closeMenu = useCloseOverlayMenu();
  return (
    <Tip content="PCBJam with an account: projects saved online, sharing and real-time collaboration">
      <Button asChild variant="plain" size="row" className={overlayRowClass}>
        <a href={url} target="_blank" rel="noreferrer" data-testid="open-product-row" onClick={closeMenu}>
          <ExternalLink size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
          <span>Open PCBJam</span>
        </a>
      </Button>
    </Tip>
  );
}

/**
 * The floating panels' layout (overlay-system 0007): snapping to edges, other panels and the
 * editor's toolbars and panes (Alt while dragging drops anywhere), Arrange, and a lock against
 * stray drags.
 */
function PanelLayoutToggles() {
  const { snap, pinned } = usePanelLayout();
  const closeMenu = useCloseOverlayMenu();
  const icon = "shrink-0 text-neutral-400 dark:text-white/50";
  // Read when the child menu renders (it opens fresh each time): what's on screen now.
  const panels = panelLayout.panels();
  const allPinned = panels.length > 0 && panels.every((id) => pinned.has(id));
  const free = panels.filter((id) => !pinned.has(id));
  const arranged = free.length > 0 && !panelLayout.arrangeMoves();
  return (
    <>
      <Tip content="Panels snap to the window, each other and the editor's toolbars. Hold Alt while dragging to drop one anywhere.">
        <Toggle data-testid="panels-snap-toggle" variant="ghost" size="row" pressed={snap} onPressedChange={panelLayout.setSnap} className={overlayRowClass}>
          <Magnet size={14} className={icon} />
          <span className="flex-1">Snap panels</span>
          <span className="text-[10px] text-neutral-400 dark:text-white/40">{snap ? "On" : "Off"}</span>
        </Toggle>
      </Tip>
      <Tip
        content={
          panels.length === 0
            ? "No panels are open"
            : free.length === 0
              ? "Every open panel is pinned; unpin one to arrange it"
              : arranged
                ? "The panels are already lined up along the drawing area's right edge"
                : "Line the panels up in columns along the drawing area's right edge; they stay there when the layout changes. Pinned panels stay put."
        }
      >
        <Button
          data-testid="panels-arrange"
          variant="plain"
          size="row"
          className={overlayRowClass}
          disabled={arranged || free.length === 0}
          // The menu closes so the panels can be seen gliding into place.
          onClick={() => {
            closeMenu();
            panelLayout.arrange();
          }}
        >
          {arranged ? <Check size={14} className={icon} /> : <LayoutGrid size={14} className={icon} />}
          <span>{arranged ? "Panels arranged" : "Arrange panels"}</span>
        </Button>
      </Tip>
      <Tip content={allPinned ? "Let every panel move and resize again" : "Keep every open panel where it is; each panel's pin undoes it for that one"}>
        <Button
          data-testid="panels-pin-all"
          variant="plain"
          size="row"
          className={overlayRowClass}
          disabled={panels.length === 0}
          onClick={() => panelLayout.pinAll(!allPinned)}
        >
          {allPinned ? <PinOff size={14} className={icon} /> : <Pin size={14} className={icon} />}
          <span>{allPinned ? "Unpin all panels" : "Pin all panels"}</span>
        </Button>
      </Tip>
    </>
  );
}
