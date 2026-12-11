/*
 * Embind bindings for KiCad eeschema WASM.
 *
 * Picked up automatically by scripts/kicad/build-kicad-target.sh when building
 * the eeschema app (it compiles wasm/bindings/<app>_embind.cpp if present).
 */

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#include <emscripten/bind.h>
#include <kiway_player.h>
#include <kiway.h>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <vector>
#include <wx/app.h>
#include <wx/filename.h>
#include <wx/string.h>
#include <wx/window.h>
#include <nlohmann/json.hpp>
#include <kiid.h>
#include <layer_ids.h>
#include <pcbjam_read_only.h>
#include <project.h>
#include <project/project_file.h>
#include <project/net_settings.h>
#include <project/component_class_settings.h>
#include <erc/erc_settings.h>
#include <schematic_settings.h>
#include <settings/settings_manager.h>
#include <schematic.h>
#include <sch_edit_frame.h>
#include <symbol_edit_frame.h>
#include <sch_io/kicad_sexpr/sch_io_kicad_sexpr.h>
#include <sch_sheet.h>
#include <sch_group.h>
#include <sch_file_versions.h>
#include <page_info.h>
#include <title_block.h>
#include <richio.h>
#include <lib_symbol.h>
#include <libraries/symbol_library_adapter.h>
#include <project_sch.h>
#include <tools/sch_selection.h>
#include <tools/sch_selection_tool.h>
#include <sch_commit.h>
#include <sch_draw_panel.h>
#include <geometry/eda_angle.h>
#include <math/util.h>
#include <tool/tool_manager.h>
#include <view/view.h>
#include <view/view_overlay.h>
#include <chrono>
#include <wx/event.h>
#include <sch_item.h>
#include <sch_line.h>
#include <sch_junction.h>
#include <sch_no_connect.h>
#include <sch_text.h>
#include <sch_label.h>
#include <sch_symbol.h>
#include <sch_pin.h>
#include <connection_graph.h>
#include <string_utils.h>
#include <sch_field.h>
#include <sch_shape.h>
#include <sch_marker.h>
#include <eda_shape.h>
#include <stroke_params.h>
#include <sch_screen.h>
#include <sch_sheet_path.h>
#include <schematic_settings.h>
#include <tool/actions.h>
#include <tools/sch_actions.h>
#include <tool/coroutine.h>
#include <pcbjam_remote_lock.h>
#include "collab_common.h"
#include "embedded_sync.h"
#include "open_gate.h"
#include "plugin_placement.h"
#include "plugin_edits.h"
#include "collab_presence_core.h"
#include "collab_presence_style.h"
#include "pcbjam_theme.h"
#include "pcbjam_libs_reload.h"
#include "pcbjam_async_policy.h"
#include "part_copy_symbol.h"
#include "part_agent_symbol.h"
#include "sim_symbols.h"
#include "sim_netlist.h"
#include "sim_places.h"
#include "host_toolbar_button.h"
#include <algorithm>
#include <cstring>
#include <typeinfo>

using namespace emscripten;
using json = nlohmann::json;

// Programmatically open a project file (schematic) in the running editor frame,
// without UI automation. Mirrors single_top.cpp's MacOpenFile path: the editor
// frame is the app's top window and is a KIWAY_PLAYER. Returns the result of
// OpenProjectFiles, or false if no frame is available — letting the JS caller
// fall back to driving File→Open.
//
// KICAD_MERGED_EMBIND (kicad_editor, editor-unification Part 2): pcbnew_embind.cpp
// defines the identical function and registers the same JS names — in the merged image
// the frame-agnostic duplicates (this + kicadCollabOnSave) and the shared-name
// registrations live once in kicad_editor_embind.cpp, which dispatches the per-editor
// entries (renamed schCollab*/pcbCollab* below; JS-facing names are unchanged).
#ifndef KICAD_MERGED_EMBIND
bool kicadOpenFile( std::string path )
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
bool kicadOpenFileBusy()
{
    return pcbjam_open::busy();
}

// The kicad fork's progress reporters ask this before they yield or update their
// dialog (same definition as kicad_editor_embind.cpp, which the merged image uses).
extern "C" int pcbjam_progress_may_yield()
{
    return pcbjam_open::busy() ? 0 : 1;
}

// Test-only (collab-load-fuzz): arm the deterministic open parks.
void kicadTestSetOpenPark( int aMs )
{
    pcbjam_open::testParkMs() = aMs;
}

// Read-only viewer lock (read-only-viewer): flips the process-global
// PCBJAM_READ_ONLY flag consumed by TOOL_MANAGER (view-only action allowlist)
// and the selection tools (nothing selectable), and mirrors it onto the
// project so the setup dialogs grey out. Returns false until the editor frame
// exists so JS polls; the shell fails CLOSED if it never applies.
bool kicadSetReadOnly( bool aReadOnly )
{
    KIWAY_PLAYER* frame =
            wxTheApp ? dynamic_cast<KIWAY_PLAYER*>( wxTheApp->GetTopWindow() ) : nullptr;

    if( !frame )
        return false;

    PCBJAM_READ_ONLY::Set( aReadOnly );
    frame->Prj().SetReadOnly( aReadOnly );
    return true;
}
#endif // !KICAD_MERGED_EMBIND

// ───────────────────────────── Yjs collaborative bridge ─────────────────────────────
//
// eeschema's half of the unified bridge contract (features/yjs-bridge/0001, 0003).
// Unlike pl_editor it needs NO kicad-fork change: SCH_ITEM already carries a stable
// KIID, and eeschema has native change machinery, so the adapter is a thin re-use:
//   ChangeSource (emit) = a SCHEMATIC_LISTENER subclass (SCH_COMMIT::Push fires it)
//   apply              = SCH_COMMIT Modify/Remove + Push (drives connectivity recompute)
// The generic JS reconciler / transport / WasmTool wiring are reused unchanged.
//
// Scope of this first commit (0003 §"first PoC"): position-level sync of existing
// items — changed (move/edit) and removed. Decomposed field coverage via reflection,
// constructing arbitrary new item types on `added`, and symbol-instance / multi-sheet
// scoping are deferred (see TODOs). Items are resolved by globally-unique uuid, so
// changed/removed already work across the whole hierarchy without sheet scoping.
namespace {

// Guard so SCH_COMMIT::Push's listener callbacks during apply() aren't re-emitted.
bool s_applyingRemote = false;

using pcbjam_collab::toUtf8;

SCH_EDIT_FRAME* schFrame()
{
    return wxTheApp ? dynamic_cast<SCH_EDIT_FRAME*>( wxTheApp->GetTopWindow() ) : nullptr;
}

// The screen of the sheet the editor is currently showing. Per-sheet collab keys a room
// to each .kicad_sch, so the snapshot/diff that feeds a room must cover ONLY this screen,
// never the whole Hierarchy(). GetCurrentSheet().LastScreen() is the active sheet's screen
// (GetScreen() tracks the same screen and is the fallback before a sheet path exists).
SCH_SCREEN* currentScreen( SCH_EDIT_FRAME* aFrame )
{
    if( !aFrame )
        return nullptr;

    if( SCH_SCREEN* screen = aFrame->GetCurrentSheet().LastScreen() )
        return screen;

    return aFrame->GetScreen();
}

json itemToJson( SCH_ITEM* aItem )
{
    VECTOR2I p = aItem->GetPosition();
    json     j = {
        { "id", toUtf8( aItem->m_Uuid.AsString() ) },
        { "type", toUtf8( aItem->GetClass() ) },
        { "x", p.x },   // internal units; integral, so no quantization needed
        { "y", p.y },
    };

    // Per-type fields needed to reconstruct the item on `added` (0003 converters).
    // Hand-mapped for the wire-editing types; other types sync position-only (move) and
    // are skipped on `added` (logged) until their converters are added.
    if( aItem->Type() == SCH_LINE_T )
    {
        auto* line = static_cast<SCH_LINE*>( aItem );
        j["sx"]    = line->GetStartPoint().x;
        j["sy"]    = line->GetStartPoint().y;
        j["ex"]    = line->GetEndPoint().x;
        j["ey"]    = line->GetEndPoint().y;
        j["layer"] = (int) line->GetLayer();
    }

    if( EDA_TEXT* txt = dynamic_cast<EDA_TEXT*>( aItem ) )
        j["text"] = toUtf8( txt->GetText() );

    if( SCH_LABEL_BASE* lbl = dynamic_cast<SCH_LABEL_BASE*>( aItem ) )
        j["shape"] = (int) lbl->GetShape();

    // Graphic shapes (circle / rectangle / arc / line / bezier): geometry is start/end plus,
    // for an arc, the center, and for a bezier the two control points. Stroke + fill complete it.
    if( aItem->Type() == SCH_SHAPE_T )
    {
        auto* shp   = static_cast<SCH_SHAPE*>( aItem );
        j["stype"]  = (int) shp->GetShape();          // SHAPE_T
        j["sx"]     = shp->GetStart().x;
        j["sy"]     = shp->GetStart().y;
        j["ex"]     = shp->GetEnd().x;
        j["ey"]     = shp->GetEnd().y;
        j["layer"]  = (int) shp->GetLayer();
        j["width"]  = shp->GetStroke().GetWidth();
        j["fill"]   = (int) shp->GetFillMode();

        if( shp->GetShape() == SHAPE_T::ARC )
        {
            VECTOR2I c = shp->GetCenter();
            j["cx"]    = c.x;
            j["cy"]    = c.y;
        }
        else if( shp->GetShape() == SHAPE_T::BEZIER )
        {
            j["c1x"] = shp->GetBezierC1().x;
            j["c1y"] = shp->GetBezierC1().y;
            j["c2x"] = shp->GetBezierC2().x;
            j["c2y"] = shp->GetBezierC2().y;
        }
    }

    return j;
}

// Construct a new SCH_ITEM from a delta item (for `added`), with the delta's uuid
// (m_Uuid is const → const_cast, exactly as the s-expr parser does). Returns nullptr for
// types without a converter yet.
SCH_ITEM* makeItem( const json& j )
{
    std::string type = j.value( "type", "" );
    SCH_ITEM*   item = nullptr;

    if( type == "SCH_LINE" )
    {
        int   layer = j.value( "layer", (int) LAYER_NOTES );
        auto* line  = new SCH_LINE( VECTOR2I( j.value( "sx", 0 ), j.value( "sy", 0 ) ), layer );
        line->SetEndPoint( VECTOR2I( j.value( "ex", 0 ), j.value( "ey", 0 ) ) );
        item = line;
    }
    else if( type == "SCH_JUNCTION" )
    {
        item = new SCH_JUNCTION( VECTOR2I( j.value( "x", 0 ), j.value( "y", 0 ) ) );
    }
    else if( type == "SCH_NO_CONNECT" )
    {
        item = new SCH_NO_CONNECT( VECTOR2I( j.value( "x", 0 ), j.value( "y", 0 ) ) );
    }
    else if( type == "SCH_TEXT" )
    {
        auto* txt = new SCH_TEXT( VECTOR2I( j.value( "x", 0 ), j.value( "y", 0 ) ),
                                  wxString::FromUTF8( j.value( "text", "" ).c_str() ) );

        // Mirror the interactive text tool (sch_drawing_tools.cpp createNewText): parent the
        // item to the schematic and apply the project's default text size, so a remotely-added
        // text resolves variables / renders identically to a locally-placed one.
        if( SCH_EDIT_FRAME* fr = schFrame() )
        {
            txt->SetParent( &fr->Schematic() );
            int sz = fr->Schematic().Settings().m_DefaultTextSize;
            txt->SetTextSize( VECTOR2I( sz, sz ) );
        }

        item = txt;
    }
    else if( type == "SCH_LABEL" || type == "SCH_GLOBALLABEL" || type == "SCH_HIERLABEL" )
    {
        VECTOR2I pos( j.value( "x", 0 ), j.value( "y", 0 ) );
        wxString text = wxString::FromUTF8( j.value( "text", "" ).c_str() );

        SCH_LABEL_BASE* lbl = ( type == "SCH_LABEL" )         ? (SCH_LABEL_BASE*) new SCH_LABEL( pos, text )
                              : ( type == "SCH_GLOBALLABEL" ) ? (SCH_LABEL_BASE*) new SCH_GLOBALLABEL( pos, text )
                                                             : (SCH_LABEL_BASE*) new SCH_HIERLABEL( pos, text );

        if( j.contains( "shape" ) )
            lbl->SetShape( (LABEL_FLAG_SHAPE) j["shape"].get<int>() );

        item = lbl;
    }
    else if( type == "SCH_SHAPE" )
    {
        // Reconstruct from the geometry itemToJson emits. Committing a *new* SCH_SHAPE used to
        // trap in SCH_COMMIT::Push's CHT_ADD path under the retired asyncify runtime because
        // doApply ran off the coroutine context; doApply runs inside a COROUTINE
        // (kicadCollabApply), serialized with local edits, exactly as a native draw does.
        // (0006/0007.)  NB FILL_T::NO_FILL == 1, not 0.
        SHAPE_T st    = (SHAPE_T) j.value( "stype", (int) SHAPE_T::RECTANGLE );
        int     layer = j.value( "layer", (int) LAYER_NOTES );
        int     width = j.value( "width", 0 );
        FILL_T  fill  = (FILL_T) j.value( "fill", (int) FILL_T::NO_FILL );

        auto* shp = new SCH_SHAPE( st, (SCH_LAYER_ID) layer, width, fill );

        // Rectangle: two corners. Circle: start = center, end = a point on the radius. Both are
        // fully defined by start+end (what itemToJson emits via GetStart()/GetEnd()).
        shp->SetStart( VECTOR2I( j.value( "sx", 0 ), j.value( "sy", 0 ) ) );
        shp->SetEnd( VECTOR2I( j.value( "ex", 0 ), j.value( "ey", 0 ) ) );

        if( st == SHAPE_T::ARC && j.contains( "cx" ) )
        {
            shp->SetCenterX( j["cx"].get<int>() );
            shp->SetCenterY( j["cy"].get<int>() );
        }
        else if( st == SHAPE_T::BEZIER )
        {
            if( j.contains( "c1x" ) )
                shp->SetBezierC1( VECTOR2I( j["c1x"].get<int>(), j["c1y"].get<int>() ) );
            if( j.contains( "c2x" ) )
                shp->SetBezierC2( VECTOR2I( j["c2x"].get<int>(), j["c2y"].get<int>() ) );
        }

        if( SCH_EDIT_FRAME* fr = schFrame() )
            shp->SetParent( &fr->Schematic() );

        item = shp;
    }
    // SCH_SYMBOL `added` is still deferred (needs the s-expr clipboard-blob emit + LoadContent
    // reconstruction; symbol PLACEMENT is also natively blocked until symbol libraries are
    // bundled — see features/yjs-bridge tasks). Symbol move/position already syncs via `changed`.

    if( item )
        const_cast<KIID&>( item->m_Uuid ) = KIID( wxString::FromUTF8( j.value( "id", "" ).c_str() ) );

    return item;
}

// Current model of the ACTIVE screen as an array of item json. One collab room == one
// .kicad_sch screen, so we never fold in the rest of the hierarchy (uuids are unique
// within a screen, so no cross-sheet dedup is needed).
json snapshotItems( SCH_EDIT_FRAME* aFrame )
{
    json arr = json::array();

    if( SCH_SCREEN* screen = currentScreen( aFrame ) )
    {
        for( SCH_ITEM* item : screen->Items() )
            arr.push_back( itemToJson( item ) );
    }

    return arr;
}

// Wire emitters (legacy scalar delta + v2 items): shared, collab_common.h.
using pcbjam_collab::emitDelta;
using pcbjam_collab::emitItemsWire;

// Notify the standalone that the editor switched to a different sheet — a different
// .kicad_sch == a different collab room (ysync subschemas). The path is the active
// screen's load path: the same absolute MEMFS form kicadCollabOnSave emits, so the JS
// side strips the project prefix the same way (relativeProjectPath). No-op without a
// JS listener.
void emitSheetChanged()
{
    SCH_SCREEN* screen = currentScreen( schFrame() );

    if( !screen )
        return;

    std::string s = toUtf8( screen->GetFileName() );
    EM_ASM( {
        if( window.kicadCollab && window.kicadCollab.onSheetChanged )
        {
            // A throwing listener must never unwind the wasm frame that called it: under
            // JSPI that rejects the running coroutine's entry (findings P-1).
            try { window.kicadCollab.onSheetChanged( UTF8ToString( $0 ) ); }
            catch( e ) { console.error( '[pcbjam collab] onSheetChanged listener threw', e ); }
        }
    }, s.c_str() );
}

// v2 items wire for a sheet that is NOT the shown one (a cross-sheet commit — see
// g_dirty). Same envelope as onItems plus the owning screen's load path, in the same
// absolute MEMFS form onSheetChanged uses; the standalone writes it into that sheet's
// room doc. Without a listener the batch is dropped — never folded into the shown room.
void emitSheetItems( SCH_SCREEN* aScreen, const json& aWire )
{
    std::string path = toUtf8( aScreen->GetFileName() );
    std::string s = aWire.dump();
    EM_ASM( {
        if( window.kicadCollab && window.kicadCollab.onSheetItems )
        {
            // A throwing listener must never unwind the wasm frame that called it: under
            // JSPI that rejects the running coroutine's entry (findings P-1).
            try { window.kicadCollab.onSheetItems( UTF8ToString( $0 ), UTF8ToString( $1 ) ); }
            catch( e ) { console.error( '[pcbjam collab] onSheetItems listener threw', e ); }
        }
    }, path.c_str(), s.c_str() );
}

// ───────────────────────── sheet navigator bridge (sheet-panel) ─────────────────────────
//
// The React stand-in for the docked wx HIERARCHY_PANE that kicadSetChrome(false)
// hides: kicadSheetsGetTree() returns the loaded hierarchy (every SCH_SHEET_PATH
// instance — a sheet file placed twice is two rows, like the wx pane) plus the
// current path; kicadSheetsEnter(path) navigates. Same shape as pcbnew's layer
// bridge: validate synchronously, apply on the frame's coroutine, then push the
// fresh state to window.kicadCollab.onSheetsState so the panel is event-driven.
// Rows are page-number ordered (the wx pane's order); `parent` is the KIID path
// of the enclosing instance ("" for the root) so JS can rebuild the tree.
json sheetsStateJson( SCH_EDIT_FRAME* aFrame )
{
    SCH_SHEET_LIST list = aFrame->Schematic().Hierarchy();
    list.SortByPageNumbers( /* aUpdateVirtualPageNums */ false );

    json sheets = json::array();

    for( const SCH_SHEET_PATH& path : list )
    {
        SCH_SHEET_PATH parent = path;

        if( parent.size() > 1 )
            parent.pop_back();

        SCH_SCREEN* screen = path.LastScreen();
        SCH_SHEET*  sheet = path.Last();
        wxString    name = sheet ? sheet->GetName() : wxString();

        // The root sheet carries no Sheetname — show its file like the wx pane does.
        if( name.IsEmpty() && screen )
            name = wxFileName( screen->GetFileName() ).GetName();

        sheets.push_back( {
                { "path", toUtf8( path.PathAsString() ) },
                { "parent", path.size() > 1 ? toUtf8( parent.PathAsString() ) : std::string() },
                { "name", toUtf8( name ) },
                { "file", screen ? toUtf8( screen->GetFileName() ) : std::string() },
                { "page", toUtf8( path.GetPageNumber() ) },
                { "depth", static_cast<int>( path.size() ) - 1 },
        } );
    }

    return { { "current", toUtf8( aFrame->GetCurrentSheet().PathAsString() ) },
             { "sheets", sheets } };
}

void emitSheetsState( SCH_EDIT_FRAME* aFrame )
{
    if( !aFrame )
        return;

    std::string s = sheetsStateJson( aFrame ).dump();
    EM_ASM( {
        if( window.kicadCollab && window.kicadCollab.onSheetsState )
        {
            // Never let a throwing listener unwind the wasm frame (findings P-1).
            try { window.kicadCollab.onSheetsState( UTF8ToString( $0 ) ); }
            catch( e ) { console.error( '[pcbjam sheets] onSheetsState listener threw', e ); }
        }
    }, s.c_str() );
}

// Serialize one live schematic item to its native s-expr via a one-item
// SCH_SELECTION through SCH_IO_KICAD_SEXPR::Format. For a symbol the output also
// carries its (lib_symbols …) definition (that prelude is emitted for any symbol
// in the selection, independent of aForClipboard).
//
// aForClipboard MUST be false. Clipboard mode is a LOSSY, paste-oriented dialect:
// it rewrites `(instances (project … (path …)))` relative to aRelativePath — so a
// symbol on the current sheet collapses to `(path "")` — takes the REFERENCE field
// from the per-sheet instance instead of the ordinal one, and keeps orphaned
// instance data (sch_io_kicad_sexpr.cpp saveSymbol: ~758-766, ~791-806, ~903).
// The Y.Doc is the source of truth for the FILE, so a wire blob must be byte-equal
// to that item's subtree in a full file save; clipboard form would silently strip
// every symbol's sheet path and unit/reference on materialize.
//
// aRelativePath is still required (Format wxCHECKs it non-null) but is unread on
// the aForClipboard=false path.
//
// aScreen: the screen that OWNS the item (the (lib_symbols …) prelude is read from
// the selection's screen); null = the shown one.
std::string itemBlob( SCH_EDIT_FRAME* aFrame, SCH_ITEM* aItem, SCH_SCREEN* aScreen = nullptr )
{
    SCH_SELECTION sel;
    sel.SetScreen( aScreen ? aScreen : aFrame->GetScreen() );
    sel.Add( aItem );

    STRING_FORMATTER   fmt;
    SCH_IO_KICAD_SEXPR plugin;
    plugin.Format( &sel, &aFrame->GetCurrentSheet(), aFrame->Schematic(), &fmt,
                   /*aForClipboard*/ false );
    return fmt.GetString();
}

// ── Emit via post-settle snapshot diff ───────────────────────────────────────────────────
//
// A local edit is a single SCH_COMMIT::Push that fires OnItemsAdded/Removed/Changed
// synchronously and THEN runs RecalculateConnections (sch_commit.cpp ~402-430). So the native
// listener only ever sees the *pre-cleanup* (raw) geometry, while the connectivity cleanup
// that follows — merging collinear wires, dropping redundant junctions, splitting at new
// crossings — is never reported. Broadcasting those raw per-category lists made the peer
// reconstruct the edit from the raw state and run ITS OWN cleanup, over a different "dirty"
// scope, so on a big connected drag the two peers cleaned up differently and the peer lost
// segments/junctions.
//
// Instead, treat the listener purely as a "something changed" trigger and broadcast a DIFF of
// the full model taken AFTER the edit settles — a CallAfter, which runs once Push (cleanup
// included) has fully returned. That captures tab A's FINAL, already-clean geometry; the peer
// applies it and re-cleaning already-clean geometry is idempotent, so the two converge. (This
// mirrors pl_editor's snapshot-differ.) g_baseline is the last-broadcast state.

// Diff baseline of the ACTIVE screen only (per-sheet collab room scope), keyed by uuid.
std::map<std::string, json> snapshotByUuid( SCH_EDIT_FRAME* aFrame )
{
    std::map<std::string, json> m;

    if( SCH_SCREEN* screen = currentScreen( aFrame ) )
    {
        for( SCH_ITEM* item : screen->Items() )
        {
            // ERC markers are screen items but not document content: the file
            // writer never saves them and the selection writer cannot format
            // one (empty blob → the JS side skips the entry with a warning).
            // Keep them out of the collab model entirely.
            if( item->Type() == SCH_MARKER_T )
                continue;

            m[toUtf8( item->m_Uuid.AsString() )] = itemToJson( item );
        }
    }

    return m;
}

std::map<std::string, json> g_baseline;
bool                        g_flushScheduled = false;

// Roots the listener saw change since the last flush (uuids, captured at callback
// time — removed items may be freed before the flush runs). The scalar snapshot
// diff is a LOSSY projection: rotations/mirrors (anchor unchanged), field text
// edits (the commit stages the SCH_FIELD, which is not a screen item), stroke
// properties etc. never move it (bug 04). Dirty roots emit their v2 blob
// unconditionally; the apply is an idempotent upsert and the TS layer drops
// no-op bodies, so a false positive costs one local serialization.
//
// Each root is keyed to the SCREEN that owned it at callback time (2026-09-21 desync
// audit): one commit can span sheets (annotate all, global edits, find/replace), and
// every sheet is its own room. Roots of the shown screen ride the bound room's wire;
// the rest are emitted per owning sheet (onSheetItems) so the standalone writes them
// to THAT sheet's doc. nullptr = owner unknown → treated as the shown screen (legacy).
// A removed item keeps its screen parent (SCH_SCREEN::Remove does not clear it), so
// the owner of a deletion is known too even though the uuid no longer resolves.
// Keyed by the (uuid, screen) PAIR, not the uuid (sync audit SYNC-07): copied sheet
// files repeat uuids, so one commit touching the same uuid on two screens must
// emit into BOTH rooms — a uuid-keyed map kept only the last screen.
std::set<std::pair<std::string, SCH_SCREEN*>> g_dirty;

// The screen an item lives on, via its parent chain (SCH_SCREEN::Append parents every
// screen item to the screen). Deliberately NOT SCHEMATIC::ResolveItem: a copied sheet
// file repeats its uuids, and a hierarchy-wide lookup answers with the first copy.
SCH_SCREEN* owningScreen( EDA_ITEM* aItem )
{
    for( EDA_ITEM* p = aItem ? aItem->GetParent() : nullptr; p; p = p->GetParent() )
    {
        if( p->Type() == SCH_SCREEN_T )
            return static_cast<SCH_SCREEN*>( p );
    }

    return nullptr;
}

// Lift a commit-staged item to the SCREEN item the differ tracks (a field/pin/cell
// lifts to its symbol/sheet/label/table — same promotion sch_commit's undo uses).
void noteDirty( SCH_ITEM* aItem )
{
    if( !aItem )
        return;

    while( EDA_ITEM* p = aItem->GetParent() )
    {
        if( !p->IsType( { SCH_SYMBOL_T, SCH_TABLE_T, SCH_SHEET_T, SCH_LABEL_LOCATE_ANY_T } ) )
            break;

        aItem = static_cast<SCH_ITEM*>( p );
    }

    g_dirty.insert( { toUtf8( aItem->m_Uuid.AsString() ), owningScreen( aItem ) } );
}

// Re-seed the diff baseline to the current model — after handing out a seed snapshot, or after
// applying a remote delta (so those items aren't re-broadcast as a spurious local diff/echo).
// Declares "current model == broadcast state", so pending dirty marks are stale too — on a
// sheet switch they'd otherwise emit the OLD sheet's items into the new sheet's room.
// Marks owned by ANOTHER screen are not covered by that declaration and survive: the
// next flush routes them to their own sheet (on a sheet switch that is the sheet just
// left, whose queued edit would otherwise be dropped).
void rebaseline()
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( fr )
        g_baseline = snapshotByUuid( fr );

    SCH_SCREEN* shown = currentScreen( fr );

    for( auto it = g_dirty.begin(); it != g_dirty.end(); )
    {
        if( !it->second || it->second == shown )
            it = g_dirty.erase( it );
        else
            ++it;
    }
}

// A field, a symbol's pin or a sheet's pin belongs to its parent: the parent frees it, so a
// removal must never free it on its own. A remote removal lists a symbol's pins next to the
// symbol (the room keeps their uuids), and freeing them here freed them a second time with the
// symbol. Nothing noticed at once: the allocator's free list was broken, and a later free
// (often while the canvas redrew) wrote through it, out of the wasm memory.
static bool ownedByParent( const SCH_ITEM* aItem )
{
    switch( aItem->Type() )
    {
    case SCH_FIELD_T:
    case SCH_PIN_T:
    case SCH_SHEET_PIN_T:
        return true;
    default:
        return false;
    }
}

// The live item a room payload's uuid refers to: one on the SHOWN screen (a room is
// one sheet). SCHEMATIC::ResolveItem alone is hierarchy-wide — with a copied sheet file
// (repeated uuids), or a doc that already holds another sheet's root (the pre-fix
// cross-sheet emit, 2026-09-21 audit), it answers with an item of ANOTHER screen, and
// the apply then pulled that item out of its own sheet.
static SCH_ITEM* resolveOnShown( SCH_EDIT_FRAME* aFrame, const KIID& aId )
{
    SCH_SCREEN* shown = currentScreen( aFrame );

    if( !shown )
        return nullptr;

    for( SCH_ITEM* item : shown->Items() )
    {
        if( item->m_Uuid == aId )
            return item;
    }

    // A child (field, pin, sheet pin): reachable only through the hierarchy walk.
    SCH_ITEM* item = aFrame->Schematic().ResolveItem( aId, nullptr, /*allowNull*/ true );

    return item && owningScreen( item ) == shown ? item : nullptr;
}

// ── A symbol's pins and the connection graph ─────────────────────────────────
// A symbol whose data is swapped with an image (SwapItemData) gets the image's pins, and a
// pin is in the connection graph only after a recalculation. KiCad asks for one when it
// sees a connectivity change: a pin that moved or was dangling
// (SCH_SYMBOL::HasConnectivityChanges). A change that is none of these, such as a new field
// on a symbol whose pins are all wired, leaves the swapped-in pins without a net. KiCad
// itself lives with that: it recalculates before it writes a netlist or runs ERC. The page's
// reads (kicadSimSymbols, kicadSimNetlist, the nets list) cannot, because a recalculation
// may suspend and they are plain calls. So the graph is brought up to date where the swap
// happens, on the editor's loop:
//   - our own swaps (a collaborator's change, a plugin edit) call reconnectReplacedSymbols
//     after their commit's Push;
//   - KiCad's undo and redo swap too (SCH_EDIT_FRAME::PutDataInPreviousState): the change
//     listener notes the symbols and scheduleReconnect checks them once the change settled.

// Recalculates connections when one of the symbols has a pin the graph does not know.
void reconnectReplacedSymbols( SCH_EDIT_FRAME* aFrame, const std::vector<SCH_SYMBOL*>& aReplaced )
{
    const SCH_SHEET_PATH& sheet = aFrame->GetCurrentSheet();

    for( SCH_SYMBOL* symbol : aReplaced )
    {
        for( SCH_PIN* pin : symbol->GetPins( &sheet ) )
        {
            if( !pin->Connection( &sheet ) )
            {
                // also tests the dangling ends: a new pin starts out as dangling
                aFrame->RecalculateConnections( nullptr, NO_CLEANUP );
                return;
            }
        }
    }
}

std::set<KIID> g_reconnect;                 // symbols changed locally since the last check
bool           g_reconnectScheduled = false;

// Notes the symbols among locally changed items and checks them after the change settled,
// on the apply coroutine like every other deferred body here. Symbols are kept by uuid: one
// can be gone again by the time the check runs.
void scheduleReconnect( const std::vector<SCH_ITEM*>& aItems )
{
    for( SCH_ITEM* item : aItems )
    {
        if( item && item->Type() == SCH_SYMBOL_T )
            g_reconnect.insert( item->m_Uuid );
    }

    SCH_EDIT_FRAME* fr = schFrame();

    if( g_reconnect.empty() || g_reconnectScheduled || !fr )
        return;

    g_reconnectScheduled = true;

    pcbjam_collab::runOnCoroutine( fr, []()
    {
        g_reconnectScheduled = false;

        std::set<KIID> ids;
        ids.swap( g_reconnect );

        SCH_EDIT_FRAME* frame = schFrame();

        if( !frame || pcbjam_open::busy() )
            return;

        std::vector<SCH_SYMBOL*> symbols;

        for( const KIID& id : ids )
        {
            SCH_ITEM* item = resolveOnShown( frame, id );

            if( item && item->Type() == SCH_SYMBOL_T )
                symbols.push_back( static_cast<SCH_SYMBOL*>( item ) );
        }

        reconnectReplacedSymbols( frame, symbols );
    } );
}

// TARGETED rebaseline (bug 05): refresh baseline entries ONLY for the uuids a remote
// apply touched. A global rebaseline() would fold a concurrently-committed local edit
// (its flush is queued BEHIND the apply on the same pending-event list) into the
// baseline and silently swallow it; targeted, the edit still diffs and emits. The
// connectivity cleanup the apply's Push produced likewise stays diffable — the
// post-apply flush broadcasts it (idempotent on the original sender).
void rebaselineTouched( SCH_EDIT_FRAME* aFrame, const std::vector<std::string>& aIds )
{
    for( const std::string& id : aIds )
    {
        g_baseline.erase( id );

        KIID kid( wxString::FromUTF8( id.c_str() ) );

        if( SCH_ITEM* live = resolveOnShown( aFrame, kid ) )
            g_baseline[id] = itemToJson( live );
    }
}

// Diff the current (settled, post-cleanup) model against the baseline and broadcast the change.
// Proposal 21 S7: a sheet drawn with a NEW file ("Add Sheet") only existed in memory
// until the author's first File→Save — peers saw the (sheet …) symbol but had nothing
// to navigate into. Write just that screen's file to MEMFS and route it through the
// save hook, exactly as a save of that one file would: the standalone onboards (seeds)
// its room, uploads it (registering the file) and peers learn of it from the files
// hint. Only sheets from LOCAL commits get here, and only when their file does not
// exist yet — a peer's sheet, or a sheet reusing an existing file, is never written.
extern "C" void kicadCollabOnSave( const char* aPath );

void onboardNewSheetFiles( SCH_EDIT_FRAME* aFrame, const std::vector<SCH_SHEET*>& aSheets )
{
    for( SCH_SHEET* sheet : aSheets )
    {
        SCH_SCREEN* screen = sheet ? sheet->GetScreen() : nullptr;

        if( !screen || screen->GetFileName().IsEmpty() )
            continue;

        wxFileName fn( screen->GetFileName() );

        if( !fn.IsAbsolute() )
            fn.MakeAbsolute( aFrame->Prj().GetProjectPath() );

        if( fn.FileExists() )
            continue;

        try
        {
            SCH_IO_KICAD_SEXPR io;
            io.SaveSchematicFile( fn.GetFullPath(), sheet, &aFrame->Schematic() );
        }
        catch( ... )
        {
            continue;
        }

        kicadCollabOnSave( fn.GetFullPath().utf8_str() );
    }
}

// ── Sheet header sync (proposal 21 WP4 / S3) ───────────────────────────────────────────────
//
// A sheet's (paper …) and (title_block …) have no item events, so they only reached the
// room on File→Save and never reached an open peer. The fork's SCH_EDIT_FRAME::OnModify
// calls kicadCollabSchOnModify(); the next flush serializes the SHOWN screen's header and,
// when it changed, hands it to JS (kicadCollab.onHeader) for a per-field merge into that
// sheet's room. kicadSchApplyHeader is the other direction. Names are eeschema-only so the
// merged image keeps pcbnew's kicadCollabHeader* exports distinct.
std::string screenHeaderText( SCH_SCREEN* aScreen )
{
    if( !aScreen )
        return "";

    STRING_FORMATTER fmt;
    fmt.Print( "(kicad_sch (version %d) (generator \"eeschema\")", SEXPR_SCHEMATIC_FILE_VERSION );
    aScreen->GetPageSettings().Format( &fmt );
    aScreen->GetTitleBlock().Format( &fmt );
    fmt.Print( ")" );
    return fmt.GetString();
}

// Live project settings (proposal 21 WP5) — see pcbnew's checkProject.
// The project settings as KiCad would save them — the project file's own params PLUS
// every nested settings object (net classes, board design rules, ERC / schematic
// settings…): FormatAsString() on the project alone leaves the nested ones out, and a
// Board Setup netclass edit lives entirely in them.
inline std::string projectFingerprint( PROJECT& aProject )
{
    PROJECT_FILE& pf = aProject.GetProjectFile();
    std::string   out = pf.FormatAsString();

    auto add = [&]( JSON_SETTINGS* aNested )
    {
        if( aNested )
            out += "\n" + aNested->FormatAsString();
    };

    add( pf.NetSettings().get() );
    add( pf.ComponentClassSettings().get() );
    add( pf.m_ErcSettings );
    add( pf.m_SchematicSettings );
    return out;
}

std::string g_schLastProject;

// ERC exclusions live on the markers until RecordERCExclusions() copies them into the
// ERC settings, which KiCad only does on Run ERC and on File→Save. Excluding a violation
// (with or without a comment) only calls OnModify, so the fingerprint never saw it and
// the exclusion was gone after a reload. Track the excluded markers themselves and record
// them when THIS client changed them: a peer's stale markers after a remote project
// reload never differ from their own baseline, so they never overwrite its exclusions.
std::string g_schLastExclusions;

std::string schExclusionsText( SCH_EDIT_FRAME* aFrame )
{
    std::set<std::string> lines;

    for( const SCH_SHEET_PATH& path : aFrame->Schematic().Hierarchy() )
    {
        for( SCH_ITEM* item : path.LastScreen()->Items().OfType( SCH_MARKER_T ) )
        {
            SCH_MARKER* marker = static_cast<SCH_MARKER*>( item );

            if( marker->IsExcluded() )
                lines.insert( ( marker->SerializeToString() + wxT( "\t" ) + marker->GetComment() )
                                      .utf8_string() );
        }
    }

    std::string out;

    for( const std::string& line : lines )
        out += line + "\n";

    return out;
}

std::string schProjectText( SCH_EDIT_FRAME* aFrame )
{
    if( !aFrame || aFrame->Prj().IsNullProject() )
        return "";

    g_schLastExclusions = schExclusionsText( aFrame );
    return projectFingerprint( aFrame->Prj() );
}

void schCheckProject( SCH_EDIT_FRAME* aFrame )
{
    if( !aFrame || aFrame->Prj().IsNullProject() )
        return;

    std::string exclusions = schExclusionsText( aFrame );

    if( exclusions != g_schLastExclusions )
    {
        g_schLastExclusions = exclusions;
        aFrame->Schematic().RecordERCExclusions();
    }

    std::string p = projectFingerprint( aFrame->Prj() );

    if( p.empty() || p == g_schLastProject )
        return;

    g_schLastProject = p;

    if( aFrame->GetSettingsManager()->SaveProject() )
        kicadCollabOnSave( aFrame->Prj().GetProjectFullName().utf8_str() );
}

bool        g_schHeaderCheck = false;
std::string g_schLastHeader;
SCH_SCREEN* g_schLastHeaderScreen = nullptr;

void schNoteHeader( SCH_EDIT_FRAME* aFrame )
{
    g_schLastHeaderScreen = currentScreen( aFrame );
    g_schLastHeader       = screenHeaderText( g_schLastHeaderScreen );
}

void schCheckHeader( SCH_EDIT_FRAME* aFrame )
{
    SCH_SCREEN* shown = currentScreen( aFrame );

    // A sheet switch is not an edit: re-baseline on the new screen (the sheet manager's
    // bind snapshots it anyway).
    if( shown != g_schLastHeaderScreen )
    {
        schNoteHeader( aFrame );
        return;
    }

    std::string h = screenHeaderText( shown );

    if( h == g_schLastHeader )
        return;

    g_schLastHeader = h;

    EM_ASM( {
        if( window.kicadCollab && window.kicadCollab.onHeader )
            window.kicadCollab.onHeader( UTF8ToString( $0 ) );
    }, h.c_str() );
}

// Embedded fonts, live (embedded_sync.h). They belong to the schematic, written with its first
// top-level sheet, so they go to that sheet's room whichever sheet is shown.
std::string g_schLastEmbedded;

void schNoteEmbedded( SCH_EDIT_FRAME* aFrame )
{
    const SCHEMATIC& sch = aFrame->Schematic();
    g_schLastEmbedded = pcbjam_embedded::signature( sch.GetAreFontsEmbedded(),
                                                    *sch.GetEmbeddedFiles() );
}

void schCheckEmbedded( SCH_EDIT_FRAME* aFrame )
{
    SCHEMATIC& sch = aFrame->Schematic();
    SCH_SHEET* root = sch.GetTopLevelSheet( 0 );

    if( !root || !root->GetScreen() )
        return;

    if( sch.GetAreFontsEmbedded() )
    {
        std::set<wxString> fonts;
        std::set<SCH_SCREEN*>           screens;

        auto visit = [&]( SCH_ITEM* aItem )
        {
            pcbjam_embedded::collect( dynamic_cast<EDA_TEXT*>( aItem ), fonts );
        };

        for( const SCH_SHEET_PATH& path : sch.Hierarchy() )
        {
            SCH_SCREEN* screen = path.LastScreen();

            if( !screen || !screens.insert( screen ).second )
                continue;

            for( SCH_ITEM* item : screen->Items() )
            {
                visit( item );
                item->RunOnChildren( visit, RECURSE_MODE::NO_RECURSE ); // fields, pins
            }
        }

        pcbjam_embedded::embedFonts( *sch.GetEmbeddedFiles(), fonts );
    }

    std::string sig = pcbjam_embedded::signature( sch.GetAreFontsEmbedded(), *sch.GetEmbeddedFiles() );

    if( sig == g_schLastEmbedded )
        return;

    g_schLastEmbedded = sig;

    // (sheet_instances) marks the text as the hierarchy root's view, like a saved root sheet:
    // the room accepts embedded files only between two root views (SCH_ROOT_EMBEDDED_HEADS).
    pcbjam_embedded::emit( toUtf8( root->GetScreen()->GetFileName() ),
                           pcbjam_embedded::text( "kicad_sch", SEXPR_SCHEMATIC_FILE_VERSION,
                                                  "eeschema", " (sheet_instances)",
                                                  sch.GetAreFontsEmbedded(),
                                                  *sch.GetEmbeddedFiles() ) );
}

void flushDiff()
{
    g_flushScheduled = false;

    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return;

    if( g_schHeaderCheck )
    {
        g_schHeaderCheck = false;
        schCheckHeader( fr );
        schCheckProject( fr );
        schCheckEmbedded( fr );
    }

    std::map<std::string, json> cur = snapshotByUuid( fr );

    json added = json::array(), changed = json::array(), removed = json::array();

    // v2 items wire (per-item s-expr blobs), built from the same diff. Screen items
    // are already root-level (fields live inside their symbols), so no lifting.
    json                  wAdded = json::array(), wChanged = json::array();
    std::set<std::string> wDone;

    SCH_SCREEN* shown = currentScreen( fr );

    // uuid → root item, per screen, built on first use (one pass over the screen).
    std::map<SCH_SCREEN*, std::map<std::string, SCH_ITEM*>> screenIndex;

    auto rootItemOn = [&]( SCH_SCREEN* aScreen, const std::string& id ) -> SCH_ITEM*
    {
        if( !aScreen )
            return nullptr;

        auto idx = screenIndex.find( aScreen );

        if( idx == screenIndex.end() )
        {
            idx = screenIndex.emplace( aScreen, std::map<std::string, SCH_ITEM*>() ).first;

            for( SCH_ITEM* it : aScreen->Items() )
                idx->second[toUtf8( it->m_Uuid.AsString() )] = it;
        }

        auto found = idx->second.find( id );

        if( found != idx->second.end() )
            return found->second;

        // A child that reached the dirty set unlifted (field/pin/sheet-pin —
        // ResolveItem walks direct children too) serializes to an EMPTY blob:
        // the selection writer has no case for it, so the entry used to reach
        // JS as envelope furniture and be skipped, silently losing the edit.
        // Lift to the screen item the differ tracks (same promotion as
        // noteDirty) so the parent's re-blob carries the child's content.
        KIID      kid( wxString::FromUTF8( id.c_str() ) );
        SCH_ITEM* item = fr->Schematic().ResolveItem( kid, nullptr, /*allowNull*/ true );

        if( !item )
            return nullptr;

        while( EDA_ITEM* p = item->GetParent() )
        {
            if( !p->IsType( { SCH_SYMBOL_T, SCH_TABLE_T, SCH_SHEET_T, SCH_LABEL_LOCATE_ANY_T } ) )
                break;

            item = static_cast<SCH_ITEM*>( p );
        }

        // Never serialize another screen's item into this screen's batch.
        return owningScreen( item ) == aScreen ? item : nullptr;
    };

    auto blobFor = [&]( SCH_SCREEN* aScreen, const std::string& id, json& aArr,
                        std::set<std::string>& aDone )
    {
        SCH_ITEM* item = rootItemOn( aScreen, id );

        if( !item )
            return;

        std::string rootId = toUtf8( item->m_Uuid.AsString() );

        if( !aDone.insert( rootId ).second )
            return;

        std::string sexpr = itemBlob( fr, item, aScreen );

        // Still empty after lifting (a marker that slipped in, an unformattable
        // type): never put a hollow envelope on the wire — mirror pcbnew's P-5
        // guard and leave a breadcrumb instead.
        if( sexpr.empty() )
        {
            std::string type = toUtf8( item->GetClass() );
            EM_ASM( {
                console.warn( '[pcbjam collab] eeschema: skipped un-serializable dirty root',
                              { uuid: UTF8ToString( $0 ), type: UTF8ToString( $1 ) } );
            }, rootId.c_str(), type.c_str() );
            return;
        }

        aArr.push_back( json{ { "sexpr", sexpr }, { "parent", nullptr } } );
    };

    for( const auto& [id, j] : cur )
    {
        auto it = g_baseline.find( id );

        if( it == g_baseline.end() )
        {
            added.push_back( j );
            blobFor( shown, id, wAdded, wDone );
        }
        else if( it->second != j )
        {
            changed.push_back( j );
            blobFor( shown, id, wChanged, wDone );
        }
    }

    for( const auto& [id, j] : g_baseline )
    {
        if( !cur.count( id ) )
            removed.push_back( id );
    }

    // Dirty roots (bug 04): whatever the listener saw commit emits its blob on the
    // v2 wire even when the scalar projection didn't move (rotation, field text,
    // stroke edits). wDone dedups against the scalar-diff emits; deleted ids
    // resolve null inside blobFor and skip (the removal loop covered them).
    //
    // Roots owned by ANOTHER screen (a cross-sheet commit) never enter this room's
    // wire — peers would add them to the shown sheet while the owning sheet's room
    // kept the old state. They batch per owning sheet instead; a deleted one (the
    // uuid is gone from its screen) becomes that sheet's removal.
    struct OffSheet
    {
        json                  changed = json::array();
        json                  removed = json::array();
        std::set<std::string> done;
    };

    std::map<SCH_SCREEN*, OffSheet> offSheet;
    std::set<SCH_SCREEN*>           liveScreens;

    {
        SCH_SCREENS screens( fr->Schematic().Root() );

        for( SCH_SCREEN* sc = screens.GetFirst(); sc; sc = screens.GetNext() )
            liveScreens.insert( sc );
    }

    for( const auto& [id, owner] : g_dirty )
    {
        if( !owner || owner == shown )
        {
            blobFor( shown, id, wChanged, wDone );
            continue;
        }

        if( !liveScreens.count( owner ) )
            continue; // its sheet was deleted meanwhile — nothing left to sync

        OffSheet& batch = offSheet[owner];

        if( rootItemOn( owner, id ) )
            blobFor( owner, id, batch.changed, batch.done );
        else
            batch.removed.push_back( id );
    }

    // Sheets this flush's LOCAL commits touched (remote applies never reach g_dirty) —
    // a newly drawn sheet's file is onboarded below (proposal 21 S7).
    std::vector<SCH_SHEET*> touchedSheets;

    for( const auto& [id, owner] : g_dirty )
    {
        SCH_SCREEN* sc = owner ? owner : shown;

        if( !sc || ( sc != shown && !liveScreens.count( sc ) ) )
            continue;

        if( SCH_ITEM* it = rootItemOn( sc, id ); it && it->Type() == SCH_SHEET_T )
            touchedSheets.push_back( static_cast<SCH_SHEET*>( it ) );
    }

    g_dirty.clear();

    g_baseline = std::move( cur );

    if( !added.empty() || !changed.empty() || !removed.empty() )
        emitDelta( json{ { "added", added }, { "changed", changed }, { "removed", removed } } );

    if( !wAdded.empty() || !wChanged.empty() || !removed.empty() )
        emitItemsWire( json{ { "added", wAdded }, { "changed", wChanged }, { "removed", removed } } );

    for( const auto& [screen, batch] : offSheet )
    {
        if( batch.changed.empty() && batch.removed.empty() )
            continue;

        emitSheetItems( screen, json{ { "added", json::array() },
                                      { "changed", batch.changed },
                                      { "removed", batch.removed } } );
    }

    onboardNewSheetFiles( fr, touchedSheets );
}

// Coalesce all the listener callbacks of one commit (and any other edits in the same loop
// turn) into a single post-settle diff. flushDiff runs inside a COROUTINE via the apply
// queue: its v2 items emit serializes items via SCH_IO_KICAD_SEXPR::Format (itemBlob), and
// queueing it with the applies keeps emits from interleaving with a suspended apply body
// (under the retired asyncify runtime the bare CallAfter stack additionally trapped here —
// same lesson as doApply, 0007).
void scheduleFlush()
{
    if( g_flushScheduled )
        return;

    g_flushScheduled = true;

    if( SCH_EDIT_FRAME* fr = schFrame() )
        pcbjam_collab::runOnCoroutine( fr, []() { flushDiff(); } );
    else
        flushDiff();
}

// A hierarchical sheet was just created locally ("Add Sheet"): write its new child screen
// to the child .kicad_sch file and tell the standalone (window.kicadCollab.onSheetCreated),
// so the child is persisted/registered the moment it's created — without waiting for the
// user to enter it or save the project. Otherwise the parent's `(sheet … child)` reference
// dangles for peers / on reload. Deferred onto the apply coroutine (CallAfter + COROUTINE),
// same as flushDiff/doApply, so the save serializes with any in-flight apply.
// The sheet is re-resolved by uuid in the deferred body so a
// since-deleted sheet (e.g. an immediate undo) is a no-op rather than a dangling pointer.
void scheduleSheetSave( SCH_SHEET* aSheet )
{
    SCH_EDIT_FRAME* fr = schFrame();
    SCH_SCREEN*     parent = currentScreen( fr );

    if( !fr || !parent || !aSheet->GetScreen() )
        return;

    wxFileName childFn( aSheet->GetFileName() ); // relative "Sheetfile"
    childFn.MakeAbsolute( wxFileName( parent->GetFileName() ).GetPath() );

    std::string childAbs = toUtf8( childFn.GetFullPath() );
    std::string uuid = toUtf8( aSheet->m_Uuid.AsString() );

    pcbjam_collab::runOnCoroutine( fr, [fr, childAbs, uuid]() {
        KIID      kid( wxString::FromUTF8( uuid.c_str() ) );
        SCH_ITEM* item = fr->Schematic().ResolveItem( kid, nullptr, /*allowNull*/ true );

        if( !item || item->Type() != SCH_SHEET_T )
            return;

        try
        {
            SCH_IO_KICAD_SEXPR io;
            io.SaveSchematicFile( wxString::FromUTF8( childAbs.c_str() ),
                                  static_cast<SCH_SHEET*>( item ), &fr->Schematic() );
        }
        catch( ... )
        {
            return; // a write failure must not abort the runtime
        }

        EM_ASM( {
            if( window.kicadCollab && window.kicadCollab.onSheetCreated )
            {
                // A throwing listener must never unwind the wasm frame that called it: under
                // JSPI that rejects the running coroutine's entry (findings P-1).
                try { window.kicadCollab.onSheetCreated( UTF8ToString( $0 ) ); }
                catch( e ) { console.error( '[pcbjam collab] onSheetCreated listener threw', e ); }
            }
        }, childAbs.c_str() );
    } );
}

// ChangeSource: the native SCHEMATIC_LISTENER is just a trigger — the actual change set comes
// from the post-settle snapshot diff above. Skipped while applying a remote delta (no echo);
// doApply rebaselines instead.
//
// Presence (collab-presence 0003): schematic changes often change the selection
// too (delete, paste) with no closing canvas event — the trigger below also
// piggybacks a selection re-check. Defined in the presence section further down.
void schedulePresenceSelCheck();
// Findings Y-1/Y-3: ANY document change (local commit or remote apply) repaints
// the peers' overlay from the live document and re-checks the local selection,
// post-settle on the apply coroutine. Runs BEFORE the applying-remote early
// return below — the remote apply is exactly the case that left peers' boxes on
// deleted items.
void schedulePresenceDocChanged();

class COLLAB_LISTENER : public SCHEMATIC_LISTENER
{
public:
    void OnSchItemsAdded( SCHEMATIC&, std::vector<SCH_ITEM*>& aItems ) override
    {
        // A newly-added hierarchical sheet → persist + register its child file (above).
        if( !s_applyingRemote )
        {
            for( SCH_ITEM* item : aItems )
                if( item->Type() == SCH_SHEET_T )
                    scheduleSheetSave( static_cast<SCH_SHEET*>( item ) );
        }
        trigger( aItems );
    }
    void OnSchItemsChanged( SCHEMATIC&, std::vector<SCH_ITEM*>& v ) override { trigger( v ); }
    void OnSchItemsRemoved( SCHEMATIC&, std::vector<SCH_ITEM*>& v ) override { trigger( v ); }

    // The editor switched to a different sheet (a different .kicad_sch == a different
    // collab room). Re-baseline so the first edit on the new sheet diffs against ITS
    // screen, not the previous one, then tell the standalone to rebind its room to the
    // now-active sheet file. Fires from SCH_EDIT_FRAME::DisplayCurrentSheet, by which
    // point GetCurrentSheet()/GetScreen() already point at the new sheet.
    void OnSchSheetChanged( SCHEMATIC& ) override
    {
        rebaseline();
        emitSheetChanged();
        // The floating sheet panel follows wx-driven navigation too (double-
        // clicking a sheet symbol, Alt+Backspace, the toolbar arrows).
        emitSheetsState( schFrame() );
    }

private:
    // Capture the touched roots at callback time (fields/pins lift to their
    // symbol — noteDirty), then coalesce into one post-settle flush.
    void trigger( const std::vector<SCH_ITEM*>& aItems )
    {
        schedulePresenceDocChanged();

        if( s_applyingRemote )
            return;

        for( SCH_ITEM* item : aItems )
            noteDirty( item );

        // Before the flush: the page reads the nets once the flush told it of the change.
        scheduleReconnect( aItems );
        scheduleFlush();
        schedulePresenceSelCheck();
    }
};

COLLAB_LISTENER* g_listener = nullptr;

// Get the live SCHEMATIC and ensure our listener is registered on it (idempotent).
SCHEMATIC* ensureBridge()
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return nullptr;

    SCHEMATIC& sch = fr->Schematic();

    if( !g_listener )
    {
        g_listener = new COLLAB_LISTENER();
        sch.AddListener( g_listener );
    }

    return &sch;
}

// Fork hook (sch_edit_frame.cpp OnModify, weak there) — see the sheet header sync above.
extern "C" void kicadCollabSchOnModify()
{
    if( s_applyingRemote || !g_listener )
        return;

    g_schHeaderCheck = true;
    scheduleFlush();
}

std::string schHeaderText()
{
    SCH_EDIT_FRAME* fr = schFrame();
    return fr ? screenHeaderText( currentScreen( fr ) ) : std::string();
}

// Page Settings open ⇒ its OK would commit the state it loaded over a peer's change.
bool schHeaderBlocked()
{
    for( wxWindow* w : wxTopLevelWindows )
    {
        // By RTTI name: the dialog headers pull generated *_base.h files the
        // bindings' include path does not carry.
        if( w && w->IsShown() && std::strstr( typeid( *w ).name(), "PAGE_SETTINGS" ) )
            return true;
    }

    return false;
}

// The header arrives DECODED (JS parses the room's (paper …)/(title_block …) slots):
// { paper: { type, w?, h?, portrait? }, title: { title?, date?, rev?, company?,
//   comments?: [[n, text]…] } }. The schematic parser only accepts these heads in a
// full-file parse, which would disturb the live schematic, so the setters are used
// directly — the same ones the parser calls.
void doApplySchHeader( SCH_EDIT_FRAME* aFrame, const json& aQueued )
{
    SCH_SCREEN* shown = currentScreen( aFrame );

    if( !shown )
        return;

    // Same apply-time resolution as pcbnew's doApplyHeader.
    if( g_schHeaderCheck )
    {
        g_schHeaderCheck = false;
        schCheckHeader( aFrame );
        schCheckEmbedded( aFrame );
    }

    const std::string latest = pcbjam_collab::resolveHeaderPayload( aQueued.dump() );

    if( latest.empty() )
        return;

    const json aHeader = json::parse( latest, nullptr, /*allow_exceptions*/ false );

    if( aHeader.is_discarded() || !aHeader.is_object() )
        return;

    auto str = []( const json& j, const char* k ) -> wxString
    {
        return j.contains( k ) && j[k].is_string()
                       ? wxString::FromUTF8( j[k].get<std::string>().c_str() )
                       : wxString();
    };

    s_applyingRemote = true;

    if( aHeader.contains( "paper" ) && aHeader["paper"].is_object() )
    {
        const json& p = aHeader["paper"];
        PAGE_INFO   page = shown->GetPageSettings();

        if( page.SetType( str( p, "type" ) ) )
        {
            if( page.GetType() == PAGE_SIZE_TYPE::User && p.contains( "w" ) && p.contains( "h" ) )
            {
                page.SetWidthMM( p["w"].get<double>() );
                page.SetHeightMM( p["h"].get<double>() );
            }

            page.SetPortrait( p.value( "portrait", false ) );
            shown->SetPageSettings( page );
        }
    }

    if( aHeader.contains( "title" ) && aHeader["title"].is_object() )
    {
        const json& t = aHeader["title"];
        TITLE_BLOCK tb;
        tb.SetTitle( str( t, "title" ) );
        tb.SetDate( str( t, "date" ) );
        tb.SetRevision( str( t, "rev" ) );
        tb.SetCompany( str( t, "company" ) );

        for( const json& c : t.value( "comments", json::array() ) )
        {
            if( c.is_array() && c.size() == 2 && c[0].is_number_integer() && c[1].is_string() )
                tb.SetComment( c[0].get<int>() - 1,
                               wxString::FromUTF8( c[1].get<std::string>().c_str() ) );
        }

        shown->SetTitleBlock( tb );
    }

    aFrame->HardRedraw();
    schNoteHeader( aFrame );
    s_applyingRemote = false;
}

void schApplyHeader( std::string aJson )
{
    if( pcbjam_open::busy() )
        return;

    json header = json::parse( aJson, nullptr, /*allow_exceptions*/ false );

    if( header.is_discarded() || !header.is_object() )
        return;

    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return;

    pcbjam_collab::runOnCoroutine( fr, [fr, header]() { doApplySchHeader( fr, header ); } );
}


// ───────────────────────── collab presence (collab-presence 0003) ─────────────────────────
//
// eeschema port of pcbnew's presence layer (0002 — see pcbnew_embind.cpp for the full
// design rationale). The state + event/scheduling machinery live in the shared
// pcbjam_presence::CORE (collab_presence_core.h); this TU supplies only the
// eeschema-specific hooks: frame/tool lookup, KIID resolution via
// SCHEMATIC::ResolveItem, the bare-uuid selection payload, and the per-peer draw
// (cross-app ghosts gated to the CURRENT sheet). Zero kicad-fork changes: wx-layer
// Bind() triggers on the GAL canvas + the COLLAB_LISTENER piggyback, selection read
// post-settle from SCH_SELECTION_TOOL. Rooms are per-sheet (warm pool), so peers
// publishing cursor/selection in the bound room are BY CONSTRUCTION on this same
// sheet file — no sheet filtering is needed for same-room selections; the JS side
// rebinds the whole presence layer on sheet navigation (onSheetChanged) and clears
// the overlay in between.

// Cross-app selection (0006): the schematic items a peer's xsel (symbol uuids
// from a pcbnew peer) resolves to on the CURRENT sheet. Unlike same-room
// selections (per-sheet rooms scope those by construction) xsel arrives
// project-wide, so only items that resolve onto the sheet THIS canvas is
// showing count — a bbox from another sheet's screen would land at meaningless
// coordinates. ONE resolver shared by the ghost render and the test probe
// (kicadCollabTestGetCrossMapped), so the assertion can't drift from the pixels.
std::vector<SCH_ITEM*> resolveXsel( SCH_EDIT_FRAME* aFrame, const pcbjam_presence::PEER& aPeer )
{
    std::vector<SCH_ITEM*> items;

    for( const KIID& id : aPeer.xsel )
    {
        SCH_SHEET_PATH path;
        SCH_ITEM*      item = aFrame->Schematic().ResolveItem( id, &path, /*allowNull*/ true );

        if( item && path.LastScreen() == aFrame->GetScreen() )
            items.push_back( item );
    }

    return items;
}

pcbjam_presence::CORE& presenceCore()
{
    static pcbjam_presence::CORE core = []()
    {
        pcbjam_presence::CORE c;

        // eeschema ships its own defaults (hairline outline, subtler fill/cursor).
        c.style = pcbjam_presence::eeschemaDefaultStyle();

        c.frame = []() -> EDA_DRAW_FRAME* { return schFrame(); };

        c.selectionTool = []( EDA_DRAW_FRAME* fr ) -> SELECTION_TOOL*
        {
            return fr->GetToolManager()->GetTool<SCH_SELECTION_TOOL>();
        };

        // Selection emit = the bare uuid array (0006: eeschema uuids ARE the
        // symbol uuids; pcbnew's counterpart adds fpPaths).
        c.selectionEmitPayload = []( EDA_DRAW_FRAME* fr ) -> json
        {
            return presenceCore().selectionUuids( fr );
        };

        c.resolveItem = []( EDA_DRAW_FRAME* fr, const KIID& id ) -> EDA_ITEM*
        {
            return static_cast<SCH_EDIT_FRAME*>( fr )->Schematic()
                    .ResolveItem( id, nullptr, /*allowNull*/ true );
        };

        // Plugin highlight (plugins 0025 §5.4): eeschema highlights one connection at a time,
        // as its highlight-net tool does; the first named net wins.
        c.netExists = []( EDA_DRAW_FRAME* fr, const wxString& name ) -> bool
        {
            CONNECTION_GRAPH* graph = static_cast<SCH_EDIT_FRAME*>( fr )->Schematic().ConnectionGraph();
            return graph && graph->FindFirstSubgraphByName( name ) != nullptr;
        };

        c.showNets = []( EDA_DRAW_FRAME* fr, const std::vector<wxString>& names )
        {
            SCH_EDIT_FRAME* sch = static_cast<SCH_EDIT_FRAME*>( fr );
            sch->SetHighlightedConnection( names.empty() ? wxString() : names.front() );
            sch->GetToolManager()->RunAction( SCH_ACTIONS::updateNetHighlighting );
        };

        c.drawPeerShapes = []( pcbjam_presence::CORE& aCore, EDA_DRAW_FRAME* aFrame,
                               const pcbjam_presence::PEER& peer, const KIGFX::COLOR4D& color,
                               double px )
        {
            SCH_EDIT_FRAME* fr = static_cast<SCH_EDIT_FRAME*>( aFrame );

            // Reviewer (commenter) peers draw with the dashed/softer reviewer
            // style and a suffixed label (comments-ux 0003 §5.2).
            const pcbjam_presence::STYLE& base = peer.reviewer
                                                 ? pcbjam_presence::reviewerStyle( aCore.style )
                                                 : aCore.style;
            const std::string label = pcbjam_presence::peerLabel( aCore.style, peer.name,
                                                                  peer.reviewer );
            pcbjam_presence::TAG_RECTS tags;   // one tag per cluster of items

            for( const KIID& id : peer.selection )
            {
                SCH_SHEET_PATH path;
                SCH_ITEM*      item = fr->Schematic().ResolveItem( id, &path, /*allowNull*/ true );

                if( !item )
                    continue;   // not in this schematic (yet) — skip silently

                pcbjam_presence::drawSelectionBox( aCore.overlay.get(), aCore.chipOverlay.get(),
                                                   aCore.textOverlay.get(),
                                                   item->ViewBBox(), label, color, px, base,
                                                   nullptr, &tags );
            }

            // Cross-app ghosts (0006) — see resolveXsel for the sheet gating.
            if( !peer.xsel.empty() )
            {
                pcbjam_presence::STYLE ghost = pcbjam_presence::ghostStyle( base );

                for( SCH_ITEM* item : resolveXsel( fr, peer ) )
                {
                    pcbjam_presence::drawSelectionBox( aCore.overlay.get(), aCore.chipOverlay.get(),
                                                       aCore.textOverlay.get(),
                                                       item->ViewBBox(), label, color, px,
                                                       ghost, nullptr, &tags );
                }
            }
        };

        return c;
    }();

    return core;
}

void schedulePresenceSelCheck()
{
    presenceCore().scheduleSelCheck();
}

void schedulePresenceDocChanged()
{
    presenceCore().onDocChanged();
}

} // namespace


namespace {

// SCH_SYMBOL::Move() / SCH_LABEL_BASE::Move() move their child fields (reference, value, …) via
// an inner `field.Move()`. Under the retired asyncify runtime that inner call silently no-oped
// in the apply context — the field text was left behind at its old position while the body
// moved — so the fields are re-moved here with a devirtualized call. Kept as-is through the
// JSPI migration; the collab move/drift suites pin the peer's field positions.
void moveFields( std::vector<SCH_FIELD>& aFields, const VECTOR2I& aDelta )
{
    for( SCH_FIELD& field : aFields )
        field.SCH_FIELD::Move( aDelta );
}

// Move an item to an absolute position for the `changed` path. Under the retired asyncify
// runtime the virtual SCH_ITEM::Move(), dispatched from the apply/CallAfter context, silently
// NO-OPED (symbols/junctions/labels never moved on the peer — only SCH_LINE worked, via its
// direct SetStart/EndPoint path; see 0003 / eeschema_collab_asyncify_apply). Move() is
// therefore devirtualized with explicit class-qualified calls — statically bound plain wasm
// calls, correct on any runtime, so they stay. Composite items additionally need their child
// fields moved (see moveFields).
void moveItemTo( SCH_ITEM* aItem, const VECTOR2I& aNewPos )
{
    VECTOR2I delta = aNewPos - aItem->GetPosition();

    if( delta == VECTOR2I( 0, 0 ) )
        return;

    switch( aItem->Type() )
    {
    case SCH_SYMBOL_T:
    {
        auto* sym = static_cast<SCH_SYMBOL*>( aItem );
        sym->SCH_SYMBOL::Move( delta );
        moveFields( sym->GetFields(), delta );
        break;
    }
    case SCH_JUNCTION_T:   static_cast<SCH_JUNCTION*>( aItem )->SCH_JUNCTION::Move( delta ); break;
    case SCH_NO_CONNECT_T: static_cast<SCH_NO_CONNECT*>( aItem )->SCH_NO_CONNECT::Move( delta ); break;
    case SCH_TEXT_T:       static_cast<SCH_TEXT*>( aItem )->SCH_TEXT::Move( delta ); break;
    case SCH_LABEL_T:
    case SCH_GLOBAL_LABEL_T:
    case SCH_HIER_LABEL_T:
    {
        auto* lbl = static_cast<SCH_LABEL_BASE*>( aItem );
        lbl->SCH_LABEL_BASE::Move( delta );
        moveFields( lbl->GetFields(), delta );
        break;
    }
    default:
        aItem->Move( delta );   // virtual fallback (may no-op in the apply context)
        break;
    }
}

// The actual model mutation, via SCH_COMMIT so connectivity/ERC recompute as for a UI
// edit. (0003 decoded an asyncify-era dynCall trap on this path; the shim that healed
// it retired with that runtime.)
void doApply( SCH_EDIT_FRAME* aFrame, const json& aDelta )
{
    SCHEMATIC& sch = aFrame->Schematic();

    s_applyingRemote = true;

    SCH_COMMIT commit( aFrame );
    bool       staged = false;

    // With SKIP_UNDO no undo picker takes ownership of removed items; the commit
    // detaches them from the screen and we free them after Push. Fields are hidden
    // by CHT_REMOVE, not detached (still owned by their parent), so never freed.
    std::vector<SCH_ITEM*> removedItems;

    for( const json& rid : aDelta.value( "removed", json::array() ) )
    {
        SCH_SHEET_PATH path;
        KIID          id( wxString::FromUTF8( rid.get<std::string>().c_str() ) );

        if( SCH_ITEM* item = sch.ResolveItem( id, &path, /*allowNull*/ true ) )
        {
            commit.Remove( item, path.LastScreen() );

            if( !ownedByParent( item ) )
                removedItems.push_back( item );

            staged = true;
        }
    }

    for( const json& j : aDelta.value( "changed", json::array() ) )
    {
        SCH_SHEET_PATH path;
        KIID          id( wxString::FromUTF8( j.value( "id", "" ).c_str() ) );

        if( SCH_ITEM* item = sch.ResolveItem( id, &path, /*allowNull*/ true ) )
        {
            commit.Modify( item, path.LastScreen() );

            if( item->Type() == SCH_LINE_T && j.contains( "sx" ) )
            {
                // Wires reshape (endpoints move independently), so set both points.
                auto* line = static_cast<SCH_LINE*>( item );
                line->SetStartPoint( VECTOR2I( j["sx"].get<int>(), j["sy"].get<int>() ) );
                line->SetEndPoint( VECTOR2I( j["ex"].get<int>(), j["ey"].get<int>() ) );
            }
            else if( j.contains( "x" ) && j.contains( "y" ) )
            {
                moveItemTo( item, VECTOR2I( j["x"].get<int>(), j["y"].get<int>() ) );
            }

            staged = true;
        }
    }

    for( const json& j : aDelta.value( "added", json::array() ) )
    {
        KIID id( wxString::FromUTF8( j.value( "id", "" ).c_str() ) );

        if( sch.ResolveItem( id, nullptr, /*allowNull*/ true ) )
            continue;                       // already present (our own echo)

        if( SCH_ITEM* item = makeItem( j ) )
        {
            commit.Add( item, aFrame->GetScreen() );
            staged = true;
        }
        else
        {
            EM_ASM( { console.log( "[collab] eeschema apply: no converter for added type " + UTF8ToString( $0 ) ); },
                    j.value( "type", "?" ).c_str() );
        }
    }

    // SKIP_UNDO: a peer's edit must never land on this editor's undo stack — Ctrl+Z
    // would revert (and re-broadcast) the peer's work. Undo is local-ops-only; stale
    // local undo entries are dropped/re-resolved by UUID at undo time (miss 09).
    if( staged )
        commit.Push( wxT( "Collaborative edit" ), SKIP_UNDO );

    for( SCH_ITEM* item : removedItems )
        delete item;

    // The applied remote changes (and any connectivity cleanup they triggered) are now the
    // shared state — fold them into the baseline so the post-apply listener flush doesn't
    // re-broadcast them as a local diff (echo).
    rebaseline();
    s_applyingRemote = false;
}

// v2 items apply: removed by uuid; added/changed are an idempotent per-item upsert.
// Each blob is parsed through the clipboard-paste path — LoadContent into a throwaway
// sheet (sch_editor_control.cpp Paste pattern) — then the loaded items are detached,
// matched by uuid against the live model (replace), lib-relinked for symbols, and
// committed. Runs inside the apply COROUTINE (see kicadCollabApplyItems).
// ysync bug 07 (UP side): an apply is queued for the room of ONE sheet but runs
// deferred on whatever screen is active when it runs. The JS binding stamps the
// envelope with its sheet's project-relative path; if that is not the screen
// shown now, adding the items here would put another sheet's items on this
// screen (8/28: the root's `(sheet …)` entries landed in a subsheet, which then
// referenced itself and failed to load). Drop it — the binding for the shown
// sheet reconciles on its own bind.
static bool applyTargetsShownSheet( SCH_EDIT_FRAME* aFrame, const json& aWire )
{
    auto it = aWire.find( "sheet" );

    if( it == aWire.end() || !it->is_string() )
        return true; // untagged (single-file tools, older clients): legacy behaviour

    const std::string want = it->get<std::string>();
    SCH_SCREEN*       cur = currentScreen( aFrame );
    const std::string have = cur ? toUtf8( cur->GetFileName() ) : std::string();

    if( have == want )
        return true;

    // `have` is absolute (MEMFS project dir + relative path); `want` is relative.
    if( have.size() > want.size() && have[have.size() - want.size() - 1] == '/'
        && have.compare( have.size() - want.size(), want.size(), want ) == 0 )
        return true;

    EM_ASM( { console.warn( "[collab] applyItems dropped: envelope sheet " + UTF8ToString( $0 )
                            + " != shown sheet " + UTF8ToString( $1 ) ); },
            want.c_str(), have.c_str() );
    return false;
}


// Group membership across remote applies (sync audit SYNC-04) — the schematic twin of
// pcbnew's relinkGroups: a group parsed in the throwaway screen arrives with no members,
// and replacing a member drops it from its group. After Push, each group's declared
// members (from its last applied blob) are resolved on the SHOWN screen (a room is one
// sheet — never hierarchy-wide, copied sheets repeat uuids), and a replaced member
// rejoins its predecessor's group. Plain AddItem: SKIP_UNDO state, no listener echo.
std::map<std::string, std::vector<std::string>> g_groupDecl;

void relinkGroups( SCH_EDIT_FRAME* aFrame, const std::set<std::string>& aTouched,
                   const std::vector<std::pair<std::string, KIID>>& aRejoin )
{
    SCH_SCREEN* shown = currentScreen( aFrame );

    if( !shown )
        return;

    for( SCH_ITEM* item : shown->Items().OfType( SCH_GROUP_T ) )
    {
        auto* group = static_cast<SCH_GROUP*>( item );
        auto  decl  = g_groupDecl.find( toUtf8( group->m_Uuid.AsString() ) );

        if( decl == g_groupDecl.end() )
            continue;

        bool relevant = aTouched.count( decl->first ) > 0;

        for( size_t i = 0; !relevant && i < decl->second.size(); ++i )
            relevant = aTouched.count( decl->second[i] ) > 0;

        if( !relevant )
            continue;

        for( const std::string& m : decl->second )
        {
            SCH_ITEM* member = resolveOnShown( aFrame, KIID( wxString::FromUTF8( m.c_str() ) ) );

            if( !member || member == group || member->GetParentGroup() == group )
                continue;

            if( EDA_GROUP* old = member->GetParentGroup() )
                old->RemoveItem( member );

            group->AddItem( member );
        }
    }

    for( const auto& [itemId, groupId] : aRejoin )
    {
        SCH_ITEM* member = resolveOnShown( aFrame, KIID( wxString::FromUTF8( itemId.c_str() ) ) );
        SCH_ITEM* group  = resolveOnShown( aFrame, groupId );

        if( member && group && group->Type() == SCH_GROUP_T && !member->GetParentGroup() )
            static_cast<SCH_GROUP*>( group )->AddItem( member );
    }
}

// The number a placed symbol's text shows. The parsed symbol no longer knows it:
// AddHierarchicalReference overwrites it with the first entry, and KiCad saves the entries sorted
// by path.
static wxString referenceText( const std::string& aSexpr )
{
    // Only a placed symbol has a lib_id; definitions in a (lib_symbols …) prelude do not.
    const size_t sym = aSexpr.find( "(lib_id" );

    if( sym == std::string::npos || aSexpr.find( "(lib_id", sym + 1 ) != std::string::npos )
        return wxEmptyString;

    const size_t name = aSexpr.find( "\"Reference\"", sym );
    const size_t open = name == std::string::npos ? name : aSexpr.find( '"', name + 11 );
    const size_t close = open == std::string::npos ? open : aSexpr.find( '"', open + 1 );

    if( close == std::string::npos )
        return wxEmptyString;

    return wxString::FromUTF8( aSexpr.substr( open + 1, close - open - 1 ).c_str() );
}


// What KiCad does for every symbol when it loads a schematic (SCH_SHEET_PATH::
// CheckForMissingSymbolInstances), for one that arrives later: an entry for each path its screen
// is shown at. A child sheet opened by itself is its own root, which a symbol written for the
// project's hierarchy has no entry for; KiCad then saves the bare prefix as its Reference ("C"
// for C206). The entry is copied from the one with the number the item's own text shows, so the
// number does not change; else from this project's, else the first.
static void addMissingInstances( SCH_EDIT_FRAME* aFrame, SCH_SCREEN* aScreen, SCH_ITEM* aItem,
                                 const std::string& aSexpr )
{
    if( !aScreen || aItem->Type() != SCH_SYMBOL_T )
        return;

    auto* sym = static_cast<SCH_SYMBOL*>( aItem );

    // No entries at all: KiCad saves the Reference text as it is.
    if( sym->GetInstances().empty() )
        return;

    const wxString project = aFrame->Prj().GetProjectName();
    const wxString shown = referenceText( aSexpr );

    for( const SCH_SHEET_PATH& path : aFrame->Schematic().Hierarchy() )
    {
        SCH_SYMBOL_INSTANCE instance;

        if( path.LastScreen() != aScreen || sym->GetInstance( instance, path.Path() ) )
            continue;

        const std::vector<SCH_SYMBOL_INSTANCE>& all = sym->GetInstances();
        auto source = std::find_if( all.begin(), all.end(),
                [&]( const SCH_SYMBOL_INSTANCE& i ) { return i.m_Reference == shown; } );

        if( source == all.end() )
            source = std::find_if( all.begin(), all.end(),
                    [&]( const SCH_SYMBOL_INSTANCE& i ) { return i.m_ProjectName == project; } );

        instance = source == all.end() ? all.front() : *source;
        instance.m_ProjectName = project;
        instance.m_Path = path.Path();
        sym->AddHierarchicalReference( instance );
    }
}


void doApplyItems( SCH_EDIT_FRAME* aFrame, const json& aPayload )
{
    if( !applyTargetsShownSheet( aFrame, aPayload ) )
        return;

    // ysync 0012 #2: (a) pending LOCAL intent reaches the doc before a remote
    // root replaces the native item it lives on — a flush queued behind this
    // apply would otherwise diff against a baseline that already contains the
    // remote content and silently drop the user's edit; (b) the payload was
    // rendered when its doc event fired, so resolve it to the doc's latest
    // content now that it actually executes (see resolveItemsWire).
    if( g_flushScheduled )
        flushDiff();

    const json aWire = pcbjam_collab::resolveItemsWire( aPayload );

    SCHEMATIC& sch = aFrame->Schematic();

    s_applyingRemote = true;

    SCH_COMMIT commit( aFrame );
    bool       staged = false;

    std::vector<std::string> touched;   // uuids this apply acts on (targeted rebaseline)

    // Owned by nobody once the SKIP_UNDO commit detaches them — freed after Push
    // (fields are hidden, not detached, so excluded). See doApply.
    std::vector<SCH_ITEM*> removedItems;

    // (replacement uuid, group its predecessor belonged to) — SYNC-04.
    std::vector<std::pair<std::string, KIID>> rejoin;

    // Symbols replaced in place: their new pins may need the connection graph redone.
    std::vector<SCH_SYMBOL*> replacedSymbols;

    for( const json& rid : aWire.value( "removed", json::array() ) )
    {
        KIID id( wxString::FromUTF8( rid.get<std::string>().c_str() ) );

        touched.push_back( rid.get<std::string>() );

        if( SCH_ITEM* item = resolveOnShown( aFrame, id ) )
        {
            commit.Remove( item, currentScreen( aFrame ) );

            if( !ownedByParent( item ) )
                removedItems.push_back( item );

            staged = true;
        }
    }

    auto upsert = [&]( const json& w )
    {
        std::string sexpr = w.value( "sexpr", "" );

        if( sexpr.find_first_not_of( " \t\r\n" ) == std::string::npos )
            return;

        // Parse into a throwaway sheet exactly like clipboard paste does. The screen
        // is heap-allocated and owned by the sheet (freed with it).
        SCH_SHEET   tempSheet;
        SCH_SCREEN* tempScreen = new SCH_SCREEN( &sch );
        tempSheet.SetScreen( tempScreen );

        STRING_LINE_READER reader( sexpr, wxT( "collab-items" ) );
        SCH_IO_KICAD_SEXPR plugin;

        try
        {
            plugin.LoadContent( reader, &tempSheet );
        }
        catch( ... )
        {
            EM_ASM( { console.log( "[collab] eeschema applyItems: blob parse failed" ); } );
            return;
        }

        // Resolve a symbol's LIB_SYMBOL: prefer the blob's own (lib_symbols …) cache
        // (a clipboard-style blob carries it), else the live screen's — peers share
        // the same document so the definition is normally already present.
        auto findLib = [&]( SCH_SYMBOL* aSym ) -> LIB_SYMBOL*
        {
            wxString lookup = aSym->GetLibId().Format().wx_str();

            if( !aSym->UseLibIdLookup() )
                lookup = aSym->GetSchSymbolLibraryName();

            auto& tlibs = tempScreen->GetLibSymbols();
            auto  ti    = tlibs.find( lookup );

            if( ti != tlibs.end() )
                return new LIB_SYMBOL( *ti->second );

            auto& libs = aFrame->GetScreen()->GetLibSymbols();
            auto  li   = libs.find( lookup );

            if( li != libs.end() )
                return new LIB_SYMBOL( *li->second );

            return nullptr;
        };

        std::vector<SCH_ITEM*> loaded;

        for( SCH_ITEM* item : tempScreen->Items() )
            loaded.push_back( item );

        for( SCH_ITEM* item : loaded )
        {
            tempScreen->Remove( item );     // detach: tempSheet's dtor must not free it

            if( item->Type() == SCH_GROUP_T )
                g_groupDecl[toUtf8( item->m_Uuid.AsString() )] = pcbjam_collab::sexprGroupMembers( sexpr );

            if( item->Type() == SCH_SYMBOL_T )
            {
                auto* sym = static_cast<SCH_SYMBOL*>( item );

                if( LIB_SYMBOL* lib = findLib( sym ) )
                    sym->SetLibSymbol( lib );

                addMissingInstances( aFrame, currentScreen( aFrame ), sym, sexpr );
            }

            SCH_ITEM* existing = resolveOnShown( aFrame, item->m_Uuid );

            // Update IN PLACE when the kinds match (pcbnew twin, sync audit SYNC-08):
            // the live object keeps its identity, so the local undo stack's pickers —
            // which point at it — stay valid; replacing it freed what they pointed at.
            // Same sequence as SCH_COMMIT::Revert's CHT_MODIFY (view out, swap, R-tree
            // update, symbol pins + connection graph, view back in). Groups keep the
            // replace + relink path: a swap would move their member sets.
            if( existing && existing->Type() == item->Type() && item->Type() != SCH_GROUP_T )
            {
                SCH_SCREEN*  screen = currentScreen( aFrame );
                KIGFX::VIEW* view   = aFrame->GetCanvas()->GetView();

                commit.Modify( existing, screen );
                view->Remove( existing );
                existing->SwapItemData( item );     // `item` now holds the OLD data
                screen->Update( existing );

                if( existing->Type() == SCH_SYMBOL_T )
                {
                    static_cast<SCH_SYMBOL*>( existing )->UpdatePins();
                    replacedSymbols.push_back( static_cast<SCH_SYMBOL*>( existing ) );

                    CONNECTION_GRAPH* graph = sch.ConnectionGraph();
                    auto*             old   = static_cast<SCH_SYMBOL*>( item );
                    graph->RemoveItem( old );

                    for( SCH_PIN* pin : old->GetPins() )
                        graph->RemoveItem( pin );
                }

                view->Add( existing );
                removedItems.push_back( item );     // freed after Push
                touched.push_back( toUtf8( existing->m_Uuid.AsString() ) );
                staged = true;
                continue;
            }

            if( existing )
            {
                // SYNC-04: the replacement rejoins its predecessor's group after Push.
                if( EDA_GROUP* group = existing->GetParentGroup() )
                    rejoin.emplace_back( toUtf8( item->m_Uuid.AsString() ), group->AsEdaItem()->m_Uuid );

                commit.Remove( existing, currentScreen( aFrame ) );

                if( !ownedByParent( existing ) )
                    removedItems.push_back( existing );
            }

            item->SetParent( &sch );
            touched.push_back( toUtf8( item->m_Uuid.AsString() ) );
            commit.Add( item, aFrame->GetScreen() );
            staged = true;
        }
    };

    for( const json& w : aWire.value( "added", json::array() ) )
        upsert( w );
    for( const json& w : aWire.value( "changed", json::array() ) )
        upsert( w );

    // SKIP_UNDO: remote applies never land on the local undo stack (see doApply).
    if( staged )
        commit.Push( wxT( "Collaborative edit (items)" ), SKIP_UNDO );

    reconnectReplacedSymbols( aFrame, replacedSymbols );

    for( SCH_ITEM* item : removedItems )
        delete item;

    relinkGroups( aFrame, std::set<std::string>( touched.begin(), touched.end() ), rejoin );

    // Fold ONLY the applied uuids into the baseline (echo suppression), then flush:
    // anything else that now differs — a concurrent local edit, the connectivity
    // cleanup this apply's Push produced — broadcasts as a normal local diff
    // instead of being swallowed (bug 05).
    rebaselineTouched( aFrame, touched );
    s_applyingRemote = false;
    scheduleFlush();
}

// ── Plugin edits (plugins 0023) ──────────────────────────────────────────────
// The schematic twin of pcbnew's doPluginEdit: a plugin's create / change / delete of items on
// the SHOWN sheet as ONE local SCH_COMMIT. Undoable, broadcast by the collab listener like any
// local edit, all or nothing.

// Sheet items a plugin may create, change or delete (0023). Sheets and sheet pins are out:
// they link files.
bool pluginEditableType( KICAD_T aType )
{
    switch( aType )
    {
    case SCH_SYMBOL_T:
    case SCH_LINE_T:
    case SCH_BUS_WIRE_ENTRY_T:
    case SCH_BUS_BUS_ENTRY_T:
    case SCH_JUNCTION_T:
    case SCH_NO_CONNECT_T:
    case SCH_LABEL_T:
    case SCH_GLOBAL_LABEL_T:
    case SCH_HIER_LABEL_T:
    case SCH_DIRECTIVE_LABEL_T:
    case SCH_TEXT_T:
    case SCH_TEXTBOX_T:
    case SCH_SHAPE_T:
        return true;
    default:
        return false;
    }
}

// One plugin item, parsed like clipboard paste into a throwaway sheet with the request's
// library symbols in front: exactly one editable item. A symbol needs its LIB_SYMBOL from
// those or from the shown sheet.
SCH_ITEM* parsePluginItem( SCH_EDIT_FRAME* aFrame, const std::string& aSexpr, const std::string& aLibs )
{
    SCH_SHEET   tempSheet;
    SCH_SCREEN* tempScreen = new SCH_SCREEN( &aFrame->Schematic() );   // owned by tempSheet
    tempSheet.SetScreen( tempScreen );

    STRING_LINE_READER reader( aLibs + aSexpr, wxT( "plugin-edit" ) );
    SCH_IO_KICAD_SEXPR plugin;

    try
    {
        plugin.LoadContent( reader, &tempSheet );
    }
    catch( ... )
    {
        return nullptr;
    }

    std::vector<SCH_ITEM*> loaded;

    for( SCH_ITEM* item : tempScreen->Items() )
        loaded.push_back( item );

    if( loaded.size() != 1 || !pluginEditableType( loaded[0]->Type() ) )
        return nullptr;                     // tempSheet frees what it loaded

    SCH_ITEM* item = loaded[0];

    if( item->Type() == SCH_SYMBOL_T )
    {
        auto*    sym = static_cast<SCH_SYMBOL*>( item );
        wxString lookup = sym->UseLibIdLookup() ? wxString( sym->GetLibId().Format().wx_str() )
                                                : sym->GetSchSymbolLibraryName();
        LIB_SYMBOL* lib = nullptr;
        auto&       tlibs = tempScreen->GetLibSymbols();
        auto&       libs = aFrame->GetScreen()->GetLibSymbols();

        if( auto ti = tlibs.find( lookup ); ti != tlibs.end() )
            lib = new LIB_SYMBOL( *ti->second );
        else if( auto li = libs.find( lookup ); li != libs.end() )
            lib = new LIB_SYMBOL( *li->second );

        if( !lib )
            return nullptr;

        sym->SetLibSymbol( lib );
    }

    tempScreen->Remove( item );             // detach: tempSheet's dtor must not free it
    return item;
}

// Held by a collaborator: the item or any of its children (a symbol's pins and fields), since
// replacing or removing the item rewrites them too.
bool pluginHeld( SCH_ITEM* aItem )
{
    bool held = PCBJAM_REMOTE_LOCK::IsLocked( aItem->m_Uuid );

    aItem->RunOnChildren(
            [&]( SCH_ITEM* aChild ) { held = held || PCBJAM_REMOTE_LOCK::IsLocked( aChild->m_Uuid ); },
            RECURSE_MODE::NO_RECURSE );

    return held;
}

// A plugin item's children (pins, fields) keep their ids only where they name a child of the
// item they replace (none for a new item), once each; the rest get fresh ids, as paste does. An
// id copied from another symbol would otherwise exist twice on the sheet.
void freshChildIds( SCH_ITEM* aParsed, SCH_ITEM* aExisting )
{
    std::set<KIID> own;

    if( aExisting )
        aExisting->RunOnChildren( [&]( SCH_ITEM* aChild ) { own.insert( aChild->m_Uuid ); },
                                  RECURSE_MODE::NO_RECURSE );

    aParsed->RunOnChildren(
            [&]( SCH_ITEM* aChild )
            {
                if( !own.erase( aChild->m_Uuid ) )
                    const_cast<KIID&>( aChild->m_Uuid ) = KIID();
            },
            RECURSE_MODE::NO_RECURSE );
}

json doPluginEdit( SCH_EDIT_FRAME* aFrame, const json& aReq )
{
    using pcbjam_plugin_edit::error;

    if( pcbjam_open::busy() )
        return error( "BUSY" );

    // The person is in the middle of a tool (a move, a wire): not "opening a file".
    if( !aFrame->ToolStackIsEmpty() )
        return error( "TOOL_ACTIVE" );

    if( PCBJAM_READ_ONLY::IsReadOnly() )
        return error( "READ_ONLY" );

    SCH_SCREEN* screen = currentScreen( aFrame );

    if( !screen )
        return error( "NO_EDITOR" );

    // Local intent from before this edit reaches the doc as its own diff first.
    if( g_flushScheduled )
        flushDiff();

    std::string libs;

    for( const json& l : aReq.value( "libSymbols", json::array() ) )
    {
        const std::string& text = l.get_ref<const std::string&>();
        const size_t       first = text.find_first_not_of( " \t\r\n" );

        if( first == std::string::npos || text.compare( first, 7, "(symbol" ) != 0 )
            return error( "INVALID" );

        libs += text + "\n";
    }

    if( !libs.empty() )
        libs = "(lib_symbols\n" + libs + ")\n";

    SCHEMATIC&             sch = aFrame->Schematic();
    json                   held = json::array(), missing = json::array();
    std::set<std::string>  ids;
    std::vector<SCH_ITEM*> removing;

    struct UPSERT
    {
        SCH_ITEM* parsed;
        SCH_ITEM* existing;
    };

    std::vector<UPSERT> upserts;
    auto discard = [&]() { for( UPSERT& u : upserts ) delete u.parsed; };

    for( const json& rid : aReq.value( "remove", json::array() ) )
    {
        const std::string id = rid.get<std::string>();

        if( !ids.insert( id ).second )
            return error( "INVALID", json::array( { id } ) );

        SCH_ITEM* item = resolveOnShown( aFrame, KIID( wxString::FromUTF8( id.c_str() ) ) );

        if( !item )
            missing.push_back( id );
        else if( !pluginEditableType( item->Type() ) )
            return error( "INVALID", json::array( { id } ) );   // fields and pins change through their symbol
        else if( pluginHeld( item ) )
            held.push_back( id );
        else
            removing.push_back( item );
    }

    for( const json& u : aReq.value( "upsert", json::array() ) )
    {
        SCH_ITEM* parsed = parsePluginItem( aFrame, u.value( "sexpr", "" ), libs );

        if( !parsed )
        {
            discard();
            return error( "INVALID" );
        }

        const std::string id = toUtf8( parsed->m_Uuid.AsString() );
        SCH_ITEM*         existing = resolveOnShown( aFrame, parsed->m_Uuid );

        // One entry per id; an id keeps its item type.
        if( !ids.insert( id ).second || ( existing && existing->Type() != parsed->Type() ) )
        {
            delete parsed;
            discard();
            return error( "INVALID", json::array( { id } ) );
        }

        if( existing && pluginHeld( existing ) )
            held.push_back( id );

        freshChildIds( parsed, existing );
        addMissingInstances( aFrame, screen, parsed, u.value( "sexpr", "" ) );
        upserts.push_back( { parsed, existing } );
    }

    if( !missing.empty() || !held.empty() )
    {
        discard();
        return missing.empty() ? error( "HELD", held ) : error( "MISSING", missing );
    }

    SCH_COMMIT               commit( aFrame );
    std::vector<SCH_ITEM*>   oldImages;   // swap leftovers holding the OLD data, freed after Push
    std::vector<SCH_SYMBOL*> replacedSymbols;   // their new pins may need the graph redone
    json                   added = json::array(), changed = json::array(), removed = json::array();
    KIGFX::VIEW*           view = aFrame->GetCanvas()->GetView();

    for( SCH_ITEM* item : removing )
    {
        removed.push_back( toUtf8( item->m_Uuid.AsString() ) );
        commit.Remove( item, screen );    // the undo stack owns it now
    }

    for( UPSERT& u : upserts )
    {
        const std::string id = toUtf8( u.parsed->m_Uuid.AsString() );

        if( u.existing )
        {
            // In place, as doApplyItems does (SYNC-08): the live object keeps its identity, so
            // earlier undo pickers stay valid. Same sequence as SCH_COMMIT::Revert's CHT_MODIFY.
            commit.Modify( u.existing, screen );
            view->Remove( u.existing );
            u.existing->SwapItemData( u.parsed );   // `parsed` now holds the OLD data
            screen->Update( u.existing );

            if( u.existing->Type() == SCH_SYMBOL_T )
            {
                static_cast<SCH_SYMBOL*>( u.existing )->UpdatePins();
                replacedSymbols.push_back( static_cast<SCH_SYMBOL*>( u.existing ) );

                CONNECTION_GRAPH* graph = sch.ConnectionGraph();
                auto*             old = static_cast<SCH_SYMBOL*>( u.parsed );
                graph->RemoveItem( old );

                for( SCH_PIN* pin : old->GetPins() )
                    graph->RemoveItem( pin );
            }

            view->Add( u.existing );
            oldImages.push_back( u.parsed );
            changed.push_back( id );
        }
        else
        {
            u.parsed->SetParent( &sch );
            commit.Add( u.parsed, screen );
            added.push_back( id );
        }
    }

    commit.Push( wxString::FromUTF8( aReq.value( "label", std::string( "Plugin edit" ) ).c_str() ) );

    reconnectReplacedSymbols( aFrame, replacedSymbols );

    for( SCH_ITEM* old : oldImages )
        delete old;

    return json{ { "status", "applied" }, { "added", added }, { "changed", changed }, { "removed", removed } };
}

// Test/PoC move (the SCH_COMMIT body for kicadCollabTestMoveFirst, deferred via CallAfter).
void collabTestMove( SCH_EDIT_FRAME* aFrame, SCH_ITEM* aItem, SCH_SCREEN* aScreen, int aDx,
                     int aDy )
{
    SCH_COMMIT commit( aFrame );
    commit.Modify( aItem, aScreen );
    aItem->Move( VECTOR2I( aDx, aDy ) );
    commit.Push( wxT( "Collab test move" ) );
}

} // namespace


// JS → C++. Apply a remote per-item delta by uuid, through SCH_COMMIT so connectivity/
// ERC/hierarchy recompute the same way a UI edit would (0003 §apply).
//
// SCH_COMMIT must run on the editor's main loop, not on this embind ccall or an
// emscripten_async_call/setTimeout callback: wxEvtHandler::CallAfter queues onto the
// app's pending-event list, which the wasm main loop drains every frame via
// ProcessPendingEvents() (src/wasm/evtloop.cpp) — i.e. the exact context real UI edits
// run in. So defer the whole mutation there.
void schCollabApply( std::string aJson )
{
    // Open-in-flight guard (open_gate.h): never touch the model while a
    // kicadOpenFile chain is suspended mid-load — commits/virtuals would walk
    // a half-built schematic mid-mutation.
    // Callers gate on kicadOpenFileBusy; fuzzed by tests/kicad/collab-load-fuzz.spec.ts.
    if( pcbjam_open::busy() )
        return;

    json delta = json::parse( aJson, nullptr, /*allow_exceptions*/ false );

    if( delta.is_discarded() )
        return;

    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return;

    // Defer to the editor's main loop + apply coroutine (runOnCoroutine) so SCH_COMMIT runs
    // like a normal edit: a commit body that suspends (connectivity/GAL work) returns early
    // from COROUTINE::Call, so applies must serialize with each other and with local edits
    // or they interleave on shared commit/listener state. (0007, drift-trio #10.)
    pcbjam_collab::runOnCoroutine( fr, [fr, delta]() { doApply( fr, delta ); } );
}


// JS pull of the full current model as an all-"added" delta (seed/baseline). Also
// registers the change listener on first call.
std::string schCollabSnapshot()
{
    if( pcbjam_open::busy() ) // open in flight (open_gate.h) — see schCollabApply
        return json{ { "added", json::array() }, { "changed", json::array() },
                     { "removed", json::array() } }.dump();

    ensureBridge();
    json added = snapshotItems( schFrame() );

    // Seed the diff baseline to exactly the model we're handing out, so the first local edit
    // diffs against this snapshot (and we don't re-broadcast the whole model).
    rebaseline();

    return json{ { "added", added }, { "changed", json::array() },
                 { "removed", json::array() } }.dump();
}


// JS → C++, v2 items wire. Same CallAfter + COROUTINE context as kicadCollabApply
// (LoadContent + SCH_COMMIT must run where native edits run).
void schCollabApplyItems( std::string aJson )
{
    if( pcbjam_open::busy() ) // open in flight (open_gate.h) — see schCollabApply
        return;

    json wire = json::parse( aJson, nullptr, /*allow_exceptions*/ false );

    if( wire.is_discarded() )
        return;

    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return;

    pcbjam_collab::runOnCoroutine( fr, [fr, wire]() { doApplyItems( fr, wire ); } );
}


// JS pull of the ACTIVE screen's model as an all-"added" v2 items wire: one clipboard-
// style blob per item on the current sheet (one collab room == one .kicad_sch screen).
// Registers the listener + rebaselines exactly like kicadCollabSnapshot.
std::string schCollabSnapshotItems()
{
    if( pcbjam_open::busy() ) // open in flight (open_gate.h) — see schCollabApply
        return json{ { "added", json::array() }, { "changed", json::array() },
                     { "removed", json::array() } }.dump();

    SCH_EDIT_FRAME* fr = schFrame();

    json added = json::array();

    if( fr )
    {
        ensureBridge();

        if( SCH_SCREEN* screen = currentScreen( fr ) )
        {
            for( SCH_ITEM* item : screen->Items() )
            {
                // Same exclusions as snapshotByUuid/blobFor: markers are not
                // document content, and an empty blob (unformattable type)
                // must never seed a hollow envelope.
                if( item->Type() == SCH_MARKER_T )
                    continue;

                std::string sexpr = itemBlob( fr, item );

                if( sexpr.empty() )
                    continue;

                added.push_back( json{ { "sexpr", sexpr }, { "parent", nullptr } } );
            }
        }

        rebaseline();
        schNoteHeader( fr ); // the header this snapshot agrees on (WP4 / S3)
        schNoteEmbedded( fr ); // …and the embedded fonts (embedded_sync.h)
        g_schLastProject = schProjectText( fr ); // …and the project settings (WP5)
    }

    return json{ { "added", added }, { "changed", json::array() },
                 { "removed", json::array() } }.dump();
}


// Test/PoC helper: move the first schematic item by (dx,dy) IU via a real SCH_COMMIT,
// firing the listener — a deterministic local edit for the two-tab demo / e2e.
// Returns the moved item's uuid.
std::string schCollabTestMoveFirst( int aDx, int aDy )
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return "";

    SCHEMATIC& sch = fr->Schematic();

    for( const SCH_SHEET_PATH& path : sch.Hierarchy() )
    {
        SCH_SCREEN* screen = const_cast<SCH_SHEET_PATH&>( path ).LastScreen();

        if( !screen )
            continue;

        for( SCH_ITEM* item : screen->Items() )
        {
            fr->CallAfter( [fr, item, screen, aDx, aDy]() { collabTestMove( fr, item, screen, aDx, aDy ); } );
            return toUtf8( item->m_Uuid.AsString() );
        }
    }

    return "";
}


// Outcome of a deferred update-from-library run → window event
// `pcbjam:lib-update-done` {ok, updated, missing[]} (libs 0017 §2c).
static void emitLibUpdateDone( int aUpdated, const std::vector<std::string>& aMissing )
{
    nlohmann::json j;
    j["ok"] = true;
    j["updated"] = aUpdated;
    j["missing"] = aMissing;
    std::string s = j.dump();
    EM_ASM( {
        if( typeof window !== 'undefined' )
            window.dispatchEvent( new CustomEvent( 'pcbjam:lib-update-done',
                                                   { detail: JSON.parse( UTF8ToString( $0 ) ) } ) );
    }, s.c_str() );
}

// How many placed instances of a library symbol the open schematic holds —
// the JS lib-sync bridge asks after a remote lib update so the editor chrome
// can warn "a symbol you are using changed" (placed SCH_SYMBOLs keep their
// embedded copy across a lib reload, so the user must update explicitly).
// Counts across all unique screens of the hierarchy; 0 without a schematic
// frame (symbol editor / viewer sessions).
// Re-read the named library symbols into every placed instance — the headless
// core of Tools ▸ Update Symbols from Library… (DIALOG_CHANGE_SYMBOLS::
// processSymbols with the dialog's defaults: keep field text/positions, take
// the new body/pins/attributes), scoped to `aNamesJson` of `aLibNickname`.
// Runs as a normal SCH_COMMIT on the frame's coroutine so peers receive it as
// an ordinary edit. Returns {ok, updated, missing[]}. (libs 0017 §2c)
std::string schUpdateFromLibrary( std::string aLibNickname, std::string aNamesJson )
{
    nlohmann::json  out;
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
    {
        out["ok"] = false;
        out["error"] = "no schematic frame";
        return out.dump();
    }

    std::set<wxString> names;

    try
    {
        for( const auto& n : nlohmann::json::parse( aNamesJson ) )
            names.insert( wxString::FromUTF8( n.get<std::string>().c_str() ) );
    }
    catch( ... )
    {
        out["ok"] = false;
        out["error"] = "bad names";
        return out.dump();
    }

    const wxString           lib = wxString::FromUTF8( aLibNickname.c_str() );
    pcbjam_collab::runOnCoroutine( fr, [fr, lib, names]()
    {
        int                      updated = 0;
        std::vector<std::string> missing;
        SCH_COMMIT               commit( fr );
        SCH_SCREENS screens( fr->Schematic().Root() );

        for( SCH_SCREEN* screen = screens.GetFirst(); screen; screen = screens.GetNext() )
        {
            std::vector<SCH_SYMBOL*> targets;

            for( SCH_ITEM* item : screen->Items().OfType( SCH_SYMBOL_T ) )
            {
                SCH_SYMBOL*   sym = static_cast<SCH_SYMBOL*>( item );
                const LIB_ID& id = sym->GetLibId();

                if( wxString( id.GetLibNickname() ) == lib && names.count( wxString( id.GetLibItemName() ) ) )
                    targets.push_back( sym );
            }

            for( SCH_SYMBOL* sym : targets )
            {
                LIB_SYMBOL* libSymbol = fr->GetLibSymbol( sym->GetLibId() );

                if( !libSymbol )
                {
                    missing.push_back( std::string( sym->GetLibId().Format().c_str() ) );
                    continue;
                }

                std::unique_ptr<LIB_SYMBOL> flattened = libSymbol->Flatten();

                if( flattened->GetUnitCount() < sym->GetUnit() )
                {
                    missing.push_back( std::string( sym->GetLibId().Format().c_str() ) );
                    continue;
                }

                // Same order as the dialog: remove, record, swap the lib symbol,
                // re-append (the screen's RTree + connectivity re-index).
                screen->Remove( sym );
                commit.Modified( sym, static_cast<SCH_SYMBOL*>( sym->Clone() ), screen );
                sym->SetLibSymbol( flattened.release() );
                sym->SetExcludedFromSim( sym->GetLibSymbolRef()->GetExcludedFromSim() );
                sym->SetExcludedFromBOM( sym->GetLibSymbolRef()->GetExcludedFromBOM() );
                sym->SetExcludedFromBoard( sym->GetLibSymbolRef()->GetExcludedFromBoard() );
                sym->SetShowPinNames( sym->GetLibSymbolRef()->GetShowPinNames() );
                sym->SetShowPinNumbers( sym->GetLibSymbolRef()->GetShowPinNumbers() );
                sym->SetSchSymbolLibraryName( wxEmptyString );
                screen->Append( sym );
                updated++;
            }
        }

        commit.Push( wxT( "Update symbols from library" ) );
        fr->GetCanvas()->Refresh();

        // The Symbol Editor's own copy (libs 0019 F3): re-open it from the
        // fresh library when unmodified; report and leave it with local edits.
        if( SYMBOL_EDIT_FRAME* se = dynamic_cast<SYMBOL_EDIT_FRAME*>(
                    fr->Kiway().Player( FRAME_SCH_SYMBOL_EDITOR, false ) ) )
        {
            if( LIB_SYMBOL* cur = se->GetCurSymbol() )
            {
                const wxString curName = cur->GetName();

                if( se->GetCurLib() == lib && names.count( curName ) )
                {
                    const LIB_ID id( lib, curName );

                    if( se->IsContentModified() )
                        missing.push_back( std::string( id.Format().c_str() )
                                           + " (open in the Symbol Editor with unsaved edits — save or revert it first)" );
                    else
                        se->LoadSymbol( id, 1, 1 );
                }
            }
        }

        emitLibUpdateDone( updated, missing );
    } );

    // The body runs deferred on the frame's coroutine (runOnCoroutine =
    // CallAfter): the caller awaits the `pcbjam:lib-update-done` window event
    // for the outcome.
    out["ok"] = true;
    out["queued"] = true;
    return out.dump();
}

// Standalone-eeschema shape of kicadUpdateFromLibrary(kind, lib, namesJson).
static std::string schUpdateFromLibraryShim( std::string aKind, std::string aLib, std::string aNames )
{
    if( aKind != "symbol" )
        return "{\"ok\":false,\"error\":\"kind not handled by this editor\"}";

    return schUpdateFromLibrary( aLib, aNames );
}

int schLibsSymbolUsage( std::string aLibNickname, std::string aSymbolName )
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return 0;

    const LIB_ID target( wxString::FromUTF8( aLibNickname.c_str() ),
                         wxString::FromUTF8( aSymbolName.c_str() ) );

    int         count = 0;
    SCH_SCREENS screens( fr->Schematic().Root() );

    for( SCH_SCREEN* screen = screens.GetFirst(); screen; screen = screens.GetNext() )
    {
        for( SCH_ITEM* item : screen->Items().OfType( SCH_SYMBOL_T ) )
        {
            if( static_cast<SCH_SYMBOL*>( item )->GetLibId() == target )
                count++;
        }
    }

    // The Symbol Editor's open copy counts as "used" too (libs 0019 F3).
    if( SYMBOL_EDIT_FRAME* se = dynamic_cast<SYMBOL_EDIT_FRAME*>(
                fr->Kiway().Player( FRAME_SCH_SYMBOL_EDITOR, false ) ) )
    {
        if( LIB_SYMBOL* cur = se->GetCurSymbol() )
        {
            if( se->GetCurLib() == wxString( target.GetLibNickname() )
                && cur->GetName() == wxString( target.GetLibItemName() ) )
                count++;
        }
    }

    return count;
}


// Test helper: read an item's position by uuid as "x,y" (internal units).
std::string schCollabGetPos( std::string aId )
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return "";

    KIID id( wxString::FromUTF8( aId.c_str() ) );

    if( SCH_ITEM* item = fr->Schematic().ResolveItem( id, nullptr, /*allowNull*/ true ) )
    {
        VECTOR2I p = item->GetPosition();
        return std::to_string( p.x ) + "," + std::to_string( p.y );
    }

    return "";
}


// Guide overlay (overlay-system 0002 M3): the bounding box of an item on the
// CURRENT sheet, as {"x","y","w","h"} in IU; "" when it is not on this sheet
// (an `item:<uuid>` target elsewhere in the hierarchy is simply not visible).
std::string schItemBBox( std::string aId )
{
    SCH_SCREEN* screen = currentScreen( schFrame() );

    if( !screen )
        return "";

    KIID id( wxString::FromUTF8( aId.c_str() ) );

    for( SCH_ITEM* item : screen->Items() )
    {
        if( item->m_Uuid != id )
            continue;

        BOX2I bb = item->GetBoundingBox();
        json  out = { { "x", bb.GetX() }, { "y", bb.GetY() }, { "w", bb.GetWidth() }, { "h", bb.GetHeight() } };
        return out.dump();
    }

    return "";
}


// Guide overlay (overlay-system 0002 M4, 0003 phase 1): the symbols placed on
// the CURRENT sheet as [{"uuid","libId","ref","value","footprint","angle",
// "mirror","x","y"}] — ref, value and footprint as shown on this sheet
// instance; angle 0/90/180/270 and mirror "x"/"y"/"" as the symbol's
// orientation (0005: "rotate the resistor" is a state a tour can check); x/y
// its anchor in world IU. A pure read — unlike kicadCollabSnapshotItems,
// which formats every item and rebaselines the collab differ, so it must not
// be polled by anything but the collab bridge.
std::string schSheetSymbols()
{
    json out = json::array();

    SCH_EDIT_FRAME* fr = schFrame();
    SCH_SCREEN*     screen = currentScreen( fr );

    if( !screen )
        return out.dump();

    const SCH_SHEET_PATH& path = fr->GetCurrentSheet();

    for( SCH_ITEM* item : screen->Items().OfType( SCH_SYMBOL_T ) )
    {
        auto* sym = static_cast<SCH_SYMBOL*>( item );
        int   angle = 0;

        switch( sym->GetOrientationProp() )
        {
        case SYMBOL_ORIENTATION_PROP::SYMBOL_ANGLE_90:  angle = 90;  break;
        case SYMBOL_ORIENTATION_PROP::SYMBOL_ANGLE_180: angle = 180; break;
        case SYMBOL_ORIENTATION_PROP::SYMBOL_ANGLE_270: angle = 270; break;
        default:                                        angle = 0;   break;
        }

        const char*    mirror = sym->GetMirrorX() ? "x" : sym->GetMirrorY() ? "y" : "";
        const VECTOR2I pos = sym->GetPosition();

        out.push_back( { { "uuid", toUtf8( sym->m_Uuid.AsString() ) },
                         { "libId", toUtf8( sym->GetLibId().Format().wx_str() ) },
                         { "ref", toUtf8( sym->GetRef( &path ) ) },
                         { "value", toUtf8( sym->GetValue( false, &path, false ) ) },
                         { "footprint", toUtf8( sym->GetFootprintFieldText( false, &path, false ) ) },
                         { "angle", angle },
                         { "mirror", mirror },
                         { "x", pos.x },
                         { "y", pos.y } } );
    }

    return out.dump();
}


// 0003 phase 1: the schematic's connectivity as seen from the CURRENT sheet —
// [{"net", "pins":[{"uuid","ref","libId","pin","name","noConnect"}]}] for
// every net with at least one symbol pin on this sheet. Modelled on
// NETLIST_EXPORTER_XML::makeListOfNets: the connection graph's net map, one
// entry per net name, subgraphs filtered to the shown sheet. Power symbols
// name their net ("+5V") but their own pins (refs "#PWR…") are left out.
// `noConnect`: the pin's subgraph carries a no-connect marker. A pure read —
// every commit (local or collab apply) already ran RecalculateConnections.
std::string schSheetNets()
{
    json out = json::array();

    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr || !currentScreen( fr ) )
        return out.dump();

    const SCH_SHEET_PATH& shown = fr->GetCurrentSheet();

    for( const auto& [key, subgraphs] : fr->Schematic().ConnectionGraph()->GetNetMap() )
    {
        json pins = json::array();

        for( CONNECTION_SUBGRAPH* subgraph : subgraphs )
        {
            if( !subgraph || subgraph->GetSheet() != shown )
                continue;

            const bool nc = subgraph->GetNoConnect()
                            && subgraph->GetNoConnect()->Type() == SCH_NO_CONNECT_T;

            for( SCH_ITEM* item : subgraph->GetItems() )
            {
                if( item->Type() != SCH_PIN_T )
                    continue;

                auto* pin = static_cast<SCH_PIN*>( item );
                auto* sym = dynamic_cast<SCH_SYMBOL*>( pin->GetParentSymbol() );

                if( !sym )
                    continue;

                wxString ref = sym->GetRef( &shown );

                if( ref.StartsWith( wxT( "#" ) ) )
                    continue;

                pins.push_back( { { "uuid", toUtf8( sym->m_Uuid.AsString() ) },
                                  { "ref", toUtf8( ref ) },
                                  { "libId", toUtf8( sym->GetLibId().Format().wx_str() ) },
                                  { "pin", toUtf8( pin->GetShownNumber() ) },
                                  { "name", toUtf8( pin->GetShownName() ) },
                                  { "noConnect", nc } } );
            }
        }

        if( !pins.empty() )
            out.push_back( { { "net", toUtf8( UnescapeString( key.Name ) ) }, { "pins", pins } } );
    }

    return out.dump();
}


// Live simulation: every symbol of the whole hierarchy with its fields and its
// pins' SPICE node names (sim_symbols.h). A pure read. It needs the change listener: the
// listener keeps a symbol's pins in the connection graph across undo and redo
// (scheduleReconnect).
std::string schSimSymbols()
{
    ensureBridge();
    return pcbjam_sim::symbols( schFrame() );
}


// Live simulation: KiCad's SPICE netlist of the whole hierarchy, every statement marked
// with the symbol it belongs to (sim_netlist.h). A read.
std::string schSimNetlist()
{
    ensureBridge();     // see schSimSymbols
    return pcbjam_sim::netlist( schFrame() );
}


// Live simulation: where the symbols of the open sheet are, for the widgets the page puts
// on them (sim_places.h). A pure read.
std::string schSimPlaces()
{
    return pcbjam_sim::places( schFrame() );
}


// A button of the page on the schematic editor's top toolbar, through KiCad's own way for
// plugin buttons (host_toolbar_button.h). Live simulation's Play is the first.
bool schToolbarButton( const std::string& aId, const std::string& aTooltip, const std::string& aIcon )
{
    return pcbjam_toolbar::setButton( PLUGIN_ACTION_SCOPE::SCHEMATIC, aId, aTooltip, aIcon );
}


// ── ysync-review repro hooks ─────────────────────────────────────────────────
// Local-edit test hooks for the ysync-review repro e2e (docs/features/
// ysync-review on the ysync-review branch): each drives a REAL SCH_COMMIT via
// CallAfter + COROUTINE (the doApply wrapping), so the SCHEMATIC_LISTENER →
// flushDiff emit path runs exactly as for a UI edit. Each returns false when
// the uuid doesn't resolve, letting the spec distinguish "hook missed the
// item" from "differ missed the edit" (bug 04).

// Delete an item by uuid via a real SCH_COMMIT.
bool schCollabTestRemoveItem( std::string aId )
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return false;

    SCH_SHEET_PATH path;
    SCH_ITEM* item = fr->Schematic().ResolveItem( KIID( wxString::FromUTF8( aId.c_str() ) ),
                                                  &path, /*allowNull*/ true );

    if( !item )
        return false;

    SCH_SCREEN* screen = path.LastScreen();

    pcbjam_collab::runOnCoroutine( fr, [fr, item, screen]() {
        SCH_COMMIT commit( fr );
        commit.Remove( item, screen );
        commit.Push( wxT( "Collab test remove" ) );
    } );

    return true;
}

// Rotate an item in place (aDeg snapped to 90° CCW steps) — bug 04: a symbol's
// GetPosition() is unchanged by an in-place rotation and its json carries no
// orientation, so the rotation is invisible to the scalar differ.
bool schCollabTestRotateItem( std::string aId, double aDeg )
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return false;

    SCH_SHEET_PATH path;
    SCH_ITEM* item = fr->Schematic().ResolveItem( KIID( wxString::FromUTF8( aId.c_str() ) ),
                                                  &path, /*allowNull*/ true );

    if( !item )
        return false;

    SCH_SCREEN* screen = path.LastScreen();
    int         steps = ( (int) ( aDeg / 90.0 + ( aDeg >= 0 ? 0.5 : -0.5 ) ) % 4 + 4 ) % 4;

    pcbjam_collab::runOnCoroutine( fr, [fr, item, screen, steps]() {
        SCH_COMMIT commit( fr );
        commit.Modify( item, screen );

        for( int i = 0; i < steps; ++i )
            item->Rotate( item->GetPosition(), /*aRotateCCW*/ true );

        commit.Push( wxT( "Collab test rotate" ) );
    } );

    return true;
}

// Run Edit>Undo / read the undo depth — miss 09; frame-generic, collab_common.h.
bool schCollabTestUndo()
{
    return pcbjam_collab::testUndo( schFrame() );
}

int schCollabTestUndoDepth()
{
    return pcbjam_collab::testUndoDepth( schFrame() );
}

// Set a symbol's Value field text — bug 04: fields live inside the symbol (not
// in screen->Items()) and the symbol json carries no field text, so the most
// common schematic edit after moving things never syncs.
bool schCollabTestSetFieldText( std::string aId, std::string aText )
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return false;

    SCH_SHEET_PATH path;
    SCH_ITEM* item = fr->Schematic().ResolveItem( KIID( wxString::FromUTF8( aId.c_str() ) ),
                                                  &path, /*allowNull*/ true );

    if( !item || item->Type() != SCH_SYMBOL_T )
        return false;

    SCH_SYMBOL* sym = static_cast<SCH_SYMBOL*>( item );
    SCH_SCREEN* screen = path.LastScreen();
    wxString    text = wxString::FromUTF8( aText.c_str() );

    pcbjam_collab::runOnCoroutine( fr, [fr, sym, screen, text]() {
        SCH_COMMIT commit( fr );
        commit.Modify( sym, screen );
        sym->SetValueFieldText( text );
        commit.Push( wxT( "Collab test field text" ) );
    } );

    return true;
}


// 2026-09-29 sync audit: one real commit over explicitly named screens.
// Resolving by (filename, uuid) lets the test exercise copied-sheet collisions
// in the production dirty collector without reproducing that bug in the driver.
int schCollabTestAuditFields( std::string aJson )
{
    SCH_EDIT_FRAME* fr = schFrame();
    json edits = json::parse( aJson, nullptr, false );
    if( !fr || !edits.is_array() )
        return -1;
    struct Edit { SCH_SYMBOL* symbol; SCH_SCREEN* screen; wxString value; };
    std::vector<Edit> targets;
    SCH_SCREENS screens( fr->Schematic().Root() );
    for( const auto& edit : edits )
    {
        if( !edit.is_object() || !edit.contains( "sheet" ) || !edit.contains( "uuid" )
            || !edit.contains( "value" ) )
            return -1;
        const std::string file = edit["sheet"].get<std::string>();
        const std::string id = edit["uuid"].get<std::string>();
        bool found = false;
        for( SCH_SCREEN* screen = screens.GetFirst(); screen; screen = screens.GetNext() )
        {
            if( toUtf8( screen->GetFileName() ) != file )
                continue;
            for( SCH_ITEM* item : screen->Items() )
            {
                if( item->Type() == SCH_SYMBOL_T && toUtf8( item->m_Uuid.AsString() ) == id )
                {
                    targets.push_back( { static_cast<SCH_SYMBOL*>( item ), screen,
                        wxString::FromUTF8( edit["value"].get<std::string>().c_str() ) } );
                    found = true;
                    break;
                }
            }
        }
        if( !found )
            return -1; // No partial commit when the setup missed a target.
    }
    pcbjam_collab::runOnCoroutine( fr, [fr, targets]() {
        SCH_COMMIT commit( fr );
        for( const auto& edit : targets )
        {
            commit.Modify( edit.symbol, edit.screen );
            edit.symbol->SetValueFieldText( edit.value );
        }
        commit.Push( wxT( "Sync audit global field edit" ) );
    } );
    return static_cast<int>( targets.size() );
}

// Read a parked screen through the native selection writer, without rebaselining.
std::string schCollabTestAuditSheetItems( std::string aFile )
{
    SCH_EDIT_FRAME* fr = schFrame();
    json added = json::array();
    if( !fr )
        return "";
    SCH_SCREENS screens( fr->Schematic().Root() );
    for( SCH_SCREEN* screen = screens.GetFirst(); screen; screen = screens.GetNext() )
    {
        if( toUtf8( screen->GetFileName() ) != aFile )
            continue;
        for( SCH_ITEM* item : screen->Items() )
        {
            if( item->Type() != SCH_MARKER_T )
                added.push_back( { { "sexpr", itemBlob( fr, item, screen ) }, { "parent", nullptr } } );
        }
        return json{ { "added", added }, { "changed", json::array() },
                     { "removed", json::array() } }.dump();
    }
    return "";
}

bool schCollabTestAuditLibrary( std::string aId, std::string aDescription )
{
    SCH_EDIT_FRAME* fr = schFrame();
    if( !fr )
        return false;
    SCH_ITEM* item = resolveOnShown( fr, KIID( wxString::FromUTF8( aId.c_str() ) ) );
    if( !item || item->Type() != SCH_SYMBOL_T )
        return false;
    auto* sym = static_cast<SCH_SYMBOL*>( item );
    SCH_SCREEN* screen = fr->GetScreen();
    wxString name = sym->UseLibIdLookup() ? wxString( sym->GetLibId().Format() )
                                         : sym->GetSchSymbolLibraryName();
    auto entry = screen->GetLibSymbols().find( name );
    if( entry == screen->GetLibSymbols().end() )
        return false;
    LIB_SYMBOL* lib = entry->second;
    pcbjam_collab::runOnCoroutine( fr, [fr, sym, screen, lib, aDescription]() {
        SCH_COMMIT commit( fr );
        commit.Modify( sym, screen );
        lib->SetDescription( wxString::FromUTF8( aDescription.c_str() ) );
        if( sym->GetLibSymbolRef() && sym->GetLibSymbolRef().get() != lib )
            sym->GetLibSymbolRef()->SetDescription( wxString::FromUTF8( aDescription.c_str() ) );
        commit.Push( wxT( "Sync audit library definition edit" ) );
    } );
    return true;
}

// Proposal 21 WP4/S3 test hook: a Page Settings edit of the SHOWN sheet without the
// dialog — { paper?, title? } — ending in OnModify() like the dialog's OK.
bool schCollabTestAuditPage( std::string aJson )
{
    SCH_EDIT_FRAME* fr = schFrame();
    json            edit = json::parse( aJson, nullptr, false );

    if( !fr || !edit.is_object() )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr, edit]()
    {
        SCH_SCREEN* screen = currentScreen( fr );

        if( !screen )
            return;

        if( edit.contains( "paper" ) )
        {
            PAGE_INFO page = screen->GetPageSettings();
            page.SetType( wxString::FromUTF8( edit["paper"].get<std::string>().c_str() ) );
            screen->SetPageSettings( page );
        }

        if( edit.contains( "title" ) )
        {
            TITLE_BLOCK tb = screen->GetTitleBlock();
            tb.SetTitle( wxString::FromUTF8( edit["title"].get<std::string>().c_str() ) );
            screen->SetTitleBlock( tb );
        }

        fr->OnModify();
    } );
    return true;
}

// Proposal 21 WP5: a peer's .kicad_pro was restaged into MEMFS — re-read it and
// refresh what the frame derives from it (ERC severities, net classes, defaults).
bool schReloadProjectSettings()
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr || fr->Prj().IsNullProject() )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr]()
    {
        PROJECT& prj = fr->Prj();
        prj.GetProjectFile().LoadFromFile( prj.GetProjectPath() );
        fr->LoadProjectSettings();
        g_schLastProject = schProjectText( fr );
        fr->HardRedraw();
    } );
    return true;
}

// Proposal 21 S8: a peer's .kicad_wks edit (pl_editor room) was restaged into MEMFS —
// re-read the project's drawing sheet the way the frame does on project load.
bool schReloadDrawingSheet()
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr]()
    {
        fr->LoadDrawingSheet();
        fr->HardRedraw();
    } );
    return true;
}

// ── drift-trio phase B action hooks (standalone-hardening 0008 §5) ───────────
// Creation/mutation primitives for the trio harness's action catalog. Each
// drives a REAL SCH_COMMIT on the apply coroutine, so the SCHEMATIC_LISTENER →
// flushDiff emit path runs exactly as for a UI edit. Names are tool-unique
// (registered outside the KICAD_MERGED_EMBIND guard — same convention as
// kicadCollabTestSetFieldText), so the merged image needs no dispatcher.

// Commit a freshly-built item onto the current screen; returns its uuid.
static std::string schCollabTestCommitAdd( SCH_ITEM* aItem, const wxChar* aMsg )
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
    {
        delete aItem;
        return "";
    }

    SCH_SCREEN* screen = fr->GetScreen();

    // SCH_COMMIT::Push finds the SCHEMATIC via the ITEM's parent chain and
    // silently skips every listener notification (OnItemsAdded → our emit)
    // when it comes up null — a bare `new SCH_ITEM` has no parent yet, so
    // parent it like the drawing tools do before staging.
    aItem->SetParent( screen );

    std::string id = toUtf8( aItem->m_Uuid.AsString() );
    wxString    msg( aMsg );

    pcbjam_collab::runOnCoroutine( fr, [fr, aItem, screen, msg]() {
        SCH_COMMIT commit( fr );
        commit.Add( aItem, screen );
        commit.Push( msg );
    } );

    return id;
}

std::string schCollabTestAddWire( int aX1, int aY1, int aX2, int aY2 )
{
    SCH_LINE* line = new SCH_LINE( VECTOR2I( aX1, aY1 ), LAYER_WIRE );
    line->SetEndPoint( VECTOR2I( aX2, aY2 ) );
    return schCollabTestCommitAdd( line, wxT( "Collab test add wire" ) );
}

std::string schCollabTestAddJunction( int aX, int aY )
{
    return schCollabTestCommitAdd( new SCH_JUNCTION( VECTOR2I( aX, aY ) ),
                                   wxT( "Collab test add junction" ) );
}

std::string schCollabTestAddNoConnect( int aX, int aY )
{
    return schCollabTestCommitAdd( new SCH_NO_CONNECT( VECTOR2I( aX, aY ) ),
                                   wxT( "Collab test add no-connect" ) );
}

// aKind: "label" | "global" | "hier".
std::string schCollabTestAddLabel( std::string aKind, std::string aText, int aX, int aY )
{
    wxString        txt = wxString::FromUTF8( aText.c_str() );
    VECTOR2I        pos( aX, aY );
    SCH_LABEL_BASE* label;

    if( aKind == "global" )
        label = new SCH_GLOBALLABEL( pos, txt );
    else if( aKind == "hier" )
        label = new SCH_HIERLABEL( pos, txt );
    else
        label = new SCH_LABEL( pos, txt );

    return schCollabTestCommitAdd( label, wxT( "Collab test add label" ) );
}

// Place another instance of a symbol ALREADY in the schematic's lib_symbols
// cache (the harness fixtures embed their defs — no external lib needed).
std::string schCollabTestAddSymbol( std::string aLibId, int aX, int aY, std::string aRef )
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return "";

    SCH_SCREEN* screen = fr->GetScreen();
    wxString    libIdStr = wxString::FromUTF8( aLibId.c_str() );
    LIB_SYMBOL* libSym = nullptr;

    for( const auto& [name, sym] : screen->GetLibSymbols() )
    {
        if( name == libIdStr )
        {
            libSym = sym;
            break;
        }
    }

    if( !libSym )
        return "";

    LIB_ID libId;

    if( libId.Parse( libIdStr ) >= 0 )
        return "";

    SCH_SHEET_PATH& sheet = fr->GetCurrentSheet();
    SCH_SYMBOL* sym = new SCH_SYMBOL( *libSym, libId, &sheet, 1, 1, VECTOR2I( aX, aY ) );
    sym->SetParent( screen );   // Push's SCHEMATIC lookup — see schCollabTestCommitAdd
    sym->SetRef( &sheet, wxString::FromUTF8( aRef.c_str() ) );

    std::string id = toUtf8( sym->m_Uuid.AsString() );

    pcbjam_collab::runOnCoroutine( fr, [fr, sym, screen]() {
        SCH_COMMIT commit( fr );
        commit.Add( sym, screen );
        commit.Push( wxT( "Collab test add symbol" ) );
    } );

    return id;
}

// By-uuid variant of MoveFirst (same CallAfter + devirtualized move path).
bool schCollabTestMoveSchItem( std::string aId, int aDx, int aDy )
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return false;

    SCH_SHEET_PATH probe;
    if( !fr->Schematic().ResolveItem( KIID( wxString::FromUTF8( aId.c_str() ) ), &probe,
                                      /*allowNull*/ true ) )
        return false;

    // Re-resolve when the deferred body runs: a remote remove can apply in
    // between and the captured pointer would be dangling — the commit would
    // resurrect a deleted item (drift-trio S4 move-vs-delete). Vanished =>
    // the move loses, silently.
    fr->CallAfter( [fr, aId, aDx, aDy]() {
        SCH_SHEET_PATH path;
        SCH_ITEM* item = fr->Schematic().ResolveItem( KIID( wxString::FromUTF8( aId.c_str() ) ),
                                                      &path, /*allowNull*/ true );

        if( item )
            collabTestMove( fr, item, path.LastScreen(), aDx, aDy );
    } );
    return true;
}

bool schCollabTestMirrorSchItem( std::string aId, bool aHorizontal )
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return false;

    SCH_SHEET_PATH path;
    SCH_ITEM* item = fr->Schematic().ResolveItem( KIID( wxString::FromUTF8( aId.c_str() ) ),
                                                  &path, /*allowNull*/ true );

    if( !item )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr, aId, aHorizontal]() {   // re-resolve on the coroutine (S4)
        SCH_SHEET_PATH path;
        SCH_ITEM* live = fr->Schematic().ResolveItem( KIID( wxString::FromUTF8( aId.c_str() ) ),
                                                      &path, /*allowNull*/ true );

        if( !live )
            return;

        SCH_COMMIT commit( fr );
        commit.Modify( live, path.LastScreen() );

        if( aHorizontal )
            live->MirrorHorizontally( live->GetPosition().x );
        else
            live->MirrorVertically( live->GetPosition().y );

        commit.Push( wxT( "Collab test mirror" ) );
    } );

    return true;
}

// Duplicate (fresh uuids — exercises the Clone()/uuid-churn drift class).
std::string schCollabTestDuplicateSchItem( std::string aId, int aDx, int aDy )
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return "";

    SCH_SHEET_PATH path;
    SCH_ITEM* item = fr->Schematic().ResolveItem( KIID( wxString::FromUTF8( aId.c_str() ) ),
                                                  &path, /*allowNull*/ true );

    if( !item )
        return "";

    SCH_SCREEN* screen = path.LastScreen();
    SCH_ITEM*   dup = item->Duplicate( /*addToParentGroup*/ false );
    dup->Move( VECTOR2I( aDx, aDy ) );

    std::string id = toUtf8( dup->m_Uuid.AsString() );

    pcbjam_collab::runOnCoroutine( fr, [fr, dup, screen]() {
        SCH_COMMIT commit( fr );
        commit.Add( dup, screen );
        commit.Push( wxT( "Collab test duplicate" ) );
    } );

    return id;
}


// Programmatically save the in-memory schematic to a .kicad_sch file, without
// driving the Save As dialog — eeschema's analogue of pl_editor's
// kicadSaveDrawingSheet. Serializes the root sheet via the same SCH_IO_KICAD_SEXPR
// writer eeschema uses, so a test can read the file back from MEMFS and assert the
// file ⇄ Y.Doc round trip (README §A; feature 0004). Single-sheet scope: the round-
// trip fixtures are flat schematics; saving the root sheet writes the whole model.
// C++ → JS save notification (standalone-hardening save routing). Called from the
// kicad fork's save chokepoint (SCH_EDIT_FRAME::saveSchematicFile) after a
// successful write to MEMFS, so the web app can route the saved bytes onward
// (API upload, local-disk write-back, download). No-op without a JS listener.
// KICAD_MERGED_EMBIND: identical definition in pcbnew_embind.cpp; the merged image
// gets the one in kicad_editor_embind.cpp (both fork save chokepoints call it).
#ifndef KICAD_MERGED_EMBIND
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
#endif // !KICAD_MERGED_EMBIND

// ── presence entry points (collab-presence 0003 — eeschema port of the 0002 set) ────────────

// Install the presence input hooks on the GAL canvas + the fork's soft-lock
// query (idempotent) — shared core. The canvas is the same window across
// sheet navigation, so one install serves the whole session.
void schCollabPresenceStart()
{
    // Presence needs the document listener too (findings Y-1/Y-3: doc changes
    // repaint peers' shapes + re-check the local selection) — collab normally
    // registers it first via snapshot/apply, but presence must not depend on
    // that ordering (test harnesses, presence-only sessions).
    ensureBridge();
    presenceCore().start();
}

// JS → C++: full remote-peers snapshot (same wire as pcbnew's kicadCollabSetRemote).
// Rooms are per-sheet, so the JS rebind pushes a fresh (or empty) snapshot on every
// sheet switch — peers here are always this sheet's.
void schCollabSetRemote( std::string aJson )
{
    presenceCore().setRemote( aJson );
}

// JS → C++: cursor-only update for the peers of the last snapshot (findings Y-4).
void schCollabSetRemoteCursors( std::string aJson )
{
    presenceCore().setRemoteCursors( aJson );
}

// JS → C++ (collab-presence 0005): comment pin dots (same wire as pcbnew).
void schCollabSetPins( std::string aJson )
{
    presenceCore().setPins( aJson );
}

// JS → C++ (presence tuner): live-patch the overlay STYLE and repaint —
// see collab_presence_style.h + pcbnew's counterpart.
void schCollabSetStyle( std::string aJson )
{
    presenceCore().setStyle( aJson );
}

// JS → C++ (comments-ux 0002 F4): live color-theme switch (see pcbjam_theme.h).
void schSetColorTheme( std::string aTheme )
{
    pcbjam_theme::setColorTheme( schFrame(), aTheme );
}

// Pre-main chrome appearance seed (called at onRuntimeInitialized).
void schSetDarkChrome( bool aDark )
{
    pcbjam_theme::setDarkChromeFlag( aDark );
}

// Tuner helper: a VARIED demo-selection set for the current sheet — smallest +
// largest symbol and two bundles of wires (net-ish), mirroring pcbnew's
// pcbCollabTestDemoSet so the style preview shows the range of shapes.
std::string schCollabTestDemoSet()
{
    SCH_EDIT_FRAME* fr = schFrame();

    json groups = json::array();

    if( fr )
    {
        if( SCH_SCREEN* screen = currentScreen( fr ) )
        {
            SCH_SYMBOL* smallest = nullptr;
            SCH_SYMBOL* largest  = nullptr;
            double      minA = 0, maxA = 0;
            std::vector<std::string> wires;

            for( SCH_ITEM* item : screen->Items() )
            {
                if( item->Type() == SCH_SYMBOL_T )
                {
                    BOX2I  bb = item->GetBoundingBox();
                    double a  = (double) bb.GetWidth() * bb.GetHeight();

                    auto* sym = static_cast<SCH_SYMBOL*>( item );

                    if( !smallest || a < minA ) { smallest = sym; minA = a; }
                    if( !largest || a > maxA )  { largest = sym;  maxA = a; }
                }
                else if( item->Type() == SCH_LINE_T && wires.size() < 8 )
                {
                    wires.push_back( toUtf8( item->m_Uuid.AsString() ) );
                }
            }

            if( smallest )
                groups.push_back( { { "label", "symbol small" },
                                    { "ids", { toUtf8( smallest->m_Uuid.AsString() ) } } } );

            if( largest && largest != smallest )
                groups.push_back( { { "label", "symbol large" },
                                    { "ids", { toUtf8( largest->m_Uuid.AsString() ) } } } );

            if( wires.size() >= 2 )
            {
                size_t half = wires.size() / 2;
                groups.push_back( { { "label", "wires A" },
                                    { "ids", std::vector<std::string>( wires.begin(),
                                                                       wires.begin() + half ) } } );
                groups.push_back( { { "label", "wires B" },
                                    { "ids", std::vector<std::string>( wires.begin() + half,
                                                                       wires.end() ) } } );
            }
        }
    }

    return json{ { "groups", groups } }.dump();
}

// Test/tuner helper: the first N item uuids of the CURRENT sheet — real,
// resolvable KIIDs for synthetic remote-selection previews.
std::string schCollabTestListItems( int aCount )
{
    SCH_EDIT_FRAME* fr = schFrame();

    json out = json::array();

    if( fr )
    {
        if( SCH_SCREEN* screen = currentScreen( fr ) )
        {
            for( SCH_ITEM* item : screen->Items() )
            {
                if( (int) out.size() >= aCount )
                    break;

                out.push_back( toUtf8( item->m_Uuid.AsString() ) );
            }
        }
    }

    return out.dump();
}

// JS → C++ (0005): pan the view to a world position (comment panel "jump to pin").
void schCollabSetViewport( double aCx, double aCy )
{
    presenceCore().panTo( aCx, aCy );
}

// JS → C++ (0008 follow-user): fit a leader's world rect into this canvas.
void schCollabFitViewport( double aCx, double aCy, double aHalfW, double aHalfH )
{
    presenceCore().fitViewport( aCx, aCy, aHalfW, aHalfH );
}

// JS pull of the current viewport transform: `{cx,cy,scale,w,h}` with scale = px per
// IU via the GAL matrix (GetScale() is the zoom, not px/IU — pcbnew 0002 lesson).
std::string schCollabGetViewport()
{
    return presenceCore().viewportJson();
}

// JS pull of the CURRENT selection's uuids (presence seed + e2e no-leak probe).
std::string schCollabGetSelection()
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return "[]";

    return presenceCore().selectionUuids( fr ).dump();
}

// JS pull of the current selection in the 0006 payload shape. eeschema has no
// footprint paths — the uuids ARE the symbol uuids — but the export keeps the
// merged image's kicadCollabGetSelectionFull contract uniform across editors.
std::string schCollabGetSelectionFull()
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return "{\"uuids\":[],\"fpPaths\":[]}";

    json payload;
    payload["uuids"]   = presenceCore().selectionUuids( fr );
    payload["fpPaths"] = json::array();
    return payload.dump();
}

// Test probe (0006): the schematic-item uuids the current peers' cross-app
// selections resolve to ON THE CURRENT SHEET — same resolveXsel the render uses.
std::string schCollabTestGetCrossMapped()
{
    json arr = json::array();

    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return arr.dump();

    for( const pcbjam_presence::PEER& peer : presenceCore().peers )
    {
        for( SCH_ITEM* item : resolveXsel( fr, peer ) )
            arr.push_back( toUtf8( item->m_Uuid.AsString() ) );
    }

    return arr.dump();
}

// Test helper: REALLY select the current sheet's first item through the selection
// tool, then run the presence check (programmatic selects close no canvas event).
std::string schCollabTestSelectFirst()
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return "";

    SCH_SCREEN* screen = currentScreen( fr );

    if( !screen )
        return "";

    SCH_ITEM* target = nullptr;

    for( SCH_ITEM* item : screen->Items() )
    {
        target = item;
        break;
    }

    if( !target )
        return "";

    presenceCore().selectItem( target );

    return toUtf8( target->m_Uuid.AsString() );
}

// Test helper (0006): REALLY select the first SYMBOL on the current sheet —
// the deterministic cross-app subject (TestSelectFirst may pick a wire, which
// legitimately maps to nothing in pcbnew). Returns the uuid, "" without one.
std::string schCollabTestSelectComponent()
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return "";

    SCH_SCREEN* screen = currentScreen( fr );

    if( !screen )
        return "";

    SCH_ITEM* target = nullptr;

    for( SCH_ITEM* item : screen->Items().OfType( SCH_SYMBOL_T ) )
    {
        // Power symbols (PWR_FLAG, GND, …) legitimately have no footprint —
        // they'd make the cross-app subject map to nothing by construction.
        if( static_cast<SCH_SYMBOL*>( item )->IsPower() )
            continue;

        target = item;
        break;
    }

    if( !target )
        return "";

    presenceCore().selectItem( target );

    return toUtf8( target->m_Uuid.AsString() );
}

// Test helper (0007): select a SPECIFIC item by uuid — see pcbnew_embind.cpp
// for why the tiebreak specs must not rely on cross-tab iteration order.
bool schCollabTestSelectByUuid( std::string aUuid )
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return false;

    SCH_SCREEN* screen = currentScreen( fr );

    if( !screen )
        return false;

    const wxString want = wxString::FromUTF8( aUuid.c_str() );

    for( SCH_ITEM* item : screen->Items() )
    {
        if( item->m_Uuid.AsString() == want )
        {
            presenceCore().selectItem( item );
            return true;
        }
    }

    return false;
}

// JS → C++ (0007): tiebreak release — see pcbnew_embind.cpp for the design
// (cancel-interactive-if-a-tool-holds-them → selective unselect → infobar →
// forced re-emit).
void schCollabReleaseSelection( std::string aUuidsJson, std::string aHolder )
{
    presenceCore().releaseSelection( aUuidsJson, aHolder );
}

// Plugin platform (editor.select): replace the selection with these items, never
// taking one a collaborator holds. JSON in, JSON out; see CORE::pluginSelect.
// The host feature-detects this before offering editor.select (like kicadPluginPlacementVersion).
static int pluginSelectVersion()
{
    return 1;
}

std::string schPluginSelectItems( std::string aUuidsJson )
{
    return presenceCore().pluginSelect( aUuidsJson );
}

std::string schPluginHighlight( std::string aJson )
{
    return presenceCore().pluginHighlight( aJson );
}

// Test probe (0007): the current remote soft-lock set as `[{uuid, name}]`.
std::string schCollabTestGetLocked()
{
    return presenceCore().locksJson();
}

// Test helper: clear the selection through the tool + run the presence check.
bool schCollabTestClearSelection()
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return false;

    fr->CallAfter( [fr]() {
        // ClearSelection is not on the shared SELECTION_TOOL base — the one
        // presence hook that stays editor-typed.
        if( SCH_SELECTION_TOOL* st = fr->GetToolManager()->GetTool<SCH_SELECTION_TOOL>() )
        {
            st->ClearSelection();
            presenceCore().scheduleSelCheck();
        }
    } );

    return true;
}

// Merged-image dispatch probe (kicad_editor_embind.cpp): is the active top window the
// schematic editor? Counterpart of pcbnew_embind.cpp's pcbEditorActive().
bool schEditorActive()
{
    return schFrame() != nullptr;
}


void kicadSaveSchematic( std::string path )
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return;

    SCHEMATIC& sch = fr->Schematic();

    // Save the CURRENT sheet, not Schematic().Root(): in the wasm open flow the
    // opened document is displayed as the current sheet but can sit under an
    // auto-created project root, so Root()'s own screen holds only a child-sheet
    // symbol (not the loaded items). GetCurrentSheet() is the screen the editor is
    // actually showing — the one whose items the snapshot/round-trip care about.
    SCH_SHEET* sheet = fr->GetCurrentSheet().Last();

    if( !sheet )
        sheet = &sch.Root();

    try
    {
        SCH_IO_KICAD_SEXPR io;
        io.SaveSchematicFile( wxString::FromUTF8( path.c_str() ), sheet, &sch );
    }
    catch( ... )
    {
        // Don't abort the wasm runtime on a save failure; the JS caller detects it
        // by the file being absent / empty.
    }
}


// Sheet navigator bridge (sheet-panel) — see sheetsStateJson. ensureBridge()
// so the OnSchSheetChanged push is wired even for sessions that never bind
// presence (read-only viewers).
std::string schSheetsGetTree()
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return "";

    ensureBridge();
    return sheetsStateJson( fr ).dump();
}

// Every reference of the hierarchy (AI chat, pcbjam-private issues #61/#67): each placed
// symbol in each sheet INSTANCE as [{"ref","uuid","path","file"}]: the reference as that
// instance shows it (a repeated sheet's copies have their own), the symbol's uuid, the
// instance's KIID path (kicadSheetsEnter's key) and its file. Power symbols (#PWR…) and
// unannotated ones are left out. Page-number order, like kicadSheetsGetTree. A pure read.
std::string schSheetsRefs()
{
    json out = json::array();

    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return out.dump();

    SCH_SHEET_LIST list = fr->Schematic().Hierarchy();
    list.SortByPageNumbers( /* aUpdateVirtualPageNums */ false );

    for( const SCH_SHEET_PATH& path : list )
    {
        SCH_SCREEN* screen = path.LastScreen();

        if( !screen )
            continue;

        const std::string sheet = toUtf8( path.PathAsString() );
        const std::string file = toUtf8( screen->GetFileName() );

        for( SCH_ITEM* item : screen->Items().OfType( SCH_SYMBOL_T ) )
        {
            auto*    sym = static_cast<SCH_SYMBOL*>( item );
            wxString ref = sym->GetRef( &path );

            if( ref.IsEmpty() || ref.StartsWith( wxT( "#" ) ) || ref.EndsWith( wxT( "?" ) ) )
                continue;

            out.push_back( { { "ref", toUtf8( ref ) },
                             { "uuid", toUtf8( sym->m_Uuid.AsString() ) },
                             { "path", sheet },
                             { "file", file } } );
        }
    }

    return out.dump();
}

// Navigate to the sheet instance whose KIID path is aPath (as reported by
// kicadSheetsGetTree). Validated synchronously against the live hierarchy; the
// switch itself runs on the coroutine through the navigate tool's changeSheet
// action — the same route the wx hierarchy pane takes, so back/forward history
// stays consistent. DisplayCurrentSheet fires OnSchSheetChanged → the collab
// sheet-manager rebinds its room and the panel gets its onSheetsState push.
// The action is on the read-only allowlist (view-only), so viewers can navigate.
bool schSheetsEnter( const std::string& aPath )
{
    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return false;

    wxString       wanted = wxString::FromUTF8( aPath.c_str() );
    SCH_SHEET_LIST list = fr->Schematic().Hierarchy();
    auto           it = std::find_if( list.begin(), list.end(),
                                      [&]( const SCH_SHEET_PATH& p )
                                      {
                                          return p.PathAsString() == wanted;
                                      } );

    if( it == list.end() )
        return false;

    if( *it == fr->GetCurrentSheet() )
    {
        emitSheetsState( fr );
        return true;
    }

    SCH_SHEET_PATH target = *it;

    pcbjam_collab::runOnCoroutine( fr, [fr, target]() {
        SCH_SHEET_PATH path = target;
        fr->GetToolManager()->RunAction<SCH_SHEET_PATH*>( SCH_ACTIONS::changeSheet, &path );
        // changeSheet already pushed via OnSchSheetChanged; a no-op path
        // (already there / rejected) still leaves the panel consistent.
        emitSheetsState( fr );
    } );

    return true;
}

static bool kicadCollabBusyProbe()
{
    return pcbjam_collab::applyBusy() || !pcbjam_collab::applyQueue().empty();
}

// ── Interactive placement of an imported symbol (Import-from-file panel) ───
// `aSexpr` is the clipboard-dialect blob the panel already builds for
// kicadCollabApplyItems: `(lib_symbols …)` + one `(symbol …)`. Instead of
// committing it at a JS-computed point with SKIP_UNDO (invisible to peers,
// not undoable), hand the parsed symbol to the stock placement tool: it hangs
// off the pointer exactly like a chooser pick, R rotates it, Esc cancels (the
// tool deletes it) and the click commits "Place Symbol" — on the undo stack,
// and broadcast by the collab bridge like any local placement.
// Returns an operation receipt when queued. The host polls until placement,
// cancellation or a bounded error, and can cancel before the native commit.
// ── Plugin edits (plugins 0023) ─────────────────────────────────────────────
// `aJson` is {label, upsert:[{sexpr}], remove:[uuid], libSymbols?:[sexpr]} for the SHOWN sheet.
// Queues ONE local commit on the apply coroutine (doPluginEdit) and returns a receipt; JS polls
// kicadPluginEditStatus.
std::string schPluginEditItems( std::string aJson )
{
    auto refuse = []( const char* aCode ) { return json{ { "ok", false }, { "code", aCode } }.dump(); };
    const json req = json::parse( aJson, nullptr, /*allow_exceptions*/ false );

    if( req.is_discarded() || !pcbjam_plugin_edit::wellFormed( req ) )
        return refuse( "INVALID" );

    if( pcbjam_open::busy() )
        return refuse( "BUSY" );

    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
        return refuse( "NO_EDITOR" );

    const int operation = pcbjam_plugin_edit::begin();

    if( !operation )
        return refuse( "EDIT_PENDING" );

    pcbjam_collab::runOnCoroutine( fr, [fr, req, operation]()
    {
        if( pcbjam_plugin_edit::start( operation ) )
            pcbjam_plugin_edit::finish( operation, doPluginEdit( fr, req ) );
    } );

    return json{ { "ok", true }, { "operation", operation } }.dump();
}

std::string schPlaceImportedItem( std::string aSexpr )
{
    json out;

    if( PCBJAM_READ_ONLY::IsReadOnly() || aSexpr.empty() || aSexpr.size() > 512 * 1024
        || aSexpr.find( '\0' ) != std::string::npos )
        return json{ { "ok", false }, { "error", "invalid or read-only import" } }.dump();

    if( pcbjam_open::busy() ) // open in flight (open_gate.h) — see schCollabApply
    {
        out["ok"] = false;
        out["error"] = "open in flight";
        return out.dump();
    }

    SCH_EDIT_FRAME* fr = schFrame();

    if( !fr )
    {
        out["ok"] = false;
        out["error"] = "no schematic frame";
        return out.dump();
    }

    // Same CallAfter + COROUTINE context as kicadCollabApplyItems: LoadContent
    // and the placement tool must run where native edits run.
    const int operation = pcbjam_plugin_placement::begin();
    if( !operation ) return json{ { "ok", false }, { "error", "another import is active" } }.dump();
    const auto generation = pcbjam_open::generation();
    SCH_SCREEN* originalScreen = fr->GetScreen();
    pcbjam_collab::runOnCoroutine( fr, [fr, aSexpr, operation, generation, originalScreen]()
    {
        const auto permitted = [fr, operation, generation, originalScreen]()
        {
            return pcbjam_plugin_placement::allowed( operation )
                && !pcbjam_open::busy() && pcbjam_open::generation() == generation
                && schFrame() == fr && fr->GetScreen() == originalScreen
                && !PCBJAM_READ_ONLY::IsReadOnly();
        };
        if( !permitted() )
        {
            pcbjam_plugin_placement::finish( operation, "cancelled" );
            return;
        }
        SCHEMATIC&  sch = fr->Schematic();
        SCH_SHEET   tempSheet;
        SCH_SCREEN* tempScreen = new SCH_SCREEN( &sch );
        tempSheet.SetScreen( tempScreen );

        STRING_LINE_READER reader( aSexpr, wxT( "import-item" ) );
        SCH_IO_KICAD_SEXPR plugin;

        try
        {
            plugin.LoadContent( reader, &tempSheet );
        }
        catch( ... )
        {
            pcbjam_plugin_placement::finish( operation, "error", "native symbol parse failed" );
            return;
        }

        SCH_SYMBOL* sym = nullptr;

        for( SCH_ITEM* item : tempScreen->Items().OfType( SCH_SYMBOL_T ) )
        {
            sym = static_cast<SCH_SYMBOL*>( item );
            break;
        }

        if( !sym )
        {
            pcbjam_plugin_placement::finish( operation, "error", "no symbol in import" );
            return;
        }

        // The LIB_SYMBOL, resolved BEFORE detaching: SCH_SCREEN::Remove drops a
        // definition from the screen cache with its last user. Same rule as
        // SCH_EDITOR_CONTROL::Paste — the current screen's copy wins (it may
        // have diverged from the library), else the blob's own (lib_symbols …).
        const wxString lookup = sym->GetSchSymbolLibraryName();
        LIB_SYMBOL*    lib = nullptr;
        auto&          tlibs = tempScreen->GetLibSymbols();
        auto&          libs = fr->GetScreen()->GetLibSymbols();
        auto           li = libs.find( lookup );
        auto           ti = tlibs.find( lookup );

        if( li != libs.end() )
            lib = new LIB_SYMBOL( *li->second );
        else if( ti != tlibs.end() )
            lib = new LIB_SYMBOL( *ti->second );

        tempScreen->Remove( sym ); // detach: tempSheet's dtor must not free it

        if( !lib )
        {
            pcbjam_plugin_placement::finish( operation, "error", "symbol definition unavailable" );
            delete sym;
            return;
        }

        sym->SetLibSymbol( lib ); // takes ownership; SCH_SCREEN::Append caches it on commit
        sym->SetParent( &sch );
        sym->ClearFlags();

        // Fresh identity per placement: the same blob may be placed repeatedly.
        const_cast<KIID&>( sym->m_Uuid ) = KIID();

        // PlaceSymbol takes ownership of `sym` (deleted on cancel, committed on click).
        // m_Reannotate = true: the blob carries an unannotated "R?" reference.
        if( !permitted() )
        {
            delete sym;
            pcbjam_plugin_placement::finish( operation, "cancelled" );
            return;
        }
        pcbjam_plugin_placement::current().status = "placing";
        pcbjam_plugin_placement::current().cancelNative = [fr, generation, operation]()
        {
            if( schFrame() != fr || pcbjam_open::busy() || pcbjam_open::generation() != generation )
            {
                pcbjam_plugin_placement::finish( operation, "cancelled" );
                return;
            }
            fr->CallAfter( [fr, generation, operation]()
            {
                if( pcbjam_plugin_placement::current().id == operation
                    && pcbjam_plugin_placement::current().status == "placing"
                    && pcbjam_plugin_placement::current().cancelled
                    && schFrame() == fr && !pcbjam_open::busy()
                    && pcbjam_open::generation() == generation )
                    fr->GetToolManager()->CancelTool();
            } );
        };
        fr->GetToolManager()->RunAction<SCH_ACTIONS::PLACE_SYMBOL_PARAMS>(
                SCH_ACTIONS::placeSymbol, SCH_ACTIONS::PLACE_SYMBOL_PARAMS{ sym, true, permitted,
                    [operation]( bool placed )
                    {
                        pcbjam_plugin_placement::finish( operation, placed ? "placed" : "cancelled" );
                    } } );
    } );

    out["ok"] = true;
    out["operation"] = operation;
    return out.dump();
}

// libs 0028 golden check: the chooser's index items for one symbol library against its
// real symbols (fat-loads that library). JSON { lib, symbols, mismatches[] }.
std::string pcbjamCompareChooserIndex( std::string aNickname )
{
    SCH_EDIT_FRAME* frame = schFrame();

    if( !frame )
        return "{\"error\":\"no schematic frame\"}";

    SYMBOL_LIBRARY_ADAPTER* adapter = PROJECT_SCH::SymbolLibAdapter( &frame->Prj() );
    return adapter ? adapter->CompareIndexedTreeItems( wxString::FromUTF8( aNickname ) )
                   : "{\"error\":\"no symbol library adapter\"}";
}

EMSCRIPTEN_BINDINGS(eeschema) {
    function("pcbjamCompareChooserIndex", &pcbjamCompareChooserIndex PCBJAM_PARKER_POLICY);
    // Programmatic save of the in-memory schematic (round-trip tests, README §A).
    function("kicadSaveSchematic", &kicadSaveSchematic);
    // eeschema-only ysync-review repro hook (name not shared with pcbnew).
    function("kicadCollabTestSetFieldText", &schCollabTestSetFieldText);
    // Sync audit 2026-09-29 hooks (proposal 21; tool-unique names).
    function("kicadCollabTestAuditFields", &schCollabTestAuditFields);
    function("kicadCollabTestAuditSheetItems", &schCollabTestAuditSheetItems);
    function("kicadCollabTestAuditLibrary", &schCollabTestAuditLibrary);
    function("kicadCollabTestAuditPage", &schCollabTestAuditPage);
    // Proposal 21 WP4 / S3: live sheet-header sync (eeschema-only names, merged-image safe).
    function("kicadSchHeaderText", &schHeaderText);
    function("kicadSchApplyHeader", &schApplyHeader);
    function("kicadSchHeaderBlocked", &schHeaderBlocked);
    // Proposal 21 S8: peer-edited drawing sheet → reload.
    function("kicadSchReloadDrawingSheet", &schReloadDrawingSheet);
    // Proposal 21 WP5: peer-edited project settings → reload.
    function("kicadSchReloadProjectSettings", &schReloadProjectSettings);
    // drift-trio phase B action hooks (tool-unique names, merged-image safe).
    function("kicadCollabTestAddWire", &schCollabTestAddWire);
    function("kicadCollabTestAddJunction", &schCollabTestAddJunction);
    function("kicadCollabTestAddNoConnect", &schCollabTestAddNoConnect);
    function("kicadCollabTestAddLabel", &schCollabTestAddLabel);
    function("kicadCollabTestAddSymbol", &schCollabTestAddSymbol);
    function("kicadCollabTestMoveSchItem", &schCollabTestMoveSchItem);
    function("kicadCollabTestMirrorSchItem", &schCollabTestMirrorSchItem);
    function("kicadCollabTestDuplicateSchItem", &schCollabTestDuplicateSchItem);
    // Sheet navigator bridge (sheet-panel): hierarchy tree + navigate.
    function("kicadSheetsGetTree", &schSheetsGetTree);
    function("kicadSheetsEnter", &schSheetsEnter);
    // Every reference of the hierarchy, per sheet instance (AI chat part links).
    function("kicadSheetsRefs", &schSheetsRefs);
    // libs 0031: open a part's team-library copy (tool-unique name, merged-image safe).
    function("kicadSymbolEditorOpenCopy", &symbolEditorOpenCopy);
    // ai-chat 0034: an assistant reads the symbol editor's symbol and applies a changed one as
    // one undo step (tool-unique names, merged-image safe). The apply's result is polled with
    // kicadPluginEditStatus.
    function("kicadSymbolPartRead", &pcbjam_part_agent::symbolRead);
    function("kicadSymbolPartApply", &pcbjam_part_agent::symbolApply);
    function("kicadSymbolPartOpen", &pcbjam_part_agent::symbolOpen);
    function("kicadSymbolPartCheck", &pcbjam_part_agent::symbolCheck);
    function("kicadSymbolPartShow", &pcbjam_part_agent::symbolShow);
    function("kicadSymbolPartSave", &pcbjam_part_agent::symbolSave);
    // Live simulation: the hierarchy's symbols, fields and pin nets (tool-unique name,
    // merged-image safe).
    function("kicadSimSymbols", &schSimSymbols);
    function("kicadSimNetlist", &schSimNetlist);
    function("kicadSimPlaces", &schSimPlaces);
    // A button of the page on the schematic editor's toolbar (tool-unique name).
    function("kicadSchToolbarButton", &schToolbarButton);

#ifndef KICAD_MERGED_EMBIND
    // JS names ALSO registered by pcbnew_embind.cpp — in the merged image these are
    // registered once by kicad_editor_embind.cpp, dispatching on the active frame.
    // Programmatic file open (preferred over UI automation from the web app).
    function("kicadOpenFile", &kicadOpenFile PCBJAM_PARKER_POLICY);
    function("kicadOpenFileBusy", &kicadOpenFileBusy);
    function("kicadTestSetOpenPark", &kicadTestSetOpenPark);
    function("kicadCollabBusy", &kicadCollabBusyProbe);
    // Read-only viewer lock (read-only-viewer).
    function("kicadSetReadOnly", &kicadSetReadOnly);
    // Yjs collaborative bridge entry points (same contract as pl_editor).
    function("kicadCollabApply", &schCollabApply);
    function("kicadCollabSnapshot", &schCollabSnapshot);
    // v2 items bridge: per-item s-expr payloads (ysync 0008).
    function("kicadCollabApplyItems", &schCollabApplyItems);
    function("kicadPlaceImportedItem", &schPlaceImportedItem);
    // Plugin edits (plugins 0023): one local, undoable commit; receipts as for placement.
    function("kicadPluginEditItems", &schPluginEditItems);
    function("kicadPluginEditStatus", &pcbjam_plugin_edit::status);
    function("kicadCancelPluginEdit", &pcbjam_plugin_edit::cancel);
    function("kicadPluginEditVersion", &pcbjam_plugin_edit::version);
    function("kicadPluginPlacementVersion", &pcbjam_plugin_placement::version);
    function("kicadImportedItemStatus", &pcbjam_plugin_placement::status);
    function("kicadCancelImportedItem", &pcbjam_plugin_placement::cancel);
    function("kicadCollabSnapshotItems", &schCollabSnapshotItems);
    function("kicadCollabTestMoveFirst", &schCollabTestMoveFirst);
    function("kicadCollabGetPos", &schCollabGetPos);
    function("kicadItemBBox", &schItemBBox);
    function("kicadSheetSymbols", &schSheetSymbols);
    function("kicadSheetNets", &schSheetNets);
    // ysync-review repro hooks shared with pcbnew (dispatched when merged).
    function("kicadCollabTestRemoveItem", &schCollabTestRemoveItem);
    function("kicadCollabTestRotateItem", &schCollabTestRotateItem);
    function("kicadCollabTestUndo", &schCollabTestUndo);
    function("kicadCollabTestUndoDepth", &schCollabTestUndoDepth);
    // Presence (collab-presence 0003) — shared names with pcbnew's 0002 set.
    function("kicadCollabPresenceStart", &schCollabPresenceStart);
    function("kicadCollabSetRemote", &schCollabSetRemote);
    function("kicadCollabSetRemoteCursors", &schCollabSetRemoteCursors);
    function("kicadCollabSetPins", &schCollabSetPins);
    function("kicadCollabSetViewport", &schCollabSetViewport);
    // Follow-user (collab-presence 0008).
    function("kicadCollabFitViewport", &schCollabFitViewport);
    function("kicadCollabSetStyle", &schCollabSetStyle);
    // Live color-theme switch (comments-ux 0002 F4).
    function("kicadSetColorTheme", &schSetColorTheme);
    function("kicadSetDarkChrome", &schSetDarkChrome);
    function("kicadCollabTestListItems", &schCollabTestListItems);
    function("kicadCollabTestDemoSet", &schCollabTestDemoSet);
    function("kicadCollabGetViewport", &schCollabGetViewport);
    function("kicadCollabGetSelection", &schCollabGetSelection);
    // Cross-app selection (0006).
    function("kicadCollabGetSelectionFull", &schCollabGetSelectionFull);
    function("kicadCollabTestGetCrossMapped", &schCollabTestGetCrossMapped);
    // Selection soft-locks (0007).
    function("kicadCollabReleaseSelection", &schCollabReleaseSelection);
    function("kicadPluginSelectItems", &schPluginSelectItems);
    function("kicadPluginHighlight", &schPluginHighlight);
    function("kicadPluginSelectVersion", &pluginSelectVersion);
    function("kicadCollabTestGetLocked", &schCollabTestGetLocked);
    function("kicadCollabTestSelectFirst", &schCollabTestSelectFirst);
    function("kicadCollabTestSelectComponent", &schCollabTestSelectComponent);
    function("kicadCollabTestSelectByUuid", &schCollabTestSelectByUuid);
    function("kicadCollabTestClearSelection", &schCollabTestClearSelection);
    // Library reload after a remote (synced) lib edit — r2-idb-sync realtime.
    function("kicadLibsReload", &pcbjam_libs::reloadLibrary PCBJAM_PARKER_POLICY);
    // Runtime lib-table row insert + load (a new team library appeared
    // mid-session; the lib set is otherwise frozen at boot).
    function("kicadLibsAddEntry", &pcbjam_libs::addLibraryEntry PCBJAM_PARKER_POLICY);
    // Placed-instance count for a library symbol (drives the "a symbol you are
    // using was updated" toast after a remote lib edit).
    function("kicadLibsSymbolUsage", &schLibsSymbolUsage);
    // Update placed symbols from the library (libs 0017 §2c).
    function("kicadUpdateFromLibrary", &schUpdateFromLibraryShim);
#endif // !KICAD_MERGED_EMBIND
}
#endif
