/*
 * Embind dispatcher for the merged kicad_editor WASM image (editor-unification Part 2).
 *
 * The pcbnew and eeschema binding TUs each implement the collab bridge for their own
 * frame and, standalone, register the SAME JS-facing names. In the merged image both
 * TUs are compiled with -DKICAD_MERGED_EMBIND, which
 *   - compiles out their duplicate frame-agnostic definitions (kicadOpenFile,
 *     extern "C" kicadCollabOnSave) — the single definitions live HERE, and
 *   - compiles out their shared-name EMSCRIPTEN_BINDINGS registrations — registered
 *     once HERE, dispatching to the renamed per-editor entries (pcbCollab… and
 *     schCollab…) on whichever editor frame is live. Per-editor unique names
 *     (kicadSaveBoard, kicadSaveSchematic, kicadCollabTestItemBlob, Board_…) keep
 *     flowing from the per-editor blocks unchanged.
 *
 * With the one-frame-per-page-load model exactly one of pcbEditorActive() /
 * schEditorActive() is true — the same dynamic_cast probe every per-editor entry
 * already starts with. JS-facing names and signatures are IDENTICAL to the standalone
 * bundles, so the web app and tests need no per-bundle API differences.
 *
 * Deliberately header-light: no pcbnew/eeschema headers (avoids mixing both include
 * roots in one TU); only the generic KIWAY_PLAYER surface + the extern declarations.
 */

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#include <emscripten/bind.h>
#include <algorithm>
#include <memory>
#include <string>
#include <vector>
#include <wx/app.h>
#include <wx/string.h>
#include <wx/window.h>
#include <wx/toplevel.h>
#include <wx/frame.h>
#include <wx/menu.h>
#include <wx/statusbr.h>
#include <wx/aui/framemanager.h>
#include <wx/hyperlink.h>
#include <kiway.h>
#include <kiway_player.h>
#include <frame_type.h>
#include <id.h>
#include <mail_type.h>
#include <kiway_mail.h>
#include <pcbjam_read_only.h>
#include <tool/action_toolbar.h>
#include <pcbjam_editor_events.h>
#include <widgets/wx_infobar.h>
#include <tool/tool_action.h>
#include <nlohmann/json.hpp>
#include <project.h>

#include "collab_common.h"
#include "pcbjam_libs_reload.h"
#include "pcbjam_async_policy.h"
#include "open_gate.h"
#include "plugin_placement.h"
#include "plugin_edits.h"
#include "timer_park.h"
#include "dock_room.h"
#include "toolbar_overflow.h"

using namespace emscripten;

// Per-editor entry points and frame probes — defined (with external linkage) in
// pcbnew_embind.cpp / eeschema_embind.cpp.
bool        pcbEditorActive();
// libs 0017 §2c/2d: placed-footprint usage + update-from-library.
int         pcbLibsFootprintUsage( std::string aLib, std::string aName );
void        pcbLibsInvalidatePreloaded( std::string aLib );
int         pcbLibsTestPreload( std::string aLib );
std::string pcbLibsTestLoadFootprint( std::string aLib, std::string aName );
std::string pcbLibsTestEditorFootprint();
bool        pcbLibsTestEditorLoad( std::string aLib, std::string aName );
bool        pcbLibsTestEditorAction( std::string aAction, std::string aLib, std::string aName );
std::string pcbUpdateFromLibrary( std::string aLib, std::string aNamesJson );
std::string schUpdateFromLibrary( std::string aLib, std::string aNamesJson );
void        pcbCollabApply( std::string aJson );
void        pcbCollabApplyItems( std::string aJson );
std::string pcbPlaceImportedItem( std::string aSexpr );
std::string pcbPluginEditItems( std::string aJson );
std::string pcbCollabSnapshot();
std::string pcbCollabSnapshotItems();
std::string pcbCollabTestMoveFirst( int aDx, int aDy );
std::string pcbCollabGetPos( std::string aId );
std::string pcbItemBBox( std::string aId );
bool        pcbCollabTestRemoveItem( std::string aId );
bool        pcbCollabTestRotateItem( std::string aId, double aDeg );
// Collab-aware undo (ysync miss 09).
bool        pcbCollabTestUndo();
int         pcbCollabTestUndoDepth();
// Presence (collab-presence 0002) + comment pins/panning (0005).
void        pcbCollabPresenceStart();
void        pcbCollabSetRemote( std::string aJson );
void        pcbCollabSetRemoteCursors( std::string aJson );
void        pcbCollabSetPins( std::string aJson );
void        pcbCollabSetViewport( double aCx, double aCy );
// Follow-user (collab-presence 0008).
void        pcbCollabFitViewport( double aCx, double aCy, double aHalfW, double aHalfH );
void        pcbCollabSetStyle( std::string aJson );
std::string pcbCollabTestListItems( int aCount );
std::string pcbCollabTestDemoSet();
std::string pcbCollabGetViewport();
std::string pcbCollabGetSelection();
// Cross-app selection (collab-presence 0006).
std::string pcbCollabGetSelectionFull();
std::string pcbCollabTestGetCrossMapped();
std::string pcbCollabTestSelectComponent();
bool        pcbCollabTestSelectByUuid( std::string aUuid );
// Selection soft-locks (collab-presence 0007).
void        pcbCollabReleaseSelection( std::string aUuidsJson, std::string aHolder );
std::string pcbPluginSelectItems( std::string aUuidsJson );
std::string pcbPluginHighlight( std::string aJson );
std::string pcbPluginBoardGeometry( std::string aOptionsJson, std::string aCursorJson, double aBudgetMs,
                                    int aMaxChars );
std::string pcbCollabTestGetLocked();
std::string pcbCollabTestSelectFirst();
bool        pcbCollabTestClearSelection();
// Live color-theme switch (comments-ux 0002 F4).
void        pcbSetColorTheme( std::string aTheme );
void        pcbSetDarkChrome( bool aDark );

// Post-theme-apply hook shared with pcbjam_theme.h — identical inline-variable
// definition instead of including that header (this TU stays header-light);
// keep the two declarations in sync.
namespace pcbjam_theme
{
inline void ( *g_afterThemeApplied )() = nullptr;
}

bool        schEditorActive();
int         schLibsSymbolUsage( std::string aLibNickname, std::string aSymbolName );
void        schCollabApply( std::string aJson );
void        schCollabApplyItems( std::string aJson );
std::string schPlaceImportedItem( std::string aSexpr );
std::string schPluginEditItems( std::string aJson );
std::string schCollabSnapshot();
std::string schCollabSnapshotItems();
std::string schCollabTestMoveFirst( int aDx, int aDy );
std::string schCollabGetPos( std::string aId );
std::string schItemBBox( std::string aId );
std::string schSheetSymbols();
std::string schSheetNets();
bool        schCollabTestRemoveItem( std::string aId );
bool        schCollabTestRotateItem( std::string aId, double aDeg );
// Collab-aware undo (ysync miss 09).
bool        schCollabTestUndo();
int         schCollabTestUndoDepth();
// Presence (collab-presence 0003 — eeschema counterparts) + pins (0005).
void        schCollabPresenceStart();
void        schCollabSetRemote( std::string aJson );
void        schCollabSetRemoteCursors( std::string aJson );
void        schCollabSetPins( std::string aJson );
void        schCollabSetViewport( double aCx, double aCy );
// Follow-user (collab-presence 0008).
void        schCollabFitViewport( double aCx, double aCy, double aHalfW, double aHalfH );
void        schCollabSetStyle( std::string aJson );
// Live color-theme switch (comments-ux 0002 F4).
void        schSetColorTheme( std::string aTheme );
std::string schCollabTestListItems( int aCount );
std::string schCollabTestDemoSet();
std::string schCollabGetViewport();
std::string schCollabGetSelection();
// Cross-app selection (collab-presence 0006).
std::string schCollabGetSelectionFull();
std::string schCollabTestGetCrossMapped();
std::string schCollabTestSelectComponent();
bool        schCollabTestSelectByUuid( std::string aUuid );
// Selection soft-locks (collab-presence 0007).
void        schCollabReleaseSelection( std::string aUuidsJson, std::string aHolder );
std::string schPluginSelectItems( std::string aUuidsJson );
std::string schPluginHighlight( std::string aJson );
std::string schCollabTestGetLocked();
std::string schCollabTestSelectFirst();
bool        schCollabTestClearSelection();


// Programmatically open a project file in the running editor frame, without UI
// automation. Frame-agnostic (any KIWAY_PLAYER); byte-identical to the definition the
// standalone bundles compile from their own binding TU.
static bool kicadOpenFile( std::string path )
{
    // Held across every suspension of the load; see open_gate.h.
    pcbjam_open::BusyGuard busy;

    if( pcbjam_open::testParkMs() > 0 )
        emscripten_sleep( pcbjam_open::testParkMs() );

    KIWAY_PLAYER* frame =
            wxTheApp ? static_cast<KIWAY_PLAYER*>( wxTheApp->GetTopWindow() ) : nullptr;

    if( !frame )
        return false;

    if( wxWindow* blocking = frame->Kiway().GetBlockingDialog() )
        blocking->Close( true );

    bool ok = frame->OpenProjectFiles(
            std::vector<wxString>( 1, wxString::FromUTF8( path.c_str() ) ) );

    // Test-only post-load park (open_gate.h): model fully loaded, gate still
    // closed — the deterministic window the collab-load-fuzz spec hammers.
    if( pcbjam_open::testParkMs() > 0 )
        emscripten_sleep( pcbjam_open::testParkMs() );

    return ok;
}

// JS-pollable open-in-flight probe (open_gate.h): the web shell defers the
// collab/presence attach until the open chain has truly completed.
static bool kicadOpenFileBusy()
{
    return pcbjam_open::busy();
}

// Asked by the kicad fork's PROGRESS_REPORTER_BASE before it yields to the
// browser mid-operation (editor-responsiveness 0001), and by WX_PROGRESS_REPORTER
// before it updates its dialog and drains due wx timers. Not during an open: the
// web shell and its callers treat kicadOpenFile as one step, a load that
// suspends part-way lets them reach a half-built model, and timers drained
// inside the load run nested in it.
extern "C" int pcbjam_progress_may_yield()
{
    return pcbjam_open::busy() ? 0 : 1;
}

// Test-only (collab-load-fuzz): arm the deterministic open parks.
static void kicadTestSetOpenPark( int aMs )
{
    pcbjam_open::testParkMs() = aMs;
}

// Test-only (timer-park repro, timer_park.h): a one-shot wx timer whose
// Notify() suspends — the deterministic concurrent-suspension window.
static bool kicadTestArmTimerPark( int aDelayMs, int aParkMs )
{
    return pcbjam_timer_park::arm( aDelayMs, aParkMs );
}

static std::string kicadTestTimerParkState()
{
    return pcbjam_timer_park::stateJson();
}


// Canvas-only chrome toggle (features/mobile): hide/show every AUI pane
// except the central draw canvas, plus the menubar and status bar, so the GAL
// canvas fills the frame. Generic wxFrame/wxAui surface only (keeps this TU
// header-light and serves both editor frames). Hidden bars release their space
// because the wasm port's frame client-area math skips !IsShown() bars (native
// parity, see wxwidgets/src/wasm/frame.cpp). Returns false until the editor
// frame exists — main() builds it after runtime init — so JS polls this.

// Hide-time visibility snapshot. KiCad keeps several panes hidden by default
// (Search, Properties, Net Inspector, …), so a blanket Show(true) on restore
// would surface panes the user never had open — restore only what the hide
// actually took away. Keyed to the frame so a snapshot never leaks onto a
// different frame's wxAuiManager.
static struct
{
    wxFrame*              frame = nullptr;
    bool                  valid = false;
    bool                  menuShown = false;
    bool                  statusShown = false;
    std::vector<wxString> paneNames;
} s_chromeSnap;

static bool chromeSkipsPane( const wxAuiPaneInfo& aPane )
{
    // The room for the page's docked panels (dock_room.h) is not KiCad's chrome: hiding
    // it with the chrome would put the page's panel over the drawing area, and the viewer
    // layout would count the shown pane as a fault and close it on every idle pass.
    if( pcbjam_dock_room::isPlaceholder( aPane ) )
        return true;

    // keep the central editor canvas (named "DrawFrame" in both editors)
    return aPane.dock_direction == wxAUI_DOCK_CENTER || aPane.name == wxT( "DrawFrame" );
}

static void viewerLayoutEnds();

/// kicadSetChrome() for one frame. Answers true once it asked for the change: also on a frame
/// without a pane manager, where it could not hide the panes (chromeIsHidden() tells).
static bool chromeSet( wxFrame* frame, bool aShow )
{
    // A locked session never gets the full chrome back: the side panels edit
    // without going through the lock. It can have the canvas alone (aShow false)
    // or the viewer layout (kicadSetViewerLayout).
    if( aShow && PCBJAM_READ_ONLY::IsReadOnly() )
        return false;

    // The canvas-only chrome and the viewer layout exclude each other.
    viewerLayoutEnds();

    wxMenuBar*    menuBar = frame->GetMenuBar();
    wxStatusBar*  statusBar = frame->GetStatusBar();
    wxAuiManager* mgr = wxAuiManager::GetManager( frame );

    if( !aShow )
    {
        // A repeated hide keeps the original snapshot (idempotent).
        if( !s_chromeSnap.valid || s_chromeSnap.frame != frame )
        {
            s_chromeSnap.frame = frame;
            s_chromeSnap.menuShown = menuBar && menuBar->IsShown();
            s_chromeSnap.statusShown = statusBar && statusBar->IsShown();
            s_chromeSnap.paneNames.clear();

            if( mgr )
            {
                wxAuiPaneInfoArray& panes = mgr->GetAllPanes();

                for( size_t i = 0; i < panes.GetCount(); ++i )
                {
                    wxAuiPaneInfo& pane = panes.Item( i );

                    if( !chromeSkipsPane( pane ) && pane.IsShown() )
                        s_chromeSnap.paneNames.push_back( pane.name );
                }
            }

            s_chromeSnap.valid = true;
        }
    }

    // A show with no snapshot (or one taken on a different frame) falls back
    // to revealing the standard chrome instead of obeying stale state.
    const bool haveSnap = s_chromeSnap.valid && s_chromeSnap.frame == frame;

    if( menuBar )
        menuBar->Show( aShow && ( haveSnap ? s_chromeSnap.menuShown : true ) );

    // Kept alive rather than detached: KiCad SetStatusText()s on every cursor
    // move, and wxFrameBase wxCHECKs a null status bar.
    if( statusBar )
        statusBar->Show( aShow && ( haveSnap ? s_chromeSnap.statusShown : true ) );

    if( mgr )
    {
        wxAuiPaneInfoArray& panes = mgr->GetAllPanes();

        for( size_t i = 0; i < panes.GetCount(); ++i )
        {
            wxAuiPaneInfo& pane = panes.Item( i );

            if( chromeSkipsPane( pane ) )
                continue;

            if( !aShow )
            {
                pane.Show( false );
            }
            else if( haveSnap )
            {
                if( std::find( s_chromeSnap.paneNames.begin(), s_chromeSnap.paneNames.end(),
                               pane.name )
                    != s_chromeSnap.paneNames.end() )
                {
                    pane.Show( true );
                }
            }
            else if( pane.IsToolbar() )
            {
                // Show with no (or a stale, other-frame) snapshot: reveal the
                // toolbars only — blanket-showing plain panels would surface
                // the default-hidden ones.
                pane.Show( true );
            }
        }

        pcbjam_dock_room::recheck( frame, mgr );
        mgr->Update();
    }

    if( aShow )
        s_chromeSnap.valid = false;

    frame->SendSizeEvent();
    return true;
}

static bool kicadSetChrome( bool aShow )
{
    wxFrame* frame =
            wxTheApp ? dynamic_cast<wxFrame*>( wxTheApp->GetTopWindow() ) : nullptr;

    if( !frame )
        return false;

    return chromeSet( frame, aShow );
}

/// Whether only the drawing area of `aFrame` is left on screen: no menu bar, no status bar,
/// no toolbar and no panel. Asked of the windows too, not only of what the pane manager
/// was told to show.
static bool chromeIsHidden( wxFrame* aFrame )
{
    wxAuiManager* mgr = wxAuiManager::GetManager( aFrame );

    if( !mgr )
        return false;

    if( ( aFrame->GetMenuBar() && aFrame->GetMenuBar()->IsShown() )
        || ( aFrame->GetStatusBar() && aFrame->GetStatusBar()->IsShown() ) )
    {
        return false;
    }

    wxAuiPaneInfoArray& panes = mgr->GetAllPanes();

    for( size_t i = 0; i < panes.GetCount(); ++i )
    {
        wxAuiPaneInfo& pane = panes.Item( i );

        if( chromeSkipsPane( pane ) )
            continue;

        if( pane.IsShown() )
            return false;

        // What a pane has on screen: its own window when it is docked, the small frame
        // around it when it floats. The pane manager hides a floating pane by hiding that
        // frame, and the window inside keeps saying "shown".
        const wxWindow* onScreen = pane.IsFloating() ? static_cast<const wxWindow*>( pane.frame )
                                                     : pane.window;

        if( onScreen && onScreen->IsShown() )
            return false;
    }

    return true;
}


// Message strips in a locked session (fork-on-edit, project-page 0006). KiCad
// raises its message strip (the infobar) from any code that has something to
// say, and some strips carry a link that opens Board Setup or the preferences
// directly: no action is involved, so the lock never hears of the click. Two
// things keep a strip from being used in a locked session, whatever it shows
// of KiCad's interface:
//  - every strip of the frame is disabled the moment the session is locked.
//    The port delivers no click to a disabled window or to a child of one, and
//    the links are children that are added later. This does not depend on when
//    the next idle pass runs (a click can be delivered before it).
//  - a strip that is up is closed on the next idle pass.
static struct
{
    wxFrame*         boundTo = nullptr;
    int              stripsClosed = 0;    ///< strips the idle check closed
    int              menuBarsHidden = 0;  ///< menu bars hidden again on a canvas-only frame
    bool             testHold = false;    ///< test only: a strip stays up (kicadViewerLayoutTest)
    int              testLinkClicks = 0;  ///< test only: clicks that reached the test strip's link
    wxHyperlinkCtrl* testLink = nullptr;  ///< test only: that link, while its strip has it
} s_lockedSession;

static void lockedSessionStrips( wxFrame* aFrame, bool aLocked, bool aClose )
{
    for( wxWindow* child : aFrame->GetChildren() )
    {
        WX_INFOBAR* strip = dynamic_cast<WX_INFOBAR*>( child );

        if( !strip )
            continue;

        if( strip->IsThisEnabled() == aLocked )
            strip->Enable( !aLocked );

        if( aLocked && aClose && strip->IsShown() )
        {
            s_lockedSession.testLink = nullptr;
            strip->Dismiss();
            ++s_lockedSession.stripsClosed;
        }
    }
}

/// A locked frame that shows the canvas alone keeps its menu bar hidden (s_chromeSnap is
/// valid for such a frame; the viewer layout clears that). KiCad builds a new menu bar in
/// a deferred call (a language change, the file history), and a new bar comes shown. For
/// the fallback of the viewer layout that call can be queued already when the old bar is
/// hidden. Answers whether a bar was hidden.
static bool lockedSessionHidesMenuBar( wxFrame* aFrame )
{
    if( !PCBJAM_READ_ONLY::IsReadOnly() || !s_chromeSnap.valid || s_chromeSnap.frame != aFrame )
        return false;

    wxMenuBar* menuBar = aFrame->GetMenuBar();

    if( !menuBar || !menuBar->IsShown() )
        return false;

    menuBar->Show( false );
    ++s_lockedSession.menuBarsHidden;
    return true;
}

static void lockedSessionOnIdle( wxIdleEvent& aEvent )
{
    aEvent.Skip();

    if( !PCBJAM_READ_ONLY::IsReadOnly() || s_lockedSession.testHold || !s_lockedSession.boundTo
        || aEvent.GetEventObject() != s_lockedSession.boundTo )
    {
        return;
    }

    lockedSessionStrips( s_lockedSession.boundTo, true, true );

    // The size handler below takes a new menu bar in the call that attaches it. This is for
    // a bar that got shown any other way.
    if( lockedSessionHidesMenuBar( s_lockedSession.boundTo ) )
        s_lockedSession.boundTo->SendSizeEvent();
}

/// The port sends the frame a size event in the very call that attaches a new menu bar
/// (wxFrame::AttachMenuBar), before anything else can run. The bar is hidden right there,
/// and the frame lays itself out without it: it is never on screen.
static void lockedSessionOnSize( wxSizeEvent& aEvent )
{
    aEvent.Skip();

    if( s_lockedSession.boundTo )
        lockedSessionHidesMenuBar( s_lockedSession.boundTo );
}

/// File > Open Recent. Its rows are plain menu ids, not actions: KiCad's frame
/// loads the named file directly, and the lock never hears of it. In a locked
/// session that would replace the board or sheet on screen with a file of the
/// editor's own file system, under the collab binding. A handler bound on the
/// frame runs before the frame's own event table, so the event is taken here
/// and reported like a blocked menu action (the page then offers the fork).
/// Emptying the list instead does not hold: KiCad adds the open file again at
/// every save into its own file system, and the menu bar keeps a copy of the rows.
/// Bound with the lock, not with the viewer layout: a session that shows the canvas
/// alone has no menu on screen, but KiCad can build a new menu bar there as well.
static void lockedSessionOnRecentFile( wxCommandEvent& aEvent )
{
    if( !PCBJAM_READ_ONLY::IsReadOnly() )
    {
        aEvent.Skip();
        return;
    }

    PCBJAM_EDITOR_EVENTS::ActionBlocked( aEvent.GetId() == ID_FILE_LIST_CLEAR ? "pcbjam.recentFiles.clear"
                                                                              : "pcbjam.recentFiles.open",
                                         "menu", false );
}


// Read-only viewer lock (read-only-viewer): flips the process-global
// PCBJAM_READ_ONLY flag consumed by TOOL_MANAGER (view-only action allowlist)
// and the selection tools (nothing selectable), and mirrors it onto the
// project so the setup dialogs grey out. Zoom/pan stay live (mouse/touch
// bypass the tool system; keyboard zoom/pan is allowlisted). Returns false
// until the editor frame exists — main() builds it after runtime init — so
// JS polls this; the shell fails CLOSED if it never applies.
static bool kicadSetReadOnly( bool aReadOnly )
{
    KIWAY_PLAYER* frame =
            wxTheApp ? dynamic_cast<KIWAY_PLAYER*>( wxTheApp->GetTopWindow() ) : nullptr;

    if( !frame )
        return false;

    PCBJAM_READ_ONLY::Set( aReadOnly );
    frame->Prj().SetReadOnly( aReadOnly );

    // The message strips: inert and closed while locked (lockedSessionStrips).
    lockedSessionStrips( frame, aReadOnly, true );

    // Bound once per frame; the handlers do nothing while the session is not locked.
    if( aReadOnly && s_lockedSession.boundTo != frame )
    {
        frame->Bind( wxEVT_IDLE, &lockedSessionOnIdle );
        frame->Bind( wxEVT_SIZE, &lockedSessionOnSize );
        frame->Bind( wxEVT_MENU, &lockedSessionOnRecentFile, ID_FILE1, ID_FILEMAX );
        frame->Bind( wxEVT_MENU, &lockedSessionOnRecentFile, ID_FILE_LIST_CLEAR );
        s_lockedSession.boundTo = frame;
    }

    return true;
}


// Viewer layout (fork-on-edit, project-page 0006): what a signed-in visitor of a
// public project sees in a locked session. Toolbars, menu bar and status bar
// are shown; every other pane (KiCad's side panels, the infobar, the message
// panel) is closed, because several of them change the design without going
// through the lock; a toolbar control that is not a button is greyed out
// unless it is known to change the view only. Fail-safe both ways: a pane or
// a control nobody checked is closed or greyed out, never exposed.
//
// KiCad rebuilds its toolbars on its own (theme change, the live simulation's
// Play button, a toolbar configuration): the controls come back enabled. So
// KiCad calls pcbjam_toolbars_recreated() at the end of every rebuild, and
// the layout is put back, or given up, before control returns to the browser.
//
// KiCad also opens one kind of pane on its own: its message strip (the infobar),
// from any code that has something to say. No action is involved, so nothing
// announces it; the layout is therefore checked on every idle pass. Idle does
// not run before every click (the port runs it on every third pass of its
// loop), so the strips are also disabled for the whole locked session
// (lockedSessionStrips): a strip that is up for a moment cannot be used.
//
// A layout that cannot be put back ends at once, wherever that is found (a
// rebuild, a theme apply, the idle check): its frame shows the canvas alone,
// which needs nothing put back, and the page is told (pcbjam:viewer-layout-lost).
static struct
{
    wxFrame* frame = nullptr;
    bool     active = false;
    int      rebuilds = 0;     ///< toolbar rebuilds seen while the layout was on
    int      undone = 0;       ///< of those, the ones that had undone a part of it
    int      themeApplies = 0; ///< theme applies seen while the layout was on
    int      themeUndone = 0;  ///< of those, the ones that found a part of it undone
    int      idleRepairs = 0;  ///< times the idle check had to put the layout back
    bool     repairFailed = false; ///< a repair did not hold: the layout ended
    bool     testFailRepair = false; ///< test only: the next repair's own check says it did not hold
    bool     testFailRebuild = false; ///< test only: the same, for the repair of the next toolbar rebuild
    std::string lastIdleFaults;    ///< what the last idle repair found, in words
    wxFrame* idleBoundTo = nullptr;
} s_viewerLayout;

static void viewerLayoutEnds()
{
    s_viewerLayout.active = false;
    s_viewerLayout.frame = nullptr;

    // test only: a failure that was armed for this layout does not wait for the next one
    s_viewerLayout.testFailRepair = false;
    s_viewerLayout.testFailRebuild = false;
}

/// The frame the viewer layout exists for: the PCB or the schematic editor.
/// The symbol and footprint editors share the engine and get no layout.
static wxFrame* viewerLayoutFrame()
{
    KIWAY_PLAYER* frame =
            wxTheApp ? dynamic_cast<KIWAY_PLAYER*>( wxTheApp->GetTopWindow() ) : nullptr;

    if( !frame || !( frame->IsType( FRAME_PCB_EDITOR ) || frame->IsType( FRAME_SCH ) ) )
        return nullptr;

    return frame;
}

/// Toolbar controls that only change the view. Checked one by one; anything
/// else (track width, via size, variant, override locks, a control added
/// upstream later) is greyed out.
static bool viewerLayoutKeepsControl( const wxWindow* aControl )
{
    switch( aControl->GetId() )
    {
    case ID_ON_GRID_SELECT:
    case ID_ON_ZOOM_SELECT:
    case ID_ON_LAYER_SELECT:
        return true;

    default:
        return false;
    }
}

/// Everything that differs from the layout right now, in words (empty: it holds).
/// `aDetail` also gets the full picture, for the proof and for tests.
static std::vector<std::string> viewerLayoutFaults( wxFrame* aFrame, nlohmann::json* aDetail = nullptr )
{
    std::vector<std::string> faults;
    wxAuiManager*            mgr = wxAuiManager::GetManager( aFrame );
    int                      toolbars = 0;

    if( !aFrame->GetMenuBar() || !aFrame->GetMenuBar()->IsShown() )
        faults.push_back( "menu bar hidden" );

    if( !aFrame->GetStatusBar() || !aFrame->GetStatusBar()->IsShown() )
        faults.push_back( "status bar hidden" );

    if( !mgr )
    {
        faults.push_back( "no pane manager" );
        return faults;
    }

    wxAuiPaneInfoArray& panes = mgr->GetAllPanes();

    for( size_t i = 0; i < panes.GetCount(); ++i )
    {
        wxAuiPaneInfo&    pane = panes.Item( i );
        const std::string name = pane.name.ToStdString();

        if( chromeSkipsPane( pane ) )
            continue;

        ACTION_TOOLBAR* toolbar = dynamic_cast<ACTION_TOOLBAR*>( pane.window );

        if( aDetail )
            ( *aDetail )["panes"].push_back( { { "name", name }, { "toolbar", toolbar != nullptr },
                                              { "shown", pane.IsShown() } } );

        if( !toolbar )
        {
            if( pane.IsShown() )
                faults.push_back( "pane shown: " + name );

            continue;
        }

        ++toolbars;

        if( !pane.IsShown() )
            faults.push_back( "toolbar hidden: " + name );

        for( wxWindow* child : toolbar->GetChildren() )
        {
            const bool kept = viewerLayoutKeepsControl( child );

            if( aDetail )
                ( *aDetail )["controls"].push_back( { { "toolbar", name }, { "id", child->GetId() },
                                                     { "kept", kept }, { "enabled", child->IsEnabled() } } );

            if( !kept && child->IsEnabled() )
                faults.push_back( "control enabled: " + name + " #" + std::to_string( child->GetId() ) );
        }
    }

    if( toolbars == 0 )
        faults.push_back( "no toolbar" );

    return faults;
}

/// The same question as viewerLayoutFaults(), answered without building the
/// words: it runs on every idle pass.
static bool viewerLayoutHolds( wxFrame* aFrame )
{
    wxAuiManager* mgr = wxAuiManager::GetManager( aFrame );

    if( !mgr || !aFrame->GetMenuBar() || !aFrame->GetMenuBar()->IsShown() || !aFrame->GetStatusBar()
        || !aFrame->GetStatusBar()->IsShown() )
    {
        return false;
    }

    wxAuiPaneInfoArray& panes = mgr->GetAllPanes();

    for( size_t i = 0; i < panes.GetCount(); ++i )
    {
        wxAuiPaneInfo& pane = panes.Item( i );

        if( chromeSkipsPane( pane ) )
            continue;

        ACTION_TOOLBAR* toolbar = dynamic_cast<ACTION_TOOLBAR*>( pane.window );

        if( pane.IsShown() != ( toolbar != nullptr ) )
            return false;

        if( !toolbar )
            continue;

        for( wxWindow* child : toolbar->GetChildren() )
        {
            if( !viewerLayoutKeepsControl( child ) && child->IsEnabled() )
                return false;
        }
    }

    return true;
}

static bool viewerLayoutApply( wxFrame* aFrame )
{
    wxAuiManager* mgr = wxAuiManager::GetManager( aFrame );

    if( !mgr )
        return false;

    if( wxMenuBar* menuBar = aFrame->GetMenuBar() )
        menuBar->Show( true );

    if( wxStatusBar* statusBar = aFrame->GetStatusBar() )
        statusBar->Show( true );

    // A message strip that is up is closed the way its own close button does it
    // (timer, callback), before its pane is hidden with the others. The PCB
    // editor has two strips (the second one for notices of a load).
    for( wxWindow* child : aFrame->GetChildren() )
    {
        if( WX_INFOBAR* strip = dynamic_cast<WX_INFOBAR*>( child ); strip && strip->IsShown() )
            strip->Dismiss();
    }

    wxAuiPaneInfoArray& panes = mgr->GetAllPanes();

    for( size_t i = 0; i < panes.GetCount(); ++i )
    {
        wxAuiPaneInfo& pane = panes.Item( i );

        if( chromeSkipsPane( pane ) )
            continue;

        ACTION_TOOLBAR* toolbar = dynamic_cast<ACTION_TOOLBAR*>( pane.window );

        pane.Show( toolbar != nullptr );

        if( !toolbar )
            continue;

        for( wxWindow* child : toolbar->GetChildren() )
        {
            if( !viewerLayoutKeepsControl( child ) )
                child->Enable( false );
        }
    }

    pcbjam_dock_room::recheck( aFrame, mgr );
    mgr->Update();
    aFrame->SendSizeEvent();

    // Test only: the repair ran, and its check says that it did not hold. Injected here, so
    // that the callers meet it where a real failure shows: in this answer.
    if( s_viewerLayout.testFailRepair )
        return false;

    return viewerLayoutFaults( aFrame ).empty();
}

/// The words of viewerLayoutFaults() on one line (empty: the layout holds).
static std::string viewerLayoutFaultWords( wxFrame* aFrame )
{
    std::string words;

    for( const std::string& fault : viewerLayoutFaults( aFrame ) )
        words += ( words.empty() ? "" : "; " ) + fault;

    return words;
}

/// Put the layout back on its frame. A repair that does not hold ends the layout
/// here and now, so that no click can land on a control nobody vouches for: the
/// frame the layout was on (not whatever window is on top) falls back to the
/// canvas alone, and the page is told, with `hidden` true only when that frame
/// shows nothing but its drawing area now. `aFound`: what was found undone.
static void viewerLayoutRepair( const std::string& aFound )
{
    wxFrame* frame = s_viewerLayout.frame;

    if( viewerLayoutApply( frame ) )
        return;

    // What is still wrong says more than what was found before the repair.
    std::string faults = viewerLayoutFaultWords( frame );

    if( faults.empty() )
        faults = aFound;

    s_viewerLayout.testFailRepair = false;
    s_viewerLayout.repairFailed = true;

    chromeSet( frame, false ); // ends the layout

    const bool hidden = chromeIsHidden( frame );

    EM_ASM( {
        try
        {
            window.dispatchEvent( new CustomEvent( 'pcbjam:viewer-layout-lost',
                    { detail: { hidden: !!$0, faults: UTF8ToString( $1 ) } } ) );
        }
        catch( e ) { console.error( '[pcbjam] viewer-layout-lost listener threw', e ); }
    }, hidden ? 1 : 0, faults.c_str() );
}

/// The idle check: a pane KiCad opened by itself (its message strip) is closed
/// here. A repair that does not hold ends the layout (viewerLayoutRepair), so
/// that the page never goes on showing toolbars over a layout nobody vouches for.
static void viewerLayoutOnIdle( wxIdleEvent& aEvent )
{
    aEvent.Skip();

    if( !s_viewerLayout.active || s_viewerLayout.repairFailed || !s_viewerLayout.frame
        || s_lockedSession.testHold || aEvent.GetEventObject() != s_viewerLayout.frame )
    {
        return;
    }

    const bool forced = s_viewerLayout.testFailRepair;

    if( !forced && viewerLayoutHolds( s_viewerLayout.frame ) )
        return;

    ++s_viewerLayout.idleRepairs;
    s_viewerLayout.lastIdleFaults = viewerLayoutFaultWords( s_viewerLayout.frame );

    viewerLayoutRepair( s_viewerLayout.lastIdleFaults );
}

/// Turn the viewer layout on. Answers whether it holds in full; false also until
/// the editor frame exists and on a frame that gets no layout. There is no way
/// back to a writable layout within one page (a fork restarts the editor).
static bool kicadSetViewerLayout()
{
    wxFrame* frame = viewerLayoutFrame();

    if( !frame )
        return false;

    // The chrome may have been hidden before (the boot hides it for every viewer):
    // its snapshot must not hide the toolbars again after a theme change.
    s_chromeSnap.valid = false;

    s_viewerLayout.frame = frame;
    s_viewerLayout.active = true;
    s_viewerLayout.repairFailed = false;

    if( !viewerLayoutApply( frame ) )
    {
        viewerLayoutEnds();
        return false;
    }

    // Bound once per frame; the handler does nothing while the layout is off. (The guard on
    // File > Open Recent is bound with the lock: kicadSetReadOnly.)
    if( s_viewerLayout.idleBoundTo != frame )
    {
        frame->Bind( wxEVT_IDLE, &viewerLayoutOnIdle );
        s_viewerLayout.idleBoundTo = frame;
    }

    return true;
}

/// KiCad rebuilt the toolbars of `aFrame` (EDA_BASE_FRAME::RecreateToolbars, see
/// pcbjam_editor_events.h). Strong definition of the weak hook.
extern "C" void pcbjam_toolbars_recreated( wxWindow* aFrame )
{
    // Every frame, every session: its toolbars keep KiCad's overflow arrow (toolbar_overflow.h).
    pcbjam_toolbar_overflow::watch( dynamic_cast<wxFrame*>( aFrame ) );

    // Every session: the room for the page's docked panels stays where it belongs (a
    // viewer layout checks it again in its own repair below).
    pcbjam_dock_room::recheckAndLayOut( dynamic_cast<wxFrame*>( aFrame ) );

    if( !s_viewerLayout.active || aFrame != s_viewerLayout.frame )
        return;

    ++s_viewerLayout.rebuilds;

    const std::string undone = viewerLayoutFaultWords( s_viewerLayout.frame );

    if( !undone.empty() )
        ++s_viewerLayout.undone;

    if( s_viewerLayout.testFailRebuild )
    {
        s_viewerLayout.testFailRebuild = false;
        s_viewerLayout.testFailRepair = true;
    }

    // KiCad is still inside its rebuild here: when this returns, the layout is
    // back or the frame shows the canvas alone. Not left to the next idle pass.
    viewerLayoutRepair( undone );
}

/// What the layout looks like right now, as JSON: { active, ok, faults, rebuilds,
/// undone, themeApplies, themeUndone, idleRepairs, repairFailed, panes, controls }.
/// For tests and for the shell's boot check.
static std::string kicadViewerLayoutState()
{
    nlohmann::json out = { { "active", s_viewerLayout.active },
                           { "rebuilds", s_viewerLayout.rebuilds },
                           { "undone", s_viewerLayout.undone },
                           { "themeApplies", s_viewerLayout.themeApplies },
                           { "themeUndone", s_viewerLayout.themeUndone },
                           { "idleRepairs", s_viewerLayout.idleRepairs },
                           { "repairFailed", s_viewerLayout.repairFailed },
                           { "lastIdleFaults", s_viewerLayout.lastIdleFaults },
                           { "stripsClosed", s_lockedSession.stripsClosed },
                           { "panes", nlohmann::json::array() },
                           { "controls", nlohmann::json::array() },
                           { "faults", nlohmann::json::array() } };

    wxFrame* frame = viewerLayoutFrame();

    if( frame )
        out["faults"] = viewerLayoutFaults( frame, &out );

    out["ok"] = frame && s_viewerLayout.active && out["faults"].empty();
    return out.dump();
}

/// The frame that makes room for the page's docked panels: the PCB or the schematic editor, and
/// the symbol or the footprint editor when it is the page's own window (a library's editor, a
/// project's part editor). They lay their panes out with the same pane manager, so a docked
/// panel sits under their toolbars as it does in the other two.
static wxFrame* dockRoomFrame()
{
    KIWAY_PLAYER* frame =
            wxTheApp ? dynamic_cast<KIWAY_PLAYER*>( wxTheApp->GetTopWindow() ) : nullptr;

    if( !frame )
        return nullptr;

    if( frame->IsType( FRAME_PCB_EDITOR ) || frame->IsType( FRAME_SCH )
            || frame->IsType( FRAME_SCH_SYMBOL_EDITOR ) || frame->IsType( FRAME_FOOTPRINT_EDITOR ) )
    {
        return frame;
    }

    return nullptr;
}

/// Room for the page's docked panels (dock_room.h): the widths of the left and the right
/// side in px. Any other frame answers { ok: false } and the page narrows the frame instead.
static std::string kicadSetDockRoom( int aLeft, int aRight )
{
    return pcbjam_dock_room::set( dockRoomFrame(), aLeft, aRight );
}

static std::string kicadDockRoomState()
{
    return pcbjam_dock_room::describe( dockRoomFrame() );
}

/// Test only: a pane of KiCad's docked left outside everything, in a dock of a given width
/// (what a person's drag does), to check that making room for a docked panel keeps it.
static std::string kicadDockRoomTestOuterPane( const std::string& aName, int aWidth )
{
    return pcbjam_dock_room::testOuterPane( viewerLayoutFrame(), aName, aWidth );
}

/// Every watched frame's toolbars: arrow on, its slot, its rectangle, the cut tools, and the
/// overflow repair's counters (toolbar_overflow.h). For tests.
static std::string kicadToolbarOverflowState()
{
    return pcbjam_toolbar_overflow::describe();
}

/// 1: the engine reports blocked actions ({ type: "blocked" } editor events) and
/// puts the viewer layout back after a toolbar rebuild.
static int kicadViewerLayoutVersion()
{
    return 1;
}

/// Test only (apps/tests, editor-fork-offer-toolbars.spec): the two things a
/// locked session has to survive and that no visitor can be made to do on demand.
///  "strip":   raise a message strip with a link, the way KiCad's own code does,
///             and keep it up so that a real click can be tried on the link.
///             Answers what holds right after ShowMessage, before any idle pass.
///  "probe":   where that link is and how many clicks reached it.
///  "release": the idle checks close strips again.
///  "repair":  the next idle check finds the viewer layout broken beyond repair.
///  "rebuild": KiCad rebuilds its toolbars right here, and a viewer layout that
///             is on cannot be put back after it. The answer is taken in the
///             same call: before any idle pass, before the browser has control.
///  "next-rebuild": the same failure, for the next rebuild KiCad makes by itself
///             (a language change).
///  "float":   one side panel floats and is hidden, the way KiCad restores a
///             floating panel from its settings (the schematic's hierarchy).
///  "menubar": KiCad builds a new menu bar in a deferred call, as it does for a
///             language change and for the file history.
///  "recent":  the first row of File > Open Recent is chosen, as the menu sends
///             it. In a locked session only: anywhere else KiCad loads the file.
static std::string kicadViewerLayoutTest( const std::string& aWhat )
{
    EDA_BASE_FRAME* frame =
            wxTheApp ? dynamic_cast<EDA_BASE_FRAME*>( wxTheApp->GetTopWindow() ) : nullptr;
    WX_INFOBAR*     strip = frame ? frame->GetInfoBar() : nullptr;
    nlohmann::json  out = { { "ok", false } };
    nlohmann::json  floating;

    if( !frame || !strip )
        return out.dump();

    if( aWhat == "strip" )
    {
        s_lockedSession.testHold = true;

        wxHyperlinkCtrl* link = new wxHyperlinkCtrl( strip, wxID_ANY, wxS( "Edit design rules" ),
                                                     wxEmptyString );

        link->Bind( wxEVT_COMMAND_HYPERLINK,
                    []( wxHyperlinkEvent& )
                    {
                        ++s_lockedSession.testLinkClicks;
                    } );

        strip->RemoveAllButtons();
        strip->AddButton( link );
        strip->AddCloseButton();
        strip->ShowMessage( wxS( "A test strip with a link." ), wxICON_ERROR );
        s_lockedSession.testLink = link;
    }
    else if( aWhat == "release" )
    {
        s_lockedSession.testHold = false;
    }
    else if( aWhat == "repair" )
    {
        if( !s_viewerLayout.active )
            return out.dump();

        s_viewerLayout.testFailRepair = true;
    }
    else if( aWhat == "rebuild" )
    {
        if( s_viewerLayout.active && s_viewerLayout.frame != frame )
            return out.dump();

        // Armed for this rebuild only, whatever way the call is left.
        struct ARMED
        {
            ARMED() { s_viewerLayout.testFailRebuild = s_viewerLayout.active; }
            ~ARMED() { s_viewerLayout.testFailRebuild = s_viewerLayout.testFailRepair = false; }
        } armed;

        frame->RecreateToolbars();
    }
    else if( aWhat == "next-rebuild" )
    {
        if( !s_viewerLayout.active || s_viewerLayout.frame != frame )
            return out.dump();

        s_viewerLayout.testFailRebuild = true;
    }
    else if( aWhat == "menubar" )
    {
        frame->ReCreateMenuBar();
    }
    else if( aWhat == "recent" )
    {
        if( !PCBJAM_READ_ONLY::IsReadOnly() )
            return out.dump();

        wxCommandEvent choice( wxEVT_MENU, ID_FILE1 );

        choice.SetEventObject( frame );
        frame->ProcessWindowEvent( choice );
    }
    else if( aWhat == "float" )
    {
        wxAuiManager*  mgr = wxAuiManager::GetManager( frame );
        wxAuiPaneInfo* panel = nullptr;

        for( size_t i = 0; mgr && !panel && i < mgr->GetAllPanes().GetCount(); ++i )
        {
            wxAuiPaneInfo& pane = mgr->GetAllPanes().Item( i );

            if( !chromeSkipsPane( pane ) && pane.window && !pane.IsFloating()
                && !dynamic_cast<ACTION_TOOLBAR*>( pane.window )
                && !dynamic_cast<WX_INFOBAR*>( pane.window ) )
            {
                panel = &pane;
            }
        }

        if( !panel )
            return out.dump();

        const wxString name = panel->name;

        panel->Float().Hide();
        mgr->Update();

        // by name again: the update may have moved the pane records
        const wxAuiPaneInfo& floated = mgr->GetPane( name );

        floating = { { "name", name.ToStdString() },
                     { "paneShown", floated.IsShown() },
                     { "windowShown", floated.window && floated.window->IsShown() },
                     { "frameShown", floated.frame && floated.frame->IsShown() },
                     { "hasFrame", floated.frame != nullptr } };
    }
    else if( aWhat != "probe" )
    {
        return out.dump();
    }

    out = { { "ok", true },
            { "locked", PCBJAM_READ_ONLY::IsReadOnly() },
            { "shown", strip->IsShown() },
            { "stripEnabled", strip->IsEnabled() },
            { "clicks", s_lockedSession.testLinkClicks },
            { "stripsClosed", s_lockedSession.stripsClosed },
            { "layoutActive", s_viewerLayout.active },
            { "canvasOnly", chromeIsHidden( frame ) },
            { "idleRepairs", s_viewerLayout.idleRepairs },
            { "menuBarsHidden", s_lockedSession.menuBarsHidden } };

    if( !floating.is_null() )
        out["floating"] = floating;

    wxHyperlinkCtrl* link = s_lockedSession.testLink;

    // KiCad's own code may have taken the strip's buttons away since
    if( link && strip->IsShown() && strip->GetChildren().Find( link ) )
    {
        const wxPoint at = link->GetScreenPosition();
        const wxSize  size = link->GetSize();

        out["link"] = { { "enabled", link->IsEnabled() }, { "x", at.x }, { "y", at.y },
                        { "w", size.x }, { "h", size.y } };
    }

    return out.dump();
}


// Cross-probe receive (cross-probe 0001): deliver a command another editor tab
// sent ("$SELECT: …", "$NET: …", "$CLEAR") as Kiway mail, the in-process path
// the project-manager build uses. Not ExecuteRemoteCommand alone: upstream's
// socket receiver never handles "$SELECT:" (selection sync only exists as
// MAIL_SELECTION[_FORCE]), so the standalone socket path can't sync
// selections. aForce = KiCad's explicit "Select on PCB/Schematic", which
// applies even when the user turned selection sync off. Queued on the
// serialized collab coroutine (never a bare embind walk of the model), and
// refused while a file open is in flight — the sender replays on our "ready".
static bool kicadCrossProbeExec( std::string aCmd, bool aForce )
{
    if( pcbjam_open::busy() )
        return false;

    KIWAY_PLAYER* frame =
            wxTheApp ? dynamic_cast<KIWAY_PLAYER*>( wxTheApp->GetTopWindow() ) : nullptr;

    if( !frame )
        return false;

    pcbjam_collab::runOnCoroutine( frame,
                                   [frame, aCmd, aForce]()
                                   {
                                       std::string payload = aCmd;
                                       MAIL_T      kind = MAIL_CROSS_PROBE;

                                       if( payload.rfind( "$SELECT:", 0 ) == 0 )
                                           kind = aForce ? MAIL_SELECTION_FORCE : MAIL_SELECTION;

                                       KIWAY_MAIL_EVENT mail( frame->GetFrameType(), kind, payload );
                                       frame->KiwayMailIn( mail );
                                   } );
    return true;
}


// The browser's installed fonts (Local Font Access; web/standalone/src/wasm/local-fonts.ts):
// a JSON array of { id, family, style, path } that replaces the list the font lookup serves
// (wasm/stubs/fontconfig_wasm.cpp). Touches only that list, so it is safe while a chain is
// parked.
extern "C" void pcbjam_local_fonts_set( const char* aJson );

static void kicadSetLocalFonts( std::string aJson )
{
    pcbjam_local_fonts_set( aJson.c_str() );
}

// Test-only (cross-probe 0001 e2e): run a KiCad action by name from the event
// loop, as a menu click would — e.g. "eeschema.EditorControl.selectOnPCB",
// which otherwise lives only in the canvas context menu. Once RunAction returns
// it fires window 'pcbjam:test-action-done' ({ name }), so a spec can wait for
// a synchronous action (zone fill) without calling into wasm while it runs.
static bool kicadTestRunAction( std::string aName )
{
    EDA_BASE_FRAME* frame =
            wxTheApp ? dynamic_cast<EDA_BASE_FRAME*>( wxTheApp->GetTopWindow() ) : nullptr;

    if( !frame || !frame->GetToolManager() )
        return false;

    frame->CallAfter(
            [frame, aName]()
            {
                frame->GetToolManager()->RunAction( aName );

                EM_ASM( {
                    try
                    {
                        window.dispatchEvent( new CustomEvent( 'pcbjam:test-action-done',
                                                               { detail: { name: UTF8ToString( $0 ) } } ) );
                    }
                    catch( e ) { console.error( '[pcbjam] test-action-done listener threw', e ); }
                }, aName.c_str() );
            } );
    return true;
}


// C++ → JS save notification. Called from BOTH fork save chokepoints
// (PCB_EDIT_FRAME::SavePcbFile and SCH_EDIT_FRAME::saveSchematicFile) — one shared
// definition serves the merged image. No-op without a JS listener.
extern "C" void kicadCollabOnSave( const char* aPath )
{
    EM_ASM( {
        if( window.kicadCollab && window.kicadCollab.onSave )
        {
            // A throwing listener must never unwind the wasm frame that called it: under
            // JSPI that rejects the running coroutine's entry (findings P-1).
            try { window.kicadCollab.onSave( UTF8ToString( $0 ) ); }
            catch( e ) { console.error( '[pcbjam collab] onSave listener threw', e ); }
        }
    }, aPath );
}


// Dispatch shims: route each shared JS name to the live editor's implementation.
// The sch path is the fallback arm so a JS call with NO frame up behaves like the
// standalone bundles (the per-editor impls no-op / return empty on a null frame).
static void collabApply( std::string aJson )
{
    pcbEditorActive() ? pcbCollabApply( aJson ) : schCollabApply( aJson );
}

static void collabApplyItems( std::string aJson )
{
    pcbEditorActive() ? pcbCollabApplyItems( aJson ) : schCollabApplyItems( aJson );
}

// Import-from-file panel: interactive placement through the shown editor's
// own placement flow (undo + collab broadcast like a chooser pick).
static std::string placeImportedItem( std::string aSexpr )
{
    return pcbEditorActive() ? pcbPlaceImportedItem( aSexpr ) : schPlaceImportedItem( aSexpr );
}

// Plugin edits (plugins 0023): one local, undoable commit in whichever editor is open.
static std::string pluginEditItems( std::string aJson )
{
    return pcbEditorActive() ? pcbPluginEditItems( aJson ) : schPluginEditItems( aJson );
}

static std::string collabSnapshot()
{
    return pcbEditorActive() ? pcbCollabSnapshot() : schCollabSnapshot();
}

static std::string collabSnapshotItems()
{
    return pcbEditorActive() ? pcbCollabSnapshotItems() : schCollabSnapshotItems();
}

static std::string collabTestMoveFirst( int aDx, int aDy )
{
    return pcbEditorActive() ? pcbCollabTestMoveFirst( aDx, aDy )
                             : schCollabTestMoveFirst( aDx, aDy );
}

static std::string collabGetPos( std::string aId )
{
    return pcbEditorActive() ? pcbCollabGetPos( aId ) : schCollabGetPos( aId );
}

static std::string itemBBox( std::string aId )
{
    return pcbEditorActive() ? pcbItemBBox( aId ) : schItemBBox( aId );
}

// Schematic-only: "[]" while the PCB editor is the active frame.
static std::string sheetSymbols()
{
    return pcbEditorActive() ? std::string( "[]" ) : schSheetSymbols();
}

// Schematic-only: "[]" while the PCB editor is the active frame.
static std::string sheetNets()
{
    return pcbEditorActive() ? std::string( "[]" ) : schSheetNets();
}

static bool collabTestRemoveItem( std::string aId )
{
    return pcbEditorActive() ? pcbCollabTestRemoveItem( aId ) : schCollabTestRemoveItem( aId );
}

static bool collabTestRotateItem( std::string aId, double aDeg )
{
    return pcbEditorActive() ? pcbCollabTestRotateItem( aId, aDeg )
                             : schCollabTestRotateItem( aId, aDeg );
}

static bool collabTestUndo()
{
    return pcbEditorActive() ? pcbCollabTestUndo() : schCollabTestUndo();
}

static int collabTestUndoDepth()
{
    return pcbEditorActive() ? pcbCollabTestUndoDepth() : schCollabTestUndoDepth();
}

// Placed-instance count for a library symbol — meaningful only with a schematic
// frame; every other editor answers 0 ("nothing placed here uses it").
static int libsSymbolUsage( std::string aLib, std::string aName )
{
    return schEditorActive() ? schLibsSymbolUsage( aLib, aName ) : 0;
}

// libs 0019 F2: a remote lib edit INVALIDATES (drop the plugin entry +
// pcbnew's preloaded footprint cache, then re-load that one entry so it is not
// stuck LOADING — see pcbjam_libs::invalidateLibrary) and re-sync an open
// library editor tree. kicadLibsReload stays the "Update from library" entry.
static void libsInvalidate( std::string aKind, std::string aNick )
{
    if( aKind == "footprint" && pcbEditorActive() )
        pcbLibsInvalidatePreloaded( aNick );

    pcbjam_libs::invalidateLibrary( aKind, aNick );
}

// libs 0028 8.3: start the background library-index warm-up. Only arms a wx timer
// (the steps run as timer callbacks), so this never suspends.
extern "C" void pcbjam_lib_index_warmup_start( const char* aKind ) __attribute__(( weak ));

static void libIndexWarmup( std::string aKind )
{
    if( pcbjam_lib_index_warmup_start )
        pcbjam_lib_index_warmup_start( aKind.c_str() );
}

// Full refresh: the preloaded cache must go too, or the re-loaded plugin sits
// under stale parsed copies (libs 0019 F1).
static void libsReload( std::string aKind, std::string aNick )
{
    if( aKind == "footprint" && pcbEditorActive() )
        pcbLibsInvalidatePreloaded( aNick );

    pcbjam_libs::reloadLibrary( aKind, aNick );
}

static int libsTestPreload( std::string aLib )
{
    return pcbEditorActive() ? pcbLibsTestPreload( aLib ) : -1;
}

static std::string libsTestLoadFootprint( std::string aLib, std::string aName )
{
    return pcbEditorActive() ? pcbLibsTestLoadFootprint( aLib, aName ) : "";
}

static std::string libsTestEditorFootprint()
{
    return pcbEditorActive() ? pcbLibsTestEditorFootprint() : "";
}

static bool libsTestEditorLoad( std::string aLib, std::string aName )
{
    return pcbEditorActive() ? pcbLibsTestEditorLoad( aLib, aName ) : false;
}

static bool libsTestEditorAction( std::string aAction, std::string aLib, std::string aName )
{
    return pcbEditorActive() ? pcbLibsTestEditorAction( aAction, aLib, aName ) : false;
}

// Placed-instance count for a library footprint — board frame only (libs 0017 §2d).
static int libsFootprintUsage( std::string aLib, std::string aName )
{
    return pcbEditorActive() ? pcbLibsFootprintUsage( aLib, aName ) : 0;
}

// Update placed instances of the named lib items from the library (libs 0017
// §2c): `aKind` picks the editor — "footprint" needs the board frame,
// "symbol" the schematic frame; a mismatch answers {ok:false}.
static std::string updateFromLibrary( std::string aKind, std::string aLib, std::string aNamesJson )
{
    if( aKind == "footprint" && pcbEditorActive() )
        return pcbUpdateFromLibrary( aLib, aNamesJson );

    if( aKind == "symbol" && schEditorActive() )
        return schUpdateFromLibrary( aLib, aNamesJson );

    return "{\"ok\":false,\"error\":\"no editor for this kind\"}";
}

// Presence shims (collab-presence 0002 pcbnew / 0003 eeschema): route to the live
// editor's implementation, same pattern as the collab bridge shims above.
static void collabPresenceStart()
{
    pcbEditorActive() ? pcbCollabPresenceStart() : schCollabPresenceStart();
}

static void collabSetRemote( std::string aJson )
{
    pcbEditorActive() ? pcbCollabSetRemote( aJson ) : schCollabSetRemote( aJson );
}

static void collabSetRemoteCursors( std::string aJson )
{
    pcbEditorActive() ? pcbCollabSetRemoteCursors( aJson ) : schCollabSetRemoteCursors( aJson );
}

static void collabSetPins( std::string aJson )
{
    pcbEditorActive() ? pcbCollabSetPins( aJson ) : schCollabSetPins( aJson );
}

static void collabSetViewport( double aCx, double aCy )
{
    pcbEditorActive() ? pcbCollabSetViewport( aCx, aCy ) : schCollabSetViewport( aCx, aCy );
}

// Follow-user (collab-presence 0008).
// Test probe (findings P-4): which wx window holds keyboard focus — the wx-side
// `FindFocus()`, not the DOM's activeElement. Keys are delivered there
// (wx wasm app.cpp HandleKeyEvent), so a frame or NULL here means hotkeys are lost.
static std::string kicadTestFocusWindow()
{
    wxWindow* w = wxWindow::FindFocus();

    if( !w )
        return "null";

    return std::string( wxString( w->GetClassInfo()->GetClassName() ).utf8_str().data() )
           + ":" + std::string( w->GetName().utf8_str().data() );
}

static void collabFitViewport( double aCx, double aCy, double aHalfW, double aHalfH )
{
    pcbEditorActive() ? pcbCollabFitViewport( aCx, aCy, aHalfW, aHalfH )
                      : schCollabFitViewport( aCx, aCy, aHalfW, aHalfH );
}

static void collabSetStyle( std::string aJson )
{
    pcbEditorActive() ? pcbCollabSetStyle( aJson ) : schCollabSetStyle( aJson );
}

// Theme switch (comments-ux 0002 F4): BOTH editors, not just the active one —
// a later frame switch (eeschema-switch-nav) must come up already themed.
// Each side no-ops on a null frame.
static void setColorTheme( std::string aTheme )
{
    // A real theme apply rebuilds the menubar/toolbars, which come back
    // SHOWN — re-hide them when the chrome is supposed to be hidden
    // (read-only viewer / mobile canvas-only). Installed here, not in
    // pcbjam_theme.h, because the chrome snapshot is merged-image state.
    pcbjam_theme::g_afterThemeApplied = []() {
        if( s_chromeSnap.valid )
        {
            kicadSetChrome( false );
        }
        else if( s_viewerLayout.active && s_viewerLayout.frame == viewerLayoutFrame() )
        {
            // fork-on-edit: the panes come back shown too; the rebuild hook has
            // already put the toolbars back by now.
            ++s_viewerLayout.themeApplies;

            const std::string undone = viewerLayoutFaultWords( s_viewerLayout.frame );

            if( !undone.empty() )
                ++s_viewerLayout.themeUndone;

            viewerLayoutRepair( undone );
        }
    };

    pcbSetColorTheme( aTheme );
    schSetColorTheme( aTheme );
}

// The chrome flag is process-global — one call suffices.
static void setDarkChrome( bool aDark )
{
    pcbSetDarkChrome( aDark );
}

static std::string collabTestListItems( int aCount )
{
    return pcbEditorActive() ? pcbCollabTestListItems( aCount ) : schCollabTestListItems( aCount );
}

static std::string collabTestDemoSet()
{
    return pcbEditorActive() ? pcbCollabTestDemoSet() : schCollabTestDemoSet();
}

static std::string collabGetViewport()
{
    return pcbEditorActive() ? pcbCollabGetViewport() : schCollabGetViewport();
}

/**
 * overlay-system 0002 M2: every ACTION_TOOLBAR tool in every top-level
 * window as [{toolbar, toolId, action}] JSON. `toolbar` is the toolbar's
 * pointer as a decimal string — the `parentId` of its tools in
 * wxElementRegistry, whose entries carry `userId` = toolId — so the page can
 * resolve `tool:<action name>` to a rendered button. Frame-agnostic: covers
 * the schematic/PCB editors and any other open frame.
 */
static void collectToolbarActions( wxWindow* aWindow, nlohmann::json& aOut )
{
    if( auto* toolbar = dynamic_cast<ACTION_TOOLBAR*>( aWindow ) )
    {
        const std::string id =
                std::to_string( reinterpret_cast<uintptr_t>( static_cast<wxWindow*>( toolbar ) ) );

        for( const auto& [toolId, action] : toolbar->GetToolActions() )
        {
            if( action )
                aOut.push_back( { { "toolbar", id }, { "toolId", toolId }, { "action", action->GetName() } } );
        }
    }

    for( wxWindow* child : aWindow->GetChildren() )
        collectToolbarActions( child, aOut );
}

static std::string toolbarActions()
{
    nlohmann::json out = nlohmann::json::array();

    for( wxWindow* top : wxTopLevelWindows )
        collectToolbarActions( top, out );

    return out.dump();
}

static std::string collabGetSelection()
{
    return pcbEditorActive() ? pcbCollabGetSelection() : schCollabGetSelection();
}

static std::string collabGetSelectionFull()
{
    return pcbEditorActive() ? pcbCollabGetSelectionFull() : schCollabGetSelectionFull();
}

static std::string collabTestGetCrossMapped()
{
    return pcbEditorActive() ? pcbCollabTestGetCrossMapped() : schCollabTestGetCrossMapped();
}

static std::string collabTestSelectComponent()
{
    return pcbEditorActive() ? pcbCollabTestSelectComponent() : schCollabTestSelectComponent();
}

static bool collabTestSelectByUuid( std::string aUuid )
{
    return pcbEditorActive() ? pcbCollabTestSelectByUuid( aUuid )
                             : schCollabTestSelectByUuid( aUuid );
}

static void collabReleaseSelection( std::string aUuidsJson, std::string aHolder )
{
    pcbEditorActive() ? pcbCollabReleaseSelection( aUuidsJson, aHolder )
                      : schCollabReleaseSelection( aUuidsJson, aHolder );
}

// Board shapes exist for the PCB editor only; the schematic side answers like any other refusal.
static std::string pluginBoardGeometry( std::string aOptionsJson, std::string aCursorJson, double aBudgetMs,
                                        int aMaxChars )
{
    return pcbEditorActive() ? pcbPluginBoardGeometry( aOptionsJson, aCursorJson, aBudgetMs, aMaxChars )
                             : std::string( "{\"ok\":false,\"error\":\"NOT_PCB\"}\n" );
}

static int pluginBoardGeometryVersion()
{
    return 1;
}

static int pluginSelectVersion()
{
    return 1;
}

static std::string pluginSelectItems( std::string aUuidsJson )
{
    return pcbEditorActive() ? pcbPluginSelectItems( aUuidsJson ) : schPluginSelectItems( aUuidsJson );
}

static std::string pluginHighlight( std::string aJson )
{
    return pcbEditorActive() ? pcbPluginHighlight( aJson ) : schPluginHighlight( aJson );
}

static std::string collabTestGetLocked()
{
    return pcbEditorActive() ? pcbCollabTestGetLocked() : schCollabTestGetLocked();
}

static std::string collabTestSelectFirst()
{
    return pcbEditorActive() ? pcbCollabTestSelectFirst() : schCollabTestSelectFirst();
}

static bool collabTestClearSelection()
{
    return pcbEditorActive() ? pcbCollabTestClearSelection() : schCollabTestClearSelection();
}


static bool kicadCollabBusyProbe()
{
    return pcbjam_collab::applyBusy() || !pcbjam_collab::applyQueue().empty();
}

EMSCRIPTEN_BINDINGS(kicad_editor) {
    // Apply-queue idle probe (drift-trio finding #10b): a scratch save taken
    // while a collab apply is in flight (queued, or suspended mid-commit)
    // would serialize a half-mutated model — the JS side must defer scratch
    // saves until this reads false.
    function("kicadCollabBusy", &kicadCollabBusyProbe);
    // Programmatic file open (preferred over UI automation from the web app).
    function("kicadOpenFile", &kicadOpenFile PCBJAM_PARKER_POLICY);
    function("kicadOpenFileBusy", &kicadOpenFileBusy);
    function("kicadCollabTestApplyQueueState", &pcbjam_collab::applyQueueStateJson);
    function("kicadTestFocusWindow", &kicadTestFocusWindow);
    function("kicadTestSetOpenPark", &kicadTestSetOpenPark);
    function("kicadTestArmTimerPark", &kicadTestArmTimerPark);
    function("kicadTestTimerParkState", &kicadTestTimerParkState);

    // Canvas-only mobile mode (features/mobile).
    function("kicadSetChrome", &kicadSetChrome);

    // Read-only viewer lock (read-only-viewer).
    function("kicadSetReadOnly", &kicadSetReadOnly);
    function("kicadSetViewerLayout", &kicadSetViewerLayout);
    function("kicadViewerLayoutState", &kicadViewerLayoutState);
    function("kicadSetDockRoom", &kicadSetDockRoom);
    function("kicadDockRoomState", &kicadDockRoomState);
    function("kicadDockRoomTestOuterPane", &kicadDockRoomTestOuterPane);
    function("kicadToolbarOverflowState", &kicadToolbarOverflowState);
    function("kicadViewerLayoutVersion", &kicadViewerLayoutVersion);
    function("kicadViewerLayoutTest", &kicadViewerLayoutTest);

    // Cross-tab cross-probing (cross-probe 0001).
    function("kicadCrossProbeExec", &kicadCrossProbeExec);
    function("kicadTestRunAction", &kicadTestRunAction);

    // Installed fonts (Local Font Access).
    function("kicadSetLocalFonts", &kicadSetLocalFonts);

    // Yjs collaborative bridge entry points — same JS contract as the standalone
    // bundles, dispatched on the active editor frame.
    function("kicadCollabApply", &collabApply);
    function("kicadCollabSnapshot", &collabSnapshot);
    function("kicadCollabApplyItems", &collabApplyItems);
    function("kicadPlaceImportedItem", &placeImportedItem);
    function("kicadPluginPlacementVersion", &pcbjam_plugin_placement::version);
    function("kicadImportedItemStatus", &pcbjam_plugin_placement::status);
    function("kicadCancelImportedItem", &pcbjam_plugin_placement::cancel);
    function("kicadPluginEditItems", &pluginEditItems);
    function("kicadPluginEditStatus", &pcbjam_plugin_edit::status);
    function("kicadCancelPluginEdit", &pcbjam_plugin_edit::cancel);
    function("kicadPluginEditVersion", &pcbjam_plugin_edit::version);
    function("kicadCollabSnapshotItems", &collabSnapshotItems);
    function("kicadCollabTestMoveFirst", &collabTestMoveFirst);
    function("kicadCollabGetPos", &collabGetPos);
    // ysync-review repro hooks (shared names; per-editor-only hooks — pad size,
    // endpoint, field text — flow from the per-editor blocks unchanged).
    function("kicadCollabTestRemoveItem", &collabTestRemoveItem);
    function("kicadCollabTestRotateItem", &collabTestRotateItem);
    // Collab-aware undo (ysync miss 09).
    function("kicadCollabTestUndo", &collabTestUndo);
    function("kicadCollabTestUndoDepth", &collabTestUndoDepth);
    // Presence (collab-presence 0002/0003) + comment pins/panning (0005).
    function("kicadCollabPresenceStart", &collabPresenceStart);
    function("kicadCollabSetRemote", &collabSetRemote);
    function("kicadCollabSetRemoteCursors", &collabSetRemoteCursors);
    function("kicadCollabSetPins", &collabSetPins);
    function("kicadCollabSetViewport", &collabSetViewport);
    // Live color-theme switch (comments-ux 0002 F4).
    function("kicadSetColorTheme", &setColorTheme);
    function("kicadSetDarkChrome", &setDarkChrome);
    // Follow-user (collab-presence 0008).
    function("kicadCollabFitViewport", &collabFitViewport);
    function("kicadCollabSetStyle", &collabSetStyle);
    function("kicadCollabTestListItems", &collabTestListItems);
    function("kicadCollabTestDemoSet", &collabTestDemoSet);
    function("kicadCollabGetViewport", &collabGetViewport);
    function("kicadCollabGetSelection", &collabGetSelection);
    // Guide overlay (overlay-system 0002 M2): toolbar tool id → action name.
    function("kicadToolbarActions", &toolbarActions);
    function("kicadItemBBox", &itemBBox);
    function("kicadSheetSymbols", &sheetSymbols);
    function("kicadSheetNets", &sheetNets);
    // Cross-app selection (collab-presence 0006).
    function("kicadCollabGetSelectionFull", &collabGetSelectionFull);
    function("kicadCollabTestGetCrossMapped", &collabTestGetCrossMapped);
    function("kicadCollabTestSelectComponent", &collabTestSelectComponent);
    function("kicadCollabTestSelectByUuid", &collabTestSelectByUuid);
    // Selection soft-locks (collab-presence 0007).
    function("kicadCollabReleaseSelection", &collabReleaseSelection);
    function("kicadPluginSelectItems", &pluginSelectItems);
    function("kicadPluginHighlight", &pluginHighlight);
    function("kicadPluginSelectVersion", &pluginSelectVersion);
    function("kicadPluginBoardGeometry", &pluginBoardGeometry);
    function("kicadPluginBoardGeometryVersion", &pluginBoardGeometryVersion);
    function("kicadCollabTestGetLocked", &collabTestGetLocked);
    function("kicadCollabTestSelectFirst", &collabTestSelectFirst);
    function("kicadCollabTestClearSelection", &collabTestClearSelection);
    // Library reload after a remote (synced) lib edit — r2-idb-sync realtime.
    function("kicadLibsReload", &libsReload PCBJAM_PARKER_POLICY);
    // Cheap invalidation for remote edits (libs 0019 F2) + smoke probes.
    function("kicadLibsInvalidate", &libsInvalidate PCBJAM_PARKER_POLICY);
    function("kicadLibIndexWarmup", &libIndexWarmup PCBJAM_PARKER_POLICY);
    function("kicadLibsTestPreload", &libsTestPreload PCBJAM_PARKER_POLICY);
    function("kicadLibsTestLoadFootprint", &libsTestLoadFootprint PCBJAM_PARKER_POLICY);
    function("kicadLibsTestEditorFootprint", &libsTestEditorFootprint);
    function("kicadLibsTestEditorLoad", &libsTestEditorLoad);
    function("kicadLibsTestEditorAction", &libsTestEditorAction);
    // Runtime lib-table row insert + load (a new team library appeared
    // mid-session; the lib set is otherwise frozen at boot).
    function("kicadLibsAddEntry", &pcbjam_libs::addLibraryEntry PCBJAM_PARKER_POLICY);
    // Placed-instance count for a library symbol (schematic sessions only —
    // 0 from any other frame; drives the "symbol you are using was updated"
    // toast after a remote lib edit).
    function("kicadLibsSymbolUsage", &libsSymbolUsage);
    // Placed-footprint usage + update-from-library (libs 0017 §2c/2d).
    function("kicadLibsFootprintUsage", &libsFootprintUsage);
    function("kicadUpdateFromLibrary", &updateFromLibrary);
}

#endif // __EMSCRIPTEN__
