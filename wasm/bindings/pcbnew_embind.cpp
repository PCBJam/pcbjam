/*
 * Embind bindings for KiCad WASM
 * Exposes core PCBnew objects to JavaScript
 *
 * This provides a foundation for future Pyodide integration.
 *
 * Note: GetBoard() is not available when KICAD_SCRIPTING=OFF.
 * These bindings expose the classes for use when a board reference
 * is obtained through other means (e.g., from the UI).
 */

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#include <emscripten/bind.h>
#include <board.h>
#include <board_commit.h>
#include <pcb_io/kicad_sexpr/pcb_io_kicad_sexpr.h>
#include <board_item.h>
#include <pcb_marker.h>
#include <footprint.h>
#include <pad.h>
#include <pcb_track.h>
#include <pcb_field.h>
#include <pcb_shape.h>
#include <pcb_text.h>
#include <pcb_group.h>
#include <pcb_generator.h>
#include <pcb_point.h>
#include <zone.h>
#include <eda_text.h>
#include <pcb_edit_frame.h>
#include <footprint_edit_frame.h>
#include <footprint_library_adapter.h>
#include <project_pcb.h>
#include <lib_id.h>
#include <kicad_clipboard.h>
#include <io/kicad/kicad_io_utils.h>
#include <richio.h>
#include <tools/pcb_selection.h>
#include <tools/pcb_selection_tool.h>
#include <tools/drc_tool.h>
#include <drc/drc_engine.h>
#include <board_design_settings.h>
#include <ki_exception.h>
#include <settings/color_settings.h>
#include <widgets/appearance_controls.h>
#include <geometry/shape_poly_set.h>
#include <geometry/shape_line_chain.h>
#include <geometry/eda_angle.h>
#include <kiway_player.h>
#include <kiway.h>
#include <kiid.h>
#include <layer_ids.h>
#include <lset.h>
#include <math/util.h>
#include <tool/actions.h>
#include <tool/coroutine.h>
#include <tool/tool_manager.h>
#include <tool/tool_event.h>
#include <tools/pcb_actions.h>
#include <pcbnew_settings.h>
#include <view/view_controls.h>
#include <pcbjam_remote_lock.h>
#include <pcbjam_read_only.h>
#include <project.h>
#include <project/project_file.h>
#include <project/component_class_settings.h>
#include <project/net_settings.h>
#include <netclass.h>
#include <pgm_base.h>
#include <settings/settings_manager.h>
#include <view/view.h>
#include <gal/painter.h>
#include <netinfo.h>
#include <view/view_overlay.h>
#include <pcb_draw_panel_gal.h>
#include <connectivity/connectivity_data.h>
#include <nlohmann/json.hpp>
#include "collab_common.h"
#include "embedded_sync.h"
#include "collab_presence_core.h"
#include "plugin_board_geometry.h"
#include "fab_export.h"
#include "plugin_edits.h"
#include "plugin_placement.h"
#include "update_pcb.h"
#include <chrono>
#include <mail_type.h>
#include <reporter.h>
#include <netlist_reader/board_netlist_updater.h>
#include <netlist_reader/netlist_reader.h>
#include <netlist_reader/pcb_netlist.h>
#include <autorouter/spread_footprints.h>
#include "open_gate.h"
#include "pcbjam_async_policy.h"
#include "timer_park.h"
#include "collab_presence_style.h"
#include "pcbjam_theme.h"
#include "pcbjam_libs_reload.h"
#include "part_copy_footprint.h"
#include "part_agent_footprint.h"
#include <page_info.h>
#include <title_block.h>
#include <algorithm>
#include <cctype>
#include <cstring>
#include <typeinfo>
#include <chrono>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <vector>
#include <wx/app.h>
#include <wx/event.h>
#include <wx/string.h>
#include <wx/window.h>

using namespace emscripten;
using json = nlohmann::json;

// Programmatically open a project file (board/schematic) in the running editor
// frame, without UI automation. Mirrors single_top.cpp's MacOpenFile path:
// the editor frame is the app's top window and is a KIWAY_PLAYER. Returns the
// result of OpenProjectFiles, or false if no frame is available — letting the
// JS caller fall back to driving File→Open.
//
// KICAD_MERGED_EMBIND (kicad_editor, editor-unification Part 2): eeschema_embind.cpp
// defines the identical function and registers the same JS names — in the merged image
// the frame-agnostic duplicates (this + kicadCollabOnSave) and the shared-name
// registrations live once in kicad_editor_embind.cpp, which dispatches the per-editor
// entries (renamed pcbCollab*/schCollab* below; JS-facing names are unchanged).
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

// Test-only (timer-park repro, timer_park.h): a one-shot wx timer whose
// Notify() suspends — the deterministic concurrent-suspension window.
bool kicadTestArmTimerPark( int aDelayMs, int aParkMs )
{
    return pcbjam_timer_park::arm( aDelayMs, aParkMs );
}

std::string kicadTestTimerParkState()
{
    return pcbjam_timer_park::stateJson();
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
// pcbnew's half of the unified bridge contract (features/yjs-bridge 0001, 0004). Like
// eeschema it needs NO kicad-fork change: BOARD_ITEM already carries a stable KIID, and
// pcbnew has native change machinery, so the adapter is a thin re-use of public API:
//   ChangeSource (emit) = a BOARD_LISTENER subclass (BOARD_COMMIT::Push fires it)
//   apply              = BOARD_COMMIT Add/Modify/Remove + Push (drives connectivity +
//                        ratsnest recompute — mandatory on pcbnew, 0004 §apply)
// The generic JS reconciler / transport / WasmTool wiring are reused unchanged, and the
// emit/apply structure mirrors the (battle-tested) eeschema bridge:
//   - emit  = a POST-SETTLE snapshot DIFF (the listener is just a "something changed"
//             trigger; the real change set is a diff of the full model taken after the
//             edit's BOARD_COMMIT::Push — connectivity cleanup included — has returned,
//             so peers converge by re-applying already-clean geometry). See eeschema 0007.
//   - apply = BOARD_COMMIT run inside a CallAfter + COROUTINE, the exact context native
//             tool edits run in, serialized with every other apply/local edit through the
//             collab_common.h apply queue (eeschema 0007).
//
// Scope of this first commit (0004 §"first PoC", matching eeschema commit-3's first cut):
// position/geometry sync of existing items — changed (move/reshape) and removed work for
// ANY top-level item by uuid; `added` reconstructs PCB_TRACK segments natively. Footprint/
// via/zone `added` (which need a library or the s-expr clipboard blob, same class as the
// deferred SCH_SYMBOL add) are logged + skipped until a later commit. Net assignment +
// ratsnest are recomputed by BOARD_COMMIT::Push regardless.
namespace {

// Guard so BOARD_COMMIT::Push's listener callbacks during apply() aren't re-emitted.
bool s_applyingRemote = false;

using pcbjam_collab::toUtf8;

PCB_EDIT_FRAME* pcbFrame()
{
    return wxTheApp ? dynamic_cast<PCB_EDIT_FRAME*>( wxTheApp->GetTopWindow() ) : nullptr;
}

bool isTrackType( KICAD_T t )
{
    return t == PCB_TRACE_T || t == PCB_ARC_T || t == PCB_VIA_T;
}

// Read an item's layer WITHOUT the virtual GetLayer(). Under the retired asyncify runtime
// that virtual mis-dispatched in the non-coroutine emit/snapshot context — it returned 0
// (F_Cu) for EVERY item, silently putting every collab-added item/track/text on the top
// copper layer on the peer. The class-qualified `BOARD_ITEM::GetLayer()` is a statically-
// bound (direct) call that just reads m_layer — correct on any runtime, so it stays. Zones
// keep their layer in m_layerSet (not m_layer), so use their non-virtual GetFirstLayer().
int itemLayer( BOARD_ITEM* aItem )
{
    if( aItem->Type() == PCB_ZONE_T )
        return (int) static_cast<ZONE*>( aItem )->GetFirstLayer();

    return (int) aItem->BOARD_ITEM::GetLayer();
}

// Iterate every board item the bridge syncs: the top-level items (tracks, footprints, drawings,
// zones, groups) PLUS each footprint's TEXT children (fields = reference/value/user, and graphic
// PCB_TEXT). The text children are visited by their OWN uuid because a silkscreen reference/value
// can be moved *independently* of its footprint (the footprint origin doesn't change, so syncing
// the footprint as a unit would miss it). Pads and footprint graphic shapes are NOT visited — they
// move only with the footprint. All these uuids live in BOARD::m_itemByIdCache, so apply resolves
// them directly. On a whole-footprint move the children also re-appear in the diff (their absolute
// positions changed); that's redundant but convergent, since apply uses absolute SetPosition.
template <typename Fn>
void forEachTopItem( BOARD& aBoard, Fn&& aFn )
{
    for( PCB_TRACK* t : aBoard.Tracks() )       aFn( static_cast<BOARD_ITEM*>( t ) );

    for( FOOTPRINT* f : aBoard.Footprints() )
    {
        aFn( static_cast<BOARD_ITEM*>( f ) );

        for( PCB_FIELD* fld : f->GetFields() )
        {
            if( fld )
                aFn( static_cast<BOARD_ITEM*>( fld ) );
        }

        for( BOARD_ITEM* g : f->GraphicalItems() )
        {
            if( g->Type() == PCB_TEXT_T )
                aFn( g );
        }
    }

    for( BOARD_ITEM* d : aBoard.Drawings() )    aFn( d );
    for( ZONE* z : aBoard.Zones() )             aFn( static_cast<BOARD_ITEM*>( z ) );
    for( PCB_GROUP* g : aBoard.Groups() )       aFn( static_cast<BOARD_ITEM*>( g ) );
    // Separate BOARD collections the file writer serializes too (sync audit SYNC-05).
    for( PCB_GENERATOR* g : aBoard.Generators() ) aFn( static_cast<BOARD_ITEM*>( g ) );
    for( PCB_POINT* pt : aBoard.Points() )      aFn( static_cast<BOARD_ITEM*>( pt ) );
}

// The diff/wire unit for one board item: the fields apply() can act on. Tracks carry their two
// endpoints + width (they reshape, like an eeschema SCH_LINE); everything else syncs position.
// Deliberately NO opaque s-expr blob here — keeping the diff unit to the applicable fields
// avoids broadcasting `changed` entries the peer can only partially apply (which would diverge
// then loop). Added-item reconstruction is handled type-by-type in makeItem instead.
json itemToJson( BOARD_ITEM* aItem )
{
    VECTOR2I p = aItem->GetPosition();
    json     j = {
        { "id", toUtf8( aItem->m_Uuid.AsString() ) },
        { "type", toUtf8( aItem->GetClass() ) },
        { "x", p.x },   // internal units (nm); integral, no quantization needed
        { "y", p.y },
        { "layer", itemLayer( aItem ) },   // devirtualized — aItem->GetLayer() mis-dispatches here
    };

    // Parent footprint uuid (or absent for roots). Carried in the baseline so a
    // REMOVED child can still be attributed to its parent after the live item is
    // gone — flushDiff lifts such removals to a parent re-blob on the v2 wire.
    if( FOOTPRINT* fp = aItem->GetParentFootprint() )
        j["parent"] = toUtf8( fp->m_Uuid.AsString() );

    if( isTrackType( aItem->Type() ) )
    {
        auto* tr   = static_cast<PCB_TRACK*>( aItem );
        j["sx"]    = tr->GetStart().x;
        j["sy"]    = tr->GetStart().y;
        j["ex"]    = tr->GetEnd().x;
        j["ey"]    = tr->GetEnd().y;

        // The layerless PCB_VIA::GetWidth() is an assert trap (padstack refactor); pass the
        // whole-stack slot instead. applyChanged's layerless SetWidth writes the same slot.
        if( aItem->Type() == PCB_VIA_T )
            j["width"] = static_cast<PCB_VIA*>( aItem )->GetWidth( PADSTACK::ALL_LAYERS );
        else
            j["width"] = tr->GetWidth();
    }

    // Vias and zones reconstruct NATIVELY on `added` (the s-expr clipboard blob's `(kicad_pcb …)`
    // envelope parse — used for footprints — proved fragile for these under the retired asyncify
    // runtime, the same wall that deferred the eeschema symbol blob; the native path stays as the
    // simpler, pinned-by-tests route). So emit the geometry their makeItem needs.
    if( aItem->Type() == PCB_VIA_T )
    {
        auto* via  = static_cast<PCB_VIA*>( aItem );
        j["drill"] = via->GetDrillValue();
        j["ltop"]  = (int) via->TopLayer();
        j["lbot"]  = (int) via->BottomLayer();
    }
    else if( aItem->Type() == PCB_ZONE_T )
    {
        auto*                 zone = static_cast<ZONE*>( aItem );
        const SHAPE_POLY_SET* poly = zone->Outline();
        json                  pts  = json::array();

        if( poly && poly->OutlineCount() > 0 )
        {
            const SHAPE_LINE_CHAIN& chain = poly->COutline( 0 );

            for( int i = 0; i < chain.PointCount(); ++i )
            {
                const VECTOR2I& p = chain.CPoint( i );
                pts.push_back( { p.x, p.y } );
            }
        }

        j["poly"] = pts;
    }
    // A board-level graphic text (Place→Text) also reconstructs NATIVELY (same reason as
    // via/zone): emit its size / stroke / angle so makeItem can rebuild it. Footprint child text
    // is synced by move, not `added`, so this is only the board PCB_TEXT case.
    else if( aItem->Type() == PCB_TEXT_T )
    {
        auto* txt    = static_cast<PCB_TEXT*>( aItem );
        j["tw"]      = txt->GetTextSize().x;
        j["th"]      = txt->GetTextSize().y;
        j["thick"]   = txt->GetTextThickness();
        j["angle"]   = txt->GetTextAngle().AsTenthsOfADegree();
        // Justification + mirror anchor the glyphs relative to the text POSITION; without them a
        // left-justified text reconstructs centered and renders visibly offset from the same
        // GetPosition() (peers diverge visually though GetPosition matches). Bold/italic for looks.
        j["hjust"]   = (int) txt->GetHorizJustify();
        j["vjust"]   = (int) txt->GetVertJustify();
        j["mirror"]  = txt->IsMirrored();
        j["bold"]    = txt->IsBold();
        j["italic"]  = txt->IsItalic();
    }

    // Text items (incl. footprint fields / graphic text): carry the string so a move diff is
    // legible and a text `added` can reconstruct. Position-only sync uses x/y above.
    if( EDA_TEXT* txt = dynamic_cast<EDA_TEXT*>( aItem ) )
        j["text"] = toUtf8( txt->GetText() );

    return j;
}

// ── s-expr item blob (the generic `added` mechanism) ─────────────────────────────────────────
//
// For added items beyond the natively-reconstructed PCB_TRACK (footprints, vias, zones, graphic
// shapes/text…), serialize one item with the BOARD writer's control set: a bare `(footprint …)`
// for a footprint, or a fake `(kicad_pcb … <layers> <item>)` envelope for everything else (the
// bare item tokens like `(segment`/`(via`/`(zone` are NOT accepted by the parser top-level, so
// the envelope is required).
//
// The envelope still comes from CLIPBOARD_IO::SaveSelection, which is also what supplies the
// `(layers …)` block the parser needs; CLIPBOARD_IO normally talks to the system clipboard, so
// SetWriter/SetReader redirect it to a string to work headless / in wasm. Footprints take the
// dedicated path below instead — see blobForItem for why the clipboard dialect is wrong here.

// A board writer we can point at a BOARD. PCB_IO_KICAD_SEXPR's default control set is
// CTL_FOR_BOARD — exactly what a .kicad_pcb save uses — but only CLIPBOARD_IO exposes a
// public SetBoard(); m_board is protected on PCB_IO, so a two-line subclass gets us the
// file writer without a fork change.
class WIRE_BOARD_IO : public PCB_IO_KICAD_SEXPR
{
public:
    explicit WIRE_BOARD_IO( BOARD* aBoard ) : PCB_IO_KICAD_SEXPR( CTL_FOR_BOARD )
    {
        m_board = aBoard;
    }
};

// Serialize one live board item to a wire blob (used only for `added` payloads — NOT the
// diff unit, so `changed`/`removed` stay light and the blob never drives change detection).
//
// The blob MUST be byte-equal to that item's subtree in a full .kicad_pcb save: the Y.Doc is
// the source of truth for the FILE, so any writer difference is a permanent, unfixable drift
// and corrupts what a server-side materialize writes.
//
// That is why footprints use CTL_FOR_BOARD and not CLIPBOARD_IO's CTL_FOR_CLIPBOARD. The two
// differ by exactly CTL_OMIT_FOOTPRINT_VERSION (pcb_io_kicad_sexpr.h), so clipboard form emits
//     (footprint "Lib:C1206" (version 20260206) (generator "pcbnew") (generator_version "10.0") …)
// — three tokens a board-embedded footprint never has (pcb_io_kicad_sexpr.cpp ~1201). Every
// footprint of every board drifted on those three lines.
//
// Non-footprints DON'T use SaveSelection either (drift-trio finding, standalone-hardening
// 0008 §10): its "make safe to transfer" step clears the locked flag on the copy
// (kicad_clipboard.cpp ~416) — clipboard semantics; pastes are unlocked — so `(locked yes)`,
// real file content, vanished from every track/via/zone/text blob and a peer's lock never
// reached the doc. Instead the live item is Formatted directly with the FILE writer and
// wrapped in the same synthetic `(kicad_pcb … <layers> <item>)` envelope the apply path
// already parses (the parser rejects bare `(segment`/`(via`/`(zone` at top level).
//
// Footprints also DON'T go through SaveSelection: its "make safe to transfer" step copies the
// footprint, and FOOTPRINT's copy ctor ASSIGNS the mandatory fields into the new footprint's
// freshly-constructed ones (`*existingField = *field`; EDA_ITEM::operator= keeps the target's
// uuid) — so Reference/Value/Datasheet/Description would carry NEW uuids in every blob,
// breaking the wire's identity-by-uuid (every emit would read as field remove+add, and round
// trips lose the field uuids). The copy ctor now restores those uuids itself (footprint.cpp),
// but we keep making the safety copy here so the live item is never mutated.
std::string wrapInBoardEnvelope( BOARD& aBoard, const std::string& aItemSexpr );

std::string blobForItem( BOARD* aBoard, BOARD_ITEM* aItem )
{
    // P-5 (findings group P): the FILE writer cannot format a footprint FIELD standalone —
    // PCB_IO_KICAD_SEXPR::Format has an explicit `case PCB_FIELD_T: break;` (fields are
    // written by the footprint formatter), so a field reaching here produced a bare
    // `(kicad_pcb … (layers …))` envelope with no uuid-bearing item, which the JS wire
    // (unwrapWireItem) could not resolve. Fields only ever travel inside their footprint's
    // blob; refuse to blob one on its own — callers skip an empty blob.
    if( aItem->Type() == PCB_FIELD_T )
        return "";

    if( aItem->Type() == PCB_FOOTPRINT_T )
    {
        const FOOTPRINT* src = static_cast<const FOOTPRINT*>( aItem );
        FOOTPRINT        copy( *src );

        // The rest of SaveSelection's footprint safety steps, minus the refPoint move
        // (the wire carries absolute positions) and minus SetNetCode(0): zeroing pad
        // nets is a paste-into-FOREIGN-board safety, but collab peers edit the SAME
        // board — nets must survive the wire. KiCad 10 formats pad nets by NAME and
        // makeFromBlob parses them in a temporary board, then maps them by name
        // onto the receiver's board (creating any missing nets).
        //
        // NOTE: unlike SaveSelection we do NOT SetLocked( false ) — `(locked yes)` is
        // real file content and dropping it would drift against the save.
        WIRE_BOARD_IO    io( aBoard );
        STRING_FORMATTER fmt;
        io.SetOutputFormatter( &fmt );
        io.Format( &copy );

        copy.SetParent( nullptr );
        copy.SetParentGroup( nullptr );

        std::string out = fmt.GetString();
        KICAD_FORMAT::Prettify( out, KICAD_FORMAT::FORMAT_MODE::COMPACT_TEXT_PROPERTIES );
        return out;
    }

    // Direct file-writer Format of the LIVE item (no mutation, unlike
    // SaveSelection's transfer copy) + the apply path's own envelope.
    WIRE_BOARD_IO    io( aBoard );
    STRING_FORMATTER fmt;
    io.SetOutputFormatter( &fmt );
    io.Format( aItem );

    std::string body = fmt.GetString();
    KICAD_FORMAT::Prettify( body, KICAD_FORMAT::FORMAT_MODE::COMPACT_TEXT_PROPERTIES );
    return wrapInBoardEnvelope( *aBoard, body );
}

// Reconstruct a board item in a temporary BOARD, remap its nets, and detach it.
// Returns nullptr on a parse failure or if no item is found. Runs inside the apply COROUTINE.
BOARD_ITEM* makeFromBlob( BOARD& aBoard, const std::string& aBlobIn )
{
    if( aBlobIn.empty() )
        return nullptr;

    // PCB_IO_KICAD_SEXPR::Parse constructs its parser with a NULL board, regardless
    // of io.SetBoard(). A bare footprint is therefore parsed as a library item:
    // pad net names are ignored and the footprint is unlocked. Every remote move
    // replaces the footprint, so this used to erase its connections on the peer.
    // Use the board envelope for footprints too. It supplies the format version
    // (including field-visibility rules) and a net table, then MapNets below binds
    // the pads to the live board by name. The wire/Y.Doc stays in board-file form.
    const size_t first = aBlobIn.find_first_not_of( " \t\r\n" );
    const std::string aBlob = first != std::string::npos
                                     && aBlobIn.compare( first, 10, "(footprint" ) == 0
                             ? wrapInBoardEnvelope( aBoard, aBlobIn )
                             : aBlobIn;

    CLIPBOARD_IO io;
    io.SetBoard( &aBoard );

    // Parse directly (not io.Parse(), whose catch(...) swallows the error): a
    // failed apply must say WHY, or wire bugs surface as silent non-convergence.
    BOARD_ITEM* parsed = nullptr;           // FOOTPRINT* (bare) | BOARD* (envelope) | nullptr

    try
    {
        parsed = io.PCB_IO_KICAD_SEXPR::Parse( wxString::FromUTF8( aBlob.c_str() ) );
    }
    catch( const IO_ERROR& e )
    {
        EM_ASM( { console.log( "[collab] pcbnew blob parse error: " + UTF8ToString( $0 ) ); },
                std::string( e.What().utf8_str() ).c_str() );
        return nullptr;
    }
    catch( ... )
    {
        EM_ASM( { console.log( "[collab] pcbnew blob parse error: unknown exception" ); } );
        return nullptr;
    }

    if( !parsed )
        return nullptr;

    if( parsed->Type() != PCB_T )
        return parsed;                      // bare footprint — ready to commit.Add

    // Envelope board: remap its net codes onto ours, then lift out the single item it carries.
    BOARD* clip = static_cast<BOARD*>( parsed );
    clip->MapNets( &aBoard );

    BOARD_ITEM* found = nullptr;

    if( !clip->Tracks().empty() )           found = clip->Tracks().front();      // track / via / arc
    else if( !clip->Zones().empty() )       found = clip->Zones().front();
    else if( !clip->Drawings().empty() )    found = clip->Drawings().front();    // shape / text / …
    else if( !clip->Footprints().empty() )  found = clip->Footprints().front();
    else if( !clip->Points().empty() )      found = clip->Points().front();      // SYNC-05
    else if( !clip->Generators().empty() )  found = clip->Generators().front();  // SYNC-05
    else if( !clip->Groups().empty() )      found = clip->Groups().front();

    if( found )
    {
        clip->Remove( found );              // detach so clip's dtor doesn't delete it
        // Reparent onto the REAL board before clip is freed: the item's m_parent still points at
        // clip, and commit.Push/saveCopyInUndoList dereferences GetParent() — a dangling pointer
        // here is what trapped via add ("index out of bounds") and tripped the zone undo assert.
        found->SetParent( &aBoard );
        found->SetParentGroup( nullptr );

        if( FOOTPRINT* fp = dynamic_cast<FOOTPRINT*>( found ) )
        {
            // Component classes also belong to the temporary board. Resolve the
            // parsed names against the destination before that board is freed,
            // just as PCB_CONTROL's native clipboard import does.
            fp->ResolveComponentClassNames( &aBoard, fp->GetTransientComponentClassNames() );
            fp->ClearTransientComponentClassNames();
        }
    }

    delete clip;
    return found;
}

// Wrap a BARE item s-expr (e.g. one rendered from the Y.Doc Slot body) in the fake
// `(kicad_pcb …)` envelope CLIPBOARD_IO's parser requires for non-footprint items. The
// envelope carries the LIVE board's layer table so the item's layer names resolve — peers
// in a collab session share the same board, so names map 1:1. (Peer-emitted blobs already
// arrive enveloped by blobForItem; this is only for bare payloads.)
std::string wrapInBoardEnvelope( BOARD& aBoard, const std::string& aItemSexpr )
{
    std::string s = "(kicad_pcb (version " + std::to_string( SEXPR_BOARD_FILE_VERSION )
                    + ") (generator \"pcbnew\") (layers";

    auto emit = [&]( PCB_LAYER_ID id )
    {
        const char* type = IsCopperLayer( id ) ? LAYER::ShowType( aBoard.GetLayerType( id ) )
                                               : "user";

        // CANONICAL name (LSET::Name), NOT GetLayerName(): the parser validates
        // position 2 against the fixed layer hash, and user-visible names differ
        // from canonical ones (e.g. "B.Courtyard" vs "B.CrtYd") — the envelope
        // parse threw "not in fixed layer hash" for any board with such layers.
        s += " (" + std::to_string( (int) id ) + " \""
             + std::string( LSET::Name( id ).utf8_str() ) + "\" " + type + ")";
    };

    // Copper first (front→back), then tech/user — the formatBoardLayers order.
    // parseLayers stops counting copper at the first non-copper entry and then
    // rejects the count (<2), so raw Seq() order (which interleaves copper and
    // non-copper ids in the v9 numbering) fails on EVERY bare payload.
    for( PCB_LAYER_ID id : aBoard.GetEnabledLayers().CuStack() )
        emit( id );

    for( PCB_LAYER_ID id : aBoard.GetEnabledLayers().TechAndUserUIOrder() )
        emit( id );

    s += ") " + aItemSexpr + ")";
    return s;
}

// Construct a new BOARD_ITEM from a delta item (for `added`), with the delta's uuid (m_Uuid is
// const → const_cast, exactly as the s-expr parser does). PCB_TRACK segments reconstruct natively
// from their fields (cheap, trap-free); every other type goes through the s-expr clipboard blob
// (`sexpr`, attached to added payloads by the emit side). Returns nullptr if neither applies.
BOARD_ITEM* makeItem( BOARD& aBoard, const json& j )
{
    std::string type = j.value( "type", "" );
    BOARD_ITEM* item = nullptr;

    if( type == "PCB_TRACK" && j.contains( "sx" ) )
    {
        auto* tr = new PCB_TRACK( &aBoard );
        tr->SetStart( VECTOR2I( j.value( "sx", 0 ), j.value( "sy", 0 ) ) );
        tr->SetEnd( VECTOR2I( j.value( "ex", 0 ), j.value( "ey", 0 ) ) );
        tr->SetWidth( j.value( "width", 0 ) );
        // SetLayer is virtual and (like GetLayer) mis-dispatches in this apply context → it no-ops,
        // leaving the item on the default layer. Class-qualify to a direct m_layer write.
        tr->BOARD_ITEM::SetLayer( (PCB_LAYER_ID) j.value( "layer", (int) F_Cu ) );
        item = tr;
    }
    // Via / zone: reconstruct natively from emitted geometry (the envelope-blob parse is
    // skipped for these — see itemToJson). The blob is still emitted as a fallback.
    else if( type == "PCB_VIA" && j.contains( "drill" ) )
    {
        auto*    via = new PCB_VIA( &aBoard );
        VECTOR2I c( j.value( "x", 0 ), j.value( "y", 0 ) );
        via->SetPosition( c );
        via->SetWidth( j.value( "width", 0 ) );
        via->SetDrill( j.value( "drill", 0 ) );
        via->SetLayerPair( (PCB_LAYER_ID) j.value( "ltop", (int) F_Cu ),
                           (PCB_LAYER_ID) j.value( "lbot", (int) B_Cu ) );
        item = via;
    }
    else if( type == "ZONE" && j.contains( "poly" ) )
    {
        auto*                 zone = new ZONE( &aBoard );
        std::vector<VECTOR2I> outline;

        for( const json& p : j["poly"] )
        {
            if( p.is_array() && p.size() == 2 )
                outline.emplace_back( p[0].get<int>(), p[1].get<int>() );
        }

        // Zones keep their layer in m_layerSet via SetLayer→SetLayerSet (both virtual, both no-op
        // here). Class-qualify ZONE::SetLayerSet to set it directly (else GetFirstLayer == -1).
        zone->ZONE::SetLayerSet( LSET( { (PCB_LAYER_ID) j.value( "layer", (int) F_Cu ) } ) );

        if( outline.size() >= 3 )
            zone->AddPolygon( outline );

        item = zone;
    }
    else if( type == "PCB_TEXT" && j.contains( "text" ) )
    {
        auto* txt = new PCB_TEXT( &aBoard );
        txt->SetText( wxString::FromUTF8( j.value( "text", "" ).c_str() ) );
        txt->SetPosition( VECTOR2I( j.value( "x", 0 ), j.value( "y", 0 ) ) );
        txt->BOARD_ITEM::SetLayer( (PCB_LAYER_ID) j.value( "layer", (int) F_SilkS ) ); // devirt

        if( j.contains( "tw" ) )
            txt->SetTextSize( VECTOR2I( j.value( "tw", 0 ), j.value( "th", 0 ) ) );

        if( j.contains( "thick" ) )
            txt->SetTextThickness( j.value( "thick", 0 ) );

        if( j.contains( "angle" ) )
            txt->SetTextAngle( EDA_ANGLE( j.value( "angle", 0 ), TENTHS_OF_A_DEGREE_T ) );

        // Restore justification/mirror so the glyphs sit at the same place relative to position.
        if( j.contains( "hjust" ) )
            txt->SetHorizJustify( (GR_TEXT_H_ALIGN_T) j.value( "hjust", (int) GR_TEXT_H_ALIGN_LEFT ) );

        if( j.contains( "vjust" ) )
            txt->SetVertJustify( (GR_TEXT_V_ALIGN_T) j.value( "vjust", (int) GR_TEXT_V_ALIGN_CENTER ) );

        if( j.contains( "mirror" ) )
            txt->SetMirrored( j.value( "mirror", false ) );

        if( j.contains( "bold" ) )
            txt->SetBold( j.value( "bold", false ) );

        if( j.contains( "italic" ) )
            txt->SetItalic( j.value( "italic", false ) );

        item = txt;
    }
    else if( j.contains( "sexpr" ) )
    {
        item = makeFromBlob( aBoard, j.value( "sexpr", "" ) );
    }

    // Force the delta's uuid (the blob already carries the sender's uuid for the item and any
    // children, but set the top-level one explicitly to be certain peers agree on identity).
    if( item )
        const_cast<KIID&>( item->m_Uuid ) = KIID( wxString::FromUTF8( j.value( "id", "" ).c_str() ) );

    return item;
}

// Set an existing item's geometry from a `changed` delta. Tracks reshape via their endpoints
// (independent — like an eeschema wire); everything else moves to an absolute position.
// SetStart/SetEnd/SetPosition run inside the apply COROUTINE (see kicadCollabApply), the same
// context native edits use, serialized through the apply queue.
void applyChanged( BOARD_ITEM* aItem, const json& j )
{
    if( isTrackType( aItem->Type() ) && j.contains( "sx" ) )
    {
        auto* tr = static_cast<PCB_TRACK*>( aItem );
        tr->SetStart( VECTOR2I( j["sx"].get<int>(), j["sy"].get<int>() ) );
        tr->SetEnd( VECTOR2I( j["ex"].get<int>(), j["ey"].get<int>() ) );

        if( j.contains( "width" ) )
            tr->SetWidth( j["width"].get<int>() );
    }
    else if( j.contains( "x" ) && j.contains( "y" ) )
    {
        aItem->SetPosition( VECTOR2I( j["x"].get<int>(), j["y"].get<int>() ) );
    }
}

// Wire emitters (legacy scalar delta + v2 items): shared, collab_common.h.
using pcbjam_collab::emitDelta;
using pcbjam_collab::emitItemsWire;

// ── Emit via post-settle snapshot diff (mirrors eeschema 0007) ───────────────────────────────
//
// A local edit is one BOARD_COMMIT::Push that fires the listener callbacks synchronously and
// THEN recomputes connectivity/ratsnest. The native listener therefore only ever sees the
// pre-cleanup geometry. So treat the listener purely as a "something changed" trigger and
// broadcast a DIFF of the full model taken AFTER the edit settles (a CallAfter, which runs once
// Push has fully returned) — capturing this tab's FINAL geometry. The peer applies that and
// re-applying already-settled geometry is idempotent, so the two converge. g_baseline holds the
// last-broadcast state.

std::map<std::string, json> snapshotByUuid( BOARD& aBoard )
{
    std::map<std::string, json> m;

    forEachTopItem( aBoard, [&]( BOARD_ITEM* item )
                    {
                        std::string id = toUtf8( item->m_Uuid.AsString() );

                        if( !m.count( id ) )
                            m[id] = itemToJson( item );
                    } );

    return m;
}

std::map<std::string, json> g_baseline;
bool                        g_flushScheduled = false;

// Roots the listener saw change since the last flush (uuids, children lifted to
// their footprint at capture time). The scalar snapshot diff below is a LOSSY
// projection (id/type/x/y/layer + a few extras) — edits that don't move the
// projection (pad/zone property edits, anchor-centred rotations, endpoint drags)
// would otherwise never emit (bug 04). Dirty roots emit their v2 blob
// unconditionally; the wire apply is an idempotent upsert, so a false positive
// (a commit that changed nothing) costs one no-op echo.
std::set<std::string> g_dirty;

void noteDirty( BOARD_ITEM* aItem )
{
    if( !aItem )
        return;

    if( FOOTPRINT* fp = aItem->GetParentFootprint() )
        aItem = fp;

    g_dirty.insert( toUtf8( aItem->m_Uuid.AsString() ) );
}

// Re-seed the diff baseline to the current model — after handing out a seed snapshot, or after
// applying a remote delta (so those items aren't re-broadcast as a spurious local diff/echo).
// Declares "current model == broadcast state", so pending dirty marks are stale too.
void rebaseline()
{
    if( PCB_EDIT_FRAME* fr = pcbFrame() )
        g_baseline = snapshotByUuid( *fr->GetBoard() );

    g_dirty.clear();
}

// TARGETED rebaseline (bug 05): refresh baseline entries ONLY for the uuids a remote
// apply touched. A global rebaseline() here would fold a concurrently-committed local
// edit (its flush is queued BEHIND the apply on the same pending-event list) into the
// baseline and silently swallow it; with the targeted update the edit's uuids keep
// their pre-edit entries and the queued flush still emits it. Receiver-side cleanup
// the apply's Push produced likewise stays diffable — the post-apply flush broadcasts
// it, and re-application on the original sender is idempotent.
void rebaselineTouched( BOARD* aBoard, const std::vector<std::string>& aIds )
{
    for( const std::string& id : aIds )
    {
        // Drop the stale entry — and any child entries it owned (their parent
        // field carries the root uuid) — then re-snapshot whatever is live now.
        g_baseline.erase( id );

        for( auto it = g_baseline.begin(); it != g_baseline.end(); )
        {
            if( it->second.value( "parent", std::string() ) == id )
                it = g_baseline.erase( it );
            else
                ++it;
        }

        BOARD_ITEM* live = aBoard->ResolveItem( KIID( wxString::FromUTF8( id.c_str() ) ),
                                                /*allowNull*/ true );

        if( !live )
            continue;

        g_baseline[id] = itemToJson( live );

        if( live->Type() == PCB_FOOTPRINT_T )
        {
            FOOTPRINT* f = static_cast<FOOTPRINT*>( live );

            for( PCB_FIELD* fld : f->GetFields() )
            {
                if( fld )
                    g_baseline[toUtf8( fld->m_Uuid.AsString() )] = itemToJson( fld );
            }

            for( BOARD_ITEM* g : f->GraphicalItems() )
            {
                if( g->Type() == PCB_TEXT_T )
                    g_baseline[toUtf8( g->m_Uuid.AsString() )] = itemToJson( g );
            }
        }
    }
}

// Diff the current (settled, post-cleanup) model against the baseline and broadcast the change.
// ── Board header sync (proposal 21 WP4 — sync audit SYNC-06a, layer drift) ────────────────
//
// Board-level state — (general …) (paper …) (title_block …) (layers …) (setup …) (property …)
// (variants …) — has no item events, so it only reached the room on File→Save and never
// reached an open peer. The fork's PCB_EDIT_FRAME::OnModify now calls
// kicadCollabPcbOnModify(); the next flush serializes JUST the header (no items — cheap)
// and, when it differs from what this tab last emitted or applied, hands it to JS
// (kicadCollab.onHeader), which three-way merges it into the room. The other direction is
// kicadCollabApplyHeader. Layout heads never ride the items wire.

// A board writer that can emit only the header block (formatHeader is protected).
class HEADER_BOARD_IO : public WIRE_BOARD_IO
{
public:
    explicit HEADER_BOARD_IO( BOARD* aBoard ) : WIRE_BOARD_IO( aBoard ) {}

    void FormatHeaderOnly() const { formatHeader( m_board ); }
};

std::string boardHeaderText( BOARD* aBoard )
{
    if( !aBoard )
        return "";

    HEADER_BOARD_IO  io( aBoard );
    STRING_FORMATTER fmt;
    io.SetOutputFormatter( &fmt );
    fmt.Print( "(kicad_pcb (version %d) (generator \"pcbnew\")", SEXPR_BOARD_FILE_VERSION );
    io.FormatHeaderOnly();
    fmt.Print( ")" );

    std::string out = fmt.GetString();
    KICAD_FORMAT::Prettify( out, KICAD_FORMAT::FORMAT_MODE::COMPACT_TEXT_PROPERTIES );
    return out;
}

bool        g_headerCheck = false;   // OnModify seen since the last flush
std::string g_lastHeader;            // last header this tab emitted or applied
LSET        g_lastLayers;            // enabled layers at that point (G2)
bool        g_lastLayersKnown = false;

// ── Live project settings (proposal 21 WP5) ───────────────────────────────
// Board Setup edits netclasses, severities, text variables… in the in-memory
// PROJECT_FILE; the .kicad_pro in MEMFS only changed on File→Save. Each flush
// after an OnModify compares the serialized project with the last known one
// and, when it moved, saves it and routes it through the save hook — the
// standalone patches the project's sidecar room (per key) from that file.
extern "C" void kicadCollabOnSave( const char* aPath );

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
    add( pf.m_BoardSettings );
    return out;
}

std::string g_lastProject;

// DRC exclusions live on the markers until RecordDRCExclusions() copies them into the
// design settings, which KiCad only does on Run DRC and on File→Save; excluding a
// violation only calls OnModify, so the exclusion was gone after a reload. Record them
// when THIS client's excluded markers changed (see eeschema's schExclusionsText).
std::string g_lastExclusions;

std::string exclusionsText( PCB_EDIT_FRAME* aFrame )
{
    std::set<std::string> lines;

    for( PCB_MARKER* marker : aFrame->GetBoard()->Markers() )
    {
        if( marker->GetRCItem() && marker->IsExcluded() )
            lines.insert( ( marker->SerializeToString() + wxT( "\t" ) + marker->GetComment() )
                                  .utf8_string() );
    }

    std::string out;

    for( const std::string& line : lines )
        out += line + "\n";

    return out;
}

std::string projectText( PCB_EDIT_FRAME* aFrame )
{
    if( !aFrame || aFrame->Prj().IsNullProject() )
        return "";

    return projectFingerprint( aFrame->Prj() );
}

void noteProjectBaseline( PCB_EDIT_FRAME* aFrame )
{
    g_lastProject = projectText( aFrame );

    if( aFrame )
        g_lastExclusions = exclusionsText( aFrame );
}

void checkProject( PCB_EDIT_FRAME* aFrame )
{
    if( !aFrame || aFrame->Prj().IsNullProject() )
        return;

    std::string exclusions = exclusionsText( aFrame );

    if( exclusions != g_lastExclusions )
    {
        g_lastExclusions = exclusions;
        aFrame->GetBoard()->RecordDRCExclusions();
    }

    std::string p = projectFingerprint( aFrame->Prj() );

    if( p.empty() || p == g_lastProject )
        return;

    g_lastProject = p;

    if( aFrame->GetSettingsManager()->SaveProject() )
        kicadCollabOnSave( aFrame->Prj().GetProjectFullName().utf8_str() );
}

void noteHeaderBaseline( BOARD& aBoard )
{
    g_lastHeader      = boardHeaderText( &aBoard );
    g_lastLayers      = aBoard.GetEnabledLayers();
    g_lastLayersKnown = true;
}

// Emit the header when it changed. Called at the top of flushDiff so G2's dirty marks
// ride the same flush: BOARD::RemoveAllItemsOnLayer (Board Setup removing a layer)
// narrows multi-layer items' layer sets with NO listener event — a zone that lost
// In1.Cu would never emit. When enabled layers shrank, every zone re-emits once.
void checkHeader( BOARD& aBoard )
{
    std::string h = boardHeaderText( &aBoard );

    if( h == g_lastHeader )
        return;

    LSET now = aBoard.GetEnabledLayers();

    if( g_lastLayersKnown && ( g_lastLayers & ~now ).any() )
    {
        for( ZONE* z : aBoard.Zones() )
            noteDirty( z );
    }

    g_lastHeader      = h;
    g_lastLayers      = now;
    g_lastLayersKnown = true;

    EM_ASM( {
        if( window.kicadCollab && window.kicadCollab.onHeader )
            window.kicadCollab.onHeader( UTF8ToString( $0 ) );
    }, h.c_str() );
}

// Embedded fonts, live (embedded_sync.h). The board file writes the board's embedded files
// together with its footprints' (PCB_IO_KICAD_SEXPR::formatBoardLayers), so these heads do too.
std::string g_lastEmbedded;

std::string boardEmbeddedSignature( BOARD& aBoard, EMBEDDED_FILES& aAll )
{
    for( const auto& [name, file] : aBoard.GetEmbeddedFiles()->EmbeddedFileMap() )
        aAll.AddFile( file );

    for( FOOTPRINT* fp : aBoard.Footprints() )
    {
        for( const auto& [name, file] : fp->GetEmbeddedFiles()->EmbeddedFileMap() )
            aAll.AddFile( file );
    }

    return pcbjam_embedded::signature( aBoard.GetEmbeddedFiles()->GetAreFontsEmbedded(), aAll );
}

void noteEmbeddedBaseline( BOARD& aBoard )
{
    EMBEDDED_FILES all;
    g_lastEmbedded = boardEmbeddedSignature( aBoard, all );
    all.ClearEmbeddedFiles( false ); // shared with the board: not freed here
}

void checkEmbedded( BOARD& aBoard )
{
    EMBEDDED_FILES* files = aBoard.GetEmbeddedFiles();

    if( files->GetAreFontsEmbedded() )
    {
        std::set<wxString> fonts;

        auto visit = [&]( BOARD_ITEM* aItem )
        {
            pcbjam_embedded::collect( dynamic_cast<EDA_TEXT*>( aItem ), fonts );
        };

        for( BOARD_ITEM* item : aBoard.Drawings() )
        {
            visit( item );
            item->RunOnChildren( visit, RECURSE_MODE::RECURSE ); // table cells
        }

        for( FOOTPRINT* fp : aBoard.Footprints() )
            fp->RunOnChildren( visit, RECURSE_MODE::RECURSE ); // fields and texts

        pcbjam_embedded::embedFonts( *files, fonts );
    }

    EMBEDDED_FILES all;
    std::string    sig = boardEmbeddedSignature( aBoard, all );

    if( sig != g_lastEmbedded )
    {
        g_lastEmbedded = sig;
        pcbjam_embedded::emit( toUtf8( aBoard.GetFileName() ),
                               pcbjam_embedded::text( "kicad_pcb", SEXPR_BOARD_FILE_VERSION,
                                                      "pcbnew", "", files->GetAreFontsEmbedded(),
                                                      all ) );
    }

    all.ClearEmbeddedFiles( false );
}

void flushDiff()
{
    g_flushScheduled = false;

    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return;

    BOARD*                      board = fr->GetBoard();

    if( g_headerCheck )
    {
        g_headerCheck = false;
        checkHeader( *board );
        checkProject( fr );
        checkEmbedded( *board );
    }

    std::map<std::string, json> cur   = snapshotByUuid( *board );

    json added = json::array(), changed = json::array(), removed = json::array();

    // v2 items wire (per-item s-expr blobs): each touched id LIFTS to its root live
    // item (footprint children → the footprint), deduped, and the root is blobbed
    // whole — so containment travels and a child edit re-sends its parent subtree.
    json                  wAdded = json::array(), wChanged = json::array();
    std::set<std::string> wDone;

    // Roots that reached the dirty set already STRUCT_DELETED. The baseline
    // diff can miss such a deletion (observed 2026-08-31: 8 footprints deleted
    // by a netlist-update/undo churn were P-5-skipped with removed:0 and
    // survived in the board room forever) — collect them here and emit the
    // removals explicitly below instead of dropping the event.
    std::set<std::string> deletedDirtyRoots;

    auto liftBlob = [&]( const std::string& id, json& aArr )
    {
        BOARD_ITEM* live =
                board->ResolveItem( KIID( wxString::FromUTF8( id.c_str() ) ), /*allowNull*/ true );

        if( !live )
            return;

        bool lifted = false;

        if( FOOTPRINT* fp = live->GetParentFootprint() )
        {
            live = fp;
            lifted = true;
        }

        std::string rootId = toUtf8( live->m_Uuid.AsString() );

        if( !wDone.insert( rootId ).second )
            return;

        std::string sexpr = blobForItem( board, live );

        // P-5: a root the writer cannot serialize standalone (a footprint FIELD whose parent
        // is not a footprint, or a deleted item still resolvable through the id cache) must
        // not reach the wire as a hollow envelope. Skip it and leave a breadcrumb — the
        // trigger that lets a field arrive here unlifted is still unknown
        // (memory: items-wire-batch-loss); this line is the hunt.
        if( sexpr.empty() || ( live->GetFlags() & STRUCT_DELETED ) )
        {
            std::string why = sexpr.empty() ? "empty blob" : "STRUCT_DELETED";
            std::string type = toUtf8( live->GetClass() );
            int parentNull = live->GetParent() == nullptr ? 1 : 0;
            EM_ASM( {
                console.warn( '[pcbjam collab] P-5: skipped un-serializable dirty root',
                              { uuid: UTF8ToString( $0 ), type: UTF8ToString( $1 ),
                                why: UTF8ToString( $2 ), parentNull: !!$3 } );
            }, rootId.c_str(), type.c_str(), why.c_str(), parentNull );

            // A DELETED root must still leave the shared doc: skipping it here
            // while the baseline diff misses it strands the item in the room.
            if( live->GetFlags() & STRUCT_DELETED )
                deletedDirtyRoots.insert( rootId );

            return;
        }

        json w = json{ { "sexpr", sexpr }, { "parent", nullptr } };

        // A lifted child means its (pre-existing) parent's CONTENT changed.
        ( lifted ? wChanged : aArr ).push_back( w );
    };

    for( const auto& [id, j] : cur )
    {
        auto it = g_baseline.find( id );

        if( it == g_baseline.end() )
        {
            liftBlob( id, wAdded );

            // Skip a newly-added footprint's text CHILDREN: the footprint's own add carries them,
            // and emitting a lone child would (for a field) wrap it in a spurious footprint. (A
            // child-only add onto an existing footprint is therefore not synced yet — rare.)
            BOARD_ITEM* live =
                    board->ResolveItem( KIID( wxString::FromUTF8( id.c_str() ) ), /*allowNull*/ true );

            if( live && live->GetParentFootprint() )
                continue;

            json withBlob = j;

            // Attach an s-expr clipboard blob ONLY for types makeItem reconstructs from it
            // (footprints, board graphics, …). Tracks/vias/zones/text rebuild NATIVELY from the
            // fields itemToJson already emitted, so they need no blob — and skipping it avoids a
            // wasted SaveSelection plus the envelope parse for those.
            if( live && !isTrackType( live->Type() ) && live->Type() != PCB_ZONE_T
                && live->Type() != PCB_TEXT_T )
            {
                std::string sexpr = blobForItem( board, live );

                if( !sexpr.empty() )    // P-5: never attach a hollow envelope
                    withBlob["sexpr"] = sexpr;
            }

            added.push_back( withBlob );
        }
        else if( it->second != j )
        {
            liftBlob( id, wChanged );
            changed.push_back( j );
        }
    }

    // v2 removals diverge from the legacy wire: a removed footprint CHILD whose
    // parent survives lifts to the parent's re-blob (wChanged) — the new body
    // carries the post-delete child set, and the receiver's parent-replace covers
    // the deletion. A bare child removal would strand a dangling {item} slot in
    // the Y-side parent body (bug 03). The legacy wire keeps the raw uuid list
    // (its receiver skips footprint children anyway).
    json wRemoved = json::array();

    for( const auto& [id, j] : g_baseline )
    {
        if( cur.count( id ) )
            continue;

        removed.push_back( id );

        std::string parentId = j.value( "parent", std::string() );

        if( !parentId.empty() && cur.count( parentId ) )
            liftBlob( parentId, wChanged );
        else
            wRemoved.push_back( id );
    }

    // Dirty roots (bug 04): whatever the listener saw commit emits its blob on
    // the v2 wire even when the scalar projection didn't move. wDone dedups
    // against the scalar-diff emits above; deleted ids resolve null and skip.
    for( const std::string& id : g_dirty )
        liftBlob( id, wChanged );

    g_dirty.clear();

    // Deleted dirty roots the baseline diff did not catch (the id cache still
    // resolves them, and an apply/boot rebaseline can race the commit): emit
    // their removal on both wires, and keep them out of the next baseline so
    // a redo re-emits them as adds. Duplicate removals are no-ops downstream.
    for( const std::string& id : deletedDirtyRoots )
    {
        bool alreadyDiffed = g_baseline.count( id ) && !cur.count( id );

        cur.erase( id );

        if( alreadyDiffed )
            continue;

        removed.push_back( id );
        wRemoved.push_back( id );
    }

    g_baseline = std::move( cur );

    if( !added.empty() || !changed.empty() || !removed.empty() )
        emitDelta( json{ { "added", added }, { "changed", changed }, { "removed", removed } } );

    if( !wAdded.empty() || !wChanged.empty() || !wRemoved.empty() )
        emitItemsWire( json{ { "added", wAdded }, { "changed", wChanged }, { "removed", wRemoved } } );
}

// Coalesce all the listener callbacks of one commit (and any other edits in the same loop
// turn) into a single post-settle diff.
// flushDiff runs inside a COROUTINE via the apply queue: the v2 items emit serializes
// ROOT items via CLIPBOARD_IO Format (blobForItem), and running it in the same queue
// as the applies keeps emits from interleaving with a suspended apply body (under the
// retired asyncify runtime the bare CallAfter stack additionally trapped here — same
// lesson as doApply / eeschema 0007).
void scheduleFlush()
{
    if( g_flushScheduled )
        return;

    g_flushScheduled = true;

    if( PCB_EDIT_FRAME* fr = pcbFrame() )
        pcbjam_collab::runOnCoroutine( fr, []() { flushDiff(); } );
    else
        flushDiff();
}

// Presence (collab-presence 0002): board changes often change the selection too
// (delete, paste) with no closing canvas event — piggyback a selection re-check
// on the collab listener trigger. Defined in the presence section below.
void schedulePresenceSelCheck();
// Findings Y-1/Y-3: ANY document change (local commit or remote apply) repaints
// the peers' overlay from the live board and re-checks the local selection —
// runs BEFORE the applying-remote early return in trigger().
void schedulePresenceDocChanged();

// ChangeSource: the native BOARD_LISTENER is just a trigger — the actual change set comes from
// the post-settle snapshot diff above. Skipped while applying a remote delta (no echo); doApply
// rebaselines instead. OnBoardCompositeUpdate (the single combined add/remove/change event,
// 0004) plus the bulk + singular callbacks all funnel into one trigger.
class COLLAB_LISTENER : public BOARD_LISTENER
{
public:
    void OnBoardItemAdded( BOARD&, BOARD_ITEM* i ) override                     { trigger( { i } ); }
    void OnBoardItemsAdded( BOARD&, std::vector<BOARD_ITEM*>& v ) override      { trigger( v ); }
    void OnBoardItemRemoved( BOARD&, BOARD_ITEM* i ) override                   { trigger( { i } ); }
    void OnBoardItemsRemoved( BOARD&, std::vector<BOARD_ITEM*>& v ) override    { trigger( v ); }
    void OnBoardItemChanged( BOARD&, BOARD_ITEM* i ) override                   { trigger( { i } ); }
    void OnBoardItemsChanged( BOARD&, std::vector<BOARD_ITEM*>& v ) override    { trigger( v ); }
    void OnBoardCompositeUpdate( BOARD&, std::vector<BOARD_ITEM*>& a,
                                 std::vector<BOARD_ITEM*>& r,
                                 std::vector<BOARD_ITEM*>& c ) override
    {
        trigger( a );
        trigger( r );
        trigger( c );
    }

private:
    // Capture the touched roots at callback time (uuid strings — removed items
    // may be freed before the flush runs), then coalesce into one flush.
    void trigger( const std::vector<BOARD_ITEM*>& aItems )
    {
        schedulePresenceDocChanged();

        if( s_applyingRemote )
            return;

        for( BOARD_ITEM* item : aItems )
            noteDirty( item );

        scheduleFlush();
        schedulePresenceSelCheck();
    }
};

COLLAB_LISTENER* g_listener = nullptr;

// Get the live BOARD and ensure our listener is registered on it (idempotent).
BOARD* ensureBridge()
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return nullptr;

    BOARD* board = fr->GetBoard();

    if( !g_listener )
    {
        g_listener = new COLLAB_LISTENER();
        board->AddListener( g_listener );
    }

    return board;
}

// Fork hook (pcb_edit_frame.cpp OnModify, weak there): any modification may have
// touched the header — re-check it on the next flush. Remote applies don't count.
extern "C" void kicadCollabPcbOnModify()
{
    if( s_applyingRemote || !g_listener )
        return;

    g_headerCheck = true;
    scheduleFlush();
}

// Board Setup open ⇒ a remote header apply would be overwritten by the dialog's OK
// (it commits the state it loaded). JS defers the apply until the dialog closes.
bool pcbCollabHeaderBlocked()
{
    for( wxWindow* w : wxTopLevelWindows )
    {
        // By RTTI name: the dialog headers pull generated *_base.h files the
        // bindings' include path does not carry.
        if( w && w->IsShown() && std::strstr( typeid( *w ).name(), "BOARD_SETUP" ) )
            return true;
    }

    return false;
}

std::string pcbCollabHeaderText()
{
    PCB_EDIT_FRAME* fr = pcbFrame();
    return fr ? boardHeaderText( fr->GetBoard() ) : std::string();
}

// Apply a peer's header: parse it into a throwaway board and copy the board-FILE part of
// the state across (never the .kicad_pro part of the design settings — that file syncs
// on its own). Then refresh like ShowBoardSetupDialog does after OK. No commit, no undo
// entry: this is document-level state the room owns (proposal 21 WP4 Part B).
void doApplyHeader( PCB_EDIT_FRAME* aFrame, const std::string& aQueued )
{
    BOARD* board = aFrame->GetBoard();

    if( !board )
        return;

    // Pending local header edit first (it reaches the room and merges there),
    // then apply the room's LATEST header — never the one rendered at queue time.
    if( g_headerCheck )
    {
        g_headerCheck = false;
        checkHeader( *board );
        checkEmbedded( *board );
    }

    const std::string aText = pcbjam_collab::resolveHeaderPayload( aQueued );

    if( aText.empty() )
        return;

    BOARD* tmp = nullptr;

    try
    {
        PCB_IO_KICAD_SEXPR io;
        BOARD_ITEM*        parsed = io.PCB_IO_KICAD_SEXPR::Parse( wxString::FromUTF8( aText.c_str() ) );

        if( parsed && parsed->Type() == PCB_T )
            tmp = static_cast<BOARD*>( parsed );
        else
            delete parsed;
    }
    catch( const IO_ERROR& e )
    {
        EM_ASM( { console.log( "[collab] pcbnew applyHeader parse error: " + UTF8ToString( $0 ) ); },
                std::string( e.What().utf8_str() ).c_str() );
        return;
    }
    catch( ... )
    {
        EM_ASM( { console.log( "[collab] pcbnew applyHeader parse error: unknown exception" ); } );
        return;
    }

    if( !tmp )
        return;

    s_applyingRemote = true;

    const LSET before = board->GetEnabledLayers();
    const LSET after  = tmp->GetEnabledLayers();

    board->SetEnabledLayers( after );

    for( PCB_LAYER_ID layer : after.Seq() )
    {
        board->SetLayerName( layer, tmp->GetLayerName( layer ) );
        board->SetLayerType( layer, tmp->GetLayerType( layer ) );
    }

    BOARD_DESIGN_SETTINGS&       d = board->GetDesignSettings();
    const BOARD_DESIGN_SETTINGS& s = tmp->GetDesignSettings();

    d.SetBoardThickness( s.GetBoardThickness() );
    d.m_HasStackup                 = s.m_HasStackup;
    d.GetStackupDescriptor()       = s.GetStackupDescriptor();
    d.m_SolderMaskExpansion        = s.m_SolderMaskExpansion;
    d.m_SolderMaskMinWidth         = s.m_SolderMaskMinWidth;
    d.m_SolderPasteMargin          = s.m_SolderPasteMargin;
    d.m_SolderPasteMarginRatio     = s.m_SolderPasteMarginRatio;
    d.m_AllowSoldermaskBridgesInFPs = s.m_AllowSoldermaskBridgesInFPs;
    d.m_TentViasFront              = s.m_TentViasFront;
    d.m_TentViasBack               = s.m_TentViasBack;
    d.m_CoverViasFront             = s.m_CoverViasFront;
    d.m_CoverViasBack              = s.m_CoverViasBack;
    d.m_PlugViasFront              = s.m_PlugViasFront;
    d.m_PlugViasBack               = s.m_PlugViasBack;
    d.m_CapVias                    = s.m_CapVias;
    d.m_FillVias                   = s.m_FillVias;
    d.m_ZoneLayerProperties        = s.m_ZoneLayerProperties;
    d.SetAuxOrigin( s.GetAuxOrigin() );
    d.SetGridOrigin( s.GetGridOrigin() );

    board->SetPlotOptions( tmp->GetPlotOptions() );
    board->SetPageSettings( tmp->GetPageSettings() );
    board->SetTitleBlock( tmp->GetTitleBlock() );
    board->SetProperties( tmp->GetProperties() );

    delete tmp;

    // Newly enabled layers become visible (PANEL_SETUP_LAYERS does the same).
    board->SetVisibleLayers( board->GetVisibleLayers() | ( after & ~before ) );

    aFrame->ReCreateLayerBox();

    if( APPEARANCE_CONTROLS* appearance = aFrame->GetAppearancePanel() )
        appearance->OnBoardChanged();

    aFrame->GetCanvas()->GetView()->UpdateAllItems( KIGFX::ALL );
    aFrame->GetCanvas()->Refresh();

    noteHeaderBaseline( *board );
    s_applyingRemote = false;
}

void pcbCollabApplyHeader( std::string aText )
{
    if( pcbjam_open::busy() )
        return;

    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return;

    pcbjam_collab::runOnCoroutine( fr, [fr, aText]() { doApplyHeader( fr, aText ); } );
}

// The actual model mutation, via BOARD_COMMIT so connectivity + ratsnest recompute exactly as
// for a UI edit (0004 §apply: never bypass the commit for remote ops). Runs inside the apply
// COROUTINE (see kicadCollabApply).
void doApply( PCB_EDIT_FRAME* aFrame, const json& aDelta )
{
    BOARD* board = aFrame->GetBoard();

    s_applyingRemote = true;

    BOARD_COMMIT commit( aFrame );
    bool         staged = false;

    // With SKIP_UNDO no undo picker takes ownership of removed items; the commit
    // detaches them from the board and we free them after Push.
    std::vector<BOARD_ITEM*> removedItems;

    for( const json& rid : aDelta.value( "removed", json::array() ) )
    {
        KIID id( wxString::FromUTF8( rid.get<std::string>().c_str() ) );

        if( BOARD_ITEM* item = board->ResolveItem( id, /*allowNullptr*/ true ) )
        {
            // A footprint text child appears in `removed` when its whole footprint was deleted
            // (it vanished from the sender's snapshot). Removing the footprint cascades to its
            // children, so don't also remove the child here — that would double-remove. (A rare
            // child-only delete with the footprint kept is therefore not synced; acceptable.)
            if( item->GetParentFootprint() )
                continue;

            commit.Remove( item );
            removedItems.push_back( item );
            staged = true;
        }
    }

    for( const json& j : aDelta.value( "changed", json::array() ) )
    {
        KIID id( wxString::FromUTF8( j.value( "id", "" ).c_str() ) );

        if( BOARD_ITEM* item = board->ResolveItem( id, /*allowNullptr*/ true ) )
        {
            commit.Modify( item );
            applyChanged( item, j );
            staged = true;
        }
    }

    for( const json& j : aDelta.value( "added", json::array() ) )
    {
        KIID id( wxString::FromUTF8( j.value( "id", "" ).c_str() ) );

        if( board->ResolveItem( id, /*allowNullptr*/ true ) )
            continue;                       // already present (our own echo)

        if( BOARD_ITEM* item = makeItem( *board, j ) )
        {
            commit.Add( item );
            staged = true;
        }
        else
        {
            EM_ASM( { console.log( "[collab] pcbnew apply: no converter for added type " + UTF8ToString( $0 ) ); },
                    j.value( "type", "?" ).c_str() );
        }
    }

    // SKIP_UNDO: a peer's edit must never land on this editor's undo stack — Ctrl+Z
    // would revert (and re-broadcast) the peer's work. Undo is local-ops-only; stale
    // local undo entries are dropped/re-resolved by UUID at undo time (miss 09).
    if( staged )
        commit.Push( wxT( "Collaborative edit" ), SKIP_UNDO );

    for( BOARD_ITEM* item : removedItems )
        delete item;

    // The applied remote changes (and any connectivity cleanup they triggered) are now the
    // shared state — fold them into the baseline so the post-apply listener flush doesn't
    // re-broadcast them as a local diff (echo).
    rebaseline();
    s_applyingRemote = false;
}

// Group membership across remote applies (sync audit SYNC-04). A group/generator blob
// is parsed in a throwaway board that holds none of its members, so it arrives empty;
// and replacing a member removes the old object from its group. Both are repaired
// after the apply's Push: each group's DECLARED member list (from its last applied
// blob) is resolved against the live board, and a replaced member rejoins the group
// its predecessor was in. Plain EDA_GROUP::AddItem — membership is not undo-tracked
// state here (remote applies are SKIP_UNDO) and fires no listener, so it never echoes.
std::map<std::string, std::vector<std::string>> g_groupDecl;

void relinkGroups( BOARD& aBoard, const std::set<std::string>& aTouched,
                   const std::vector<std::pair<std::string, KIID>>& aRejoin )
{
    auto relink = [&]( PCB_GROUP* aGroup )
    {
        auto decl = g_groupDecl.find( toUtf8( aGroup->m_Uuid.AsString() ) );

        if( decl == g_groupDecl.end() )
            return;

        bool relevant = aTouched.count( decl->first ) > 0;

        for( size_t i = 0; !relevant && i < decl->second.size(); ++i )
            relevant = aTouched.count( decl->second[i] ) > 0;

        if( !relevant )
            return;

        for( const std::string& m : decl->second )
        {
            BOARD_ITEM* item = aBoard.ResolveItem( KIID( wxString::FromUTF8( m.c_str() ) ), true );

            if( !item || item == aGroup || item->GetParentGroup() == aGroup )
                continue;

            if( EDA_GROUP* old = item->GetParentGroup() )
                old->RemoveItem( item );

            aGroup->AddItem( item );
        }
    };

    for( PCB_GROUP* g : aBoard.Groups() )
        relink( g );

    for( PCB_GENERATOR* g : aBoard.Generators() )
        relink( g );

    for( const auto& [itemId, groupId] : aRejoin )
    {
        BOARD_ITEM* item  = aBoard.ResolveItem( KIID( wxString::FromUTF8( itemId.c_str() ) ), true );
        BOARD_ITEM* group = aBoard.ResolveItem( groupId, true );

        if( !item || !group || item->GetParentGroup() )
            continue;

        if( group->Type() == PCB_GROUP_T || group->Type() == PCB_GENERATOR_T )
            static_cast<PCB_GROUP*>( group )->AddItem( item );
    }
}

// v2 items apply: removed by uuid; added/changed are an idempotent per-item upsert —
// parse the blob (wrapping bare non-footprint payloads in a live-board envelope),
// then replace any existing item sharing the parsed uuid. Runs inside the apply
// COROUTINE (see kicadCollabApplyItems), via BOARD_COMMIT like every remote op.
void doApplyItems( PCB_EDIT_FRAME* aFrame, const json& aPayload )
{
    // ysync 0012 #2: flush pending local intent first, then resolve the queued
    // payload to the doc's latest content at execution time (see the eeschema
    // twin and resolveItemsWire).
    if( g_flushScheduled )
        flushDiff();

    const json aWire = pcbjam_collab::resolveItemsWire( aPayload );

    BOARD* board = aFrame->GetBoard();

    s_applyingRemote = true;

    BOARD_COMMIT commit( aFrame );
    bool         staged = false;

    std::vector<std::string> touched;   // root uuids this apply acts on (targeted rebaseline)

    // Owned by nobody once the SKIP_UNDO commit detaches them — freed after Push.
    std::vector<BOARD_ITEM*> removedItems;

    // (replacement uuid, group its predecessor belonged to) — SYNC-04.
    std::vector<std::pair<std::string, KIID>> rejoin;

    std::set<std::string> removedIds;

    for( const json& rid : aWire.value( "removed", json::array() ) )
        removedIds.insert( rid.get<std::string>() );

    for( const std::string& rid : removedIds )
    {
        KIID id( wxString::FromUTF8( rid.c_str() ) );

        touched.push_back( rid );

        if( BOARD_ITEM* item = board->ResolveItem( id, /*allowNullptr*/ true ) )
        {
            if( FOOTPRINT* pfp = item->GetParentFootprint() )
            {
                // Covered by the parent's own removal when the whole footprint
                // goes. A BARE child removal must remove the child itself
                // (bug 03 receiving half) — the sender now lifts these to a
                // parent re-blob, but Y-rendered wires can still carry them.
                if( removedIds.count( toUtf8( pfp->m_Uuid.AsString() ) ) )
                    continue;
            }

            commit.Remove( item );

            // A bare child "removal" of a PCB_FIELD_T is a hide, not a detach —
            // the field stays owned by its parent footprint.
            if( item->Type() != PCB_FIELD_T )
                removedItems.push_back( item );

            staged = true;
        }
    }

    auto upsert = [&]( const json& w )
    {
        std::string sexpr = w.value( "sexpr", "" );
        size_t      p     = sexpr.find_first_not_of( " \t\r\n" );

        if( p == std::string::npos )
            return;

        std::string trimmed = sexpr.substr( p );

        // Peer-emitted blobs are already enveloped (or a bare footprint, which the
        // parser accepts top-level); bare Y.Doc-rendered items need the envelope.
        if( trimmed.rfind( "(kicad_pcb", 0 ) != 0 && trimmed.rfind( "(footprint", 0 ) != 0 )
            trimmed = wrapInBoardEnvelope( *board, trimmed );

        BOARD_ITEM* parsed = makeFromBlob( *board, trimmed );

        if( !parsed )
        {
            EM_ASM( { console.log( "[collab] pcbnew applyItems: blob parse failed" ); } );
            return;
        }

        if( parsed->Type() == PCB_GROUP_T || parsed->Type() == PCB_GENERATOR_T )
            g_groupDecl[toUtf8( parsed->m_Uuid.AsString() )] = pcbjam_collab::sexprGroupMembers( trimmed );

        if( BOARD_ITEM* existing = board->ResolveItem( parsed->m_Uuid, /*allowNullptr*/ true ) )
        {
            // Replacing by uuid; a (shouldn't-happen) child match replaces its parent.
            if( FOOTPRINT* fp = existing->GetParentFootprint() )
                existing = fp;

            // Update IN PLACE when the kinds match (sync audit SYNC-08): the live object
            // keeps its identity, so the local undo stack's pickers — which point at it —
            // stay valid. Replacing the object freed what those pickers pointed at: an
            // undo after a peer's edit then swapped its image into freed memory and
            // emitted nothing. SwapItemData is the undo system's own restore primitive
            // (parent + group membership preserved). Groups/generators keep the
            // replace+relink path: swapping would move their member sets.
            if( existing->Type() == parsed->Type() && existing->Type() != PCB_GROUP_T
                && existing->Type() != PCB_GENERATOR_T )
            {
                // Same sequence as BOARD_COMMIT::Revert's CHT_MODIFY: the view and the
                // connectivity index hold pointers to the item's CHILDREN (a footprint's
                // pads), which the swap moves to `parsed` — take the item out first,
                // put it back after, so neither keeps a pointer into what gets freed.
                KIGFX::VIEW* view = aFrame->GetCanvas()->GetView();
                auto         connectivity = board->GetConnectivity();
                commit.Modify( existing );
                view->Remove( existing );
                connectivity->Remove( existing );
                existing->SwapItemData( parsed );
                view->Add( existing );
                connectivity->Add( existing );
                removedItems.push_back( parsed );   // now holds the OLD data; freed after Push
                touched.push_back( toUtf8( existing->m_Uuid.AsString() ) );
                staged = true;
                return;
            }

            // SYNC-04: the replacement rejoins its predecessor's group after Push.
            if( EDA_GROUP* group = existing->GetParentGroup() )
                rejoin.emplace_back( toUtf8( parsed->m_Uuid.AsString() ), group->AsEdaItem()->m_Uuid );

            commit.Remove( existing );
            removedItems.push_back( existing );
        }

        touched.push_back( toUtf8( parsed->m_Uuid.AsString() ) );

        commit.Add( parsed );
        staged = true;
    };

    for( const json& w : aWire.value( "added", json::array() ) )
        upsert( w );
    for( const json& w : aWire.value( "changed", json::array() ) )
        upsert( w );

    // SKIP_UNDO: remote applies never land on the local undo stack (see doApply).
    if( staged )
        commit.Push( wxT( "Collaborative edit (items)" ), SKIP_UNDO );

    for( BOARD_ITEM* item : removedItems )
        delete item;

    for( const std::string& rid : removedIds )
        g_groupDecl.erase( rid );

    relinkGroups( *board, std::set<std::string>( touched.begin(), touched.end() ), rejoin );

    // Fold ONLY the applied uuids into the baseline (echo suppression), then flush:
    // anything else that now differs — a concurrent local edit, cleanup this apply's
    // Push produced — broadcasts as a normal local diff instead of being swallowed.
    rebaselineTouched( board, touched );
    s_applyingRemote = false;
    scheduleFlush();
}

// ── Plugin edits (plugins 0023) ──────────────────────────────────────────────
// A plugin's create / change / delete of board items as ONE local KiCad commit. Unlike
// doApplyItems (a peer's edit: SKIP_UNDO, echo-suppressed), this is the user's own edit made
// through a plugin: it lands on the undo stack ("Undo <plugin>: <label>") and the collab
// listener broadcasts it like any local commit. All or nothing: every item is parsed and every
// id resolved before anything is staged.

// Board items a plugin may create, change or delete (0023 "What may be edited"). Groups and
// generators are out: replacing them moves member sets (see relinkGroups).
bool pluginEditableType( KICAD_T aType )
{
    switch( aType )
    {
    case PCB_TRACE_T:
    case PCB_ARC_T:
    case PCB_VIA_T:
    case PCB_ZONE_T:
    case PCB_FOOTPRINT_T:
    case PCB_SHAPE_T:
    case PCB_TEXT_T:
    case PCB_TEXTBOX_T:
    case PCB_DIM_ALIGNED_T:
    case PCB_DIM_LEADER_T:
    case PCB_DIM_CENTER_T:
    case PCB_DIM_RADIAL_T:
    case PCB_DIM_ORTHOGONAL_T:
        return true;
    default:
        return false;
    }
}

// One plugin item: a bare item s-expr parsed against the live board's layer and net tables,
// like makeFromBlob, but strict: exactly one editable top-level item, and an unknown net is
// refused (MapNets would add it to the live board outside any commit). Sets aCode on failure.
BOARD_ITEM* parsePluginItem( BOARD& aBoard, const std::string& aSexpr, std::string& aCode )
{
    aCode = "INVALID";
    const size_t first = aSexpr.find_first_not_of( " \t\r\n" );

    if( first == std::string::npos || aSexpr.compare( first, 10, "(kicad_pcb" ) == 0 )
        return nullptr;

    // Nets go by name, as KiCad 10 writes them. A bare net code would bind to nothing (the board
    // file has no net table any more) and silently disconnect the item.
    for( size_t at = aSexpr.find( "(net", first ); at != std::string::npos; at = aSexpr.find( "(net", at + 4 ) )
    {
        size_t p = at + 4;

        if( p >= aSexpr.size() || !std::isspace( static_cast<unsigned char>( aSexpr[p] ) ) )
            continue;                   // (net_tie_pad_groups …), (netclass …)

        while( p < aSexpr.size() && std::isspace( static_cast<unsigned char>( aSexpr[p] ) ) )
            ++p;

        if( p < aSexpr.size() && std::isdigit( static_cast<unsigned char>( aSexpr[p] ) ) )
        {
            aCode = "UNKNOWN_NET";
            return nullptr;
        }
    }

    CLIPBOARD_IO io;
    io.SetBoard( &aBoard );
    BOARD_ITEM* parsed = nullptr;

    try
    {
        parsed = io.PCB_IO_KICAD_SEXPR::Parse(
                wxString::FromUTF8( wrapInBoardEnvelope( aBoard, aSexpr.substr( first ) ).c_str() ) );
    }
    catch( ... )
    {
        return nullptr;
    }

    if( !parsed )
        return nullptr;

    if( parsed->Type() != PCB_T )
    {
        delete parsed;
        return nullptr;
    }

    BOARD* clip = static_cast<BOARD*>( parsed );
    std::vector<BOARD_ITEM*> items;

    for( BOARD_ITEM* i : clip->Tracks() )      items.push_back( i );
    for( BOARD_ITEM* i : clip->Zones() )       items.push_back( i );
    for( BOARD_ITEM* i : clip->Drawings() )    items.push_back( i );
    for( BOARD_ITEM* i : clip->Footprints() )  items.push_back( i );
    for( BOARD_ITEM* i : clip->Points() )      items.push_back( i );
    for( BOARD_ITEM* i : clip->Generators() )  items.push_back( i );
    for( BOARD_ITEM* i : clip->Groups() )      items.push_back( i );

    if( items.size() != 1 || !pluginEditableType( items[0]->Type() ) )
    {
        delete clip;
        return nullptr;
    }

    for( BOARD_CONNECTED_ITEM* c : clip->AllConnectedItems() )
    {
        if( !c->GetNetname().IsEmpty() && !aBoard.FindNet( c->GetNetname() ) )
        {
            aCode = "UNKNOWN_NET";
            delete clip;
            return nullptr;
        }
    }

    clip->MapNets( &aBoard );

    BOARD_ITEM* found = items[0];
    clip->Remove( found );
    found->SetParent( &aBoard );       // before clip is freed (see makeFromBlob)
    found->SetParentGroup( nullptr );

    if( FOOTPRINT* fp = dynamic_cast<FOOTPRINT*>( found ) )
    {
        fp->ResolveComponentClassNames( &aBoard, fp->GetTransientComponentClassNames() );
        fp->ClearTransientComponentClassNames();
    }

    delete clip;
    aCode.clear();
    return found;
}

// Held by a collaborator: the item, or for a footprint any of its children, since replacing or
// removing a footprint rewrites its pads too. (Locks are per selected item, which can be a pad.)
bool pluginHeld( BOARD_ITEM* aItem )
{
    bool held = PCBJAM_REMOTE_LOCK::IsLocked( aItem->m_Uuid );

    if( !held && aItem->Type() == PCB_FOOTPRINT_T )
        static_cast<FOOTPRINT*>( aItem )->RunOnChildren(
                [&]( BOARD_ITEM* aChild ) { held = held || PCBJAM_REMOTE_LOCK::IsLocked( aChild->m_Uuid ); },
                RECURSE_MODE::RECURSE );

    return held;
}

// A plugin footprint's children keep their ids only where they name a child of the footprint
// they replace (none for a new footprint), once each; the rest get fresh ids, as KiCad's paste
// does. An id copied from another item would otherwise exist twice on the board, out of reach
// of that item's holds.
void freshChildIds( FOOTPRINT* aParsed, BOARD_ITEM* aExisting )
{
    std::set<KIID> own;

    if( aExisting )
        static_cast<FOOTPRINT*>( aExisting )->RunOnChildren(
                [&]( BOARD_ITEM* aChild ) { own.insert( aChild->m_Uuid ); }, RECURSE_MODE::RECURSE );

    aParsed->RunOnChildren(
            [&]( BOARD_ITEM* aChild )
            {
                if( !own.erase( aChild->m_Uuid ) )
                    const_cast<KIID&>( aChild->m_Uuid ) = KIID();
            },
            RECURSE_MODE::RECURSE );
}

json doPluginEdit( PCB_EDIT_FRAME* aFrame, const json& aReq )
{
    using pcbjam_plugin_edit::error;

    if( pcbjam_open::busy() )
        return error( "BUSY" );

    // The person is in the middle of a tool (a move, a wire): not "opening a file".
    if( !aFrame->ToolStackIsEmpty() )
        return error( "TOOL_ACTIVE" );

    if( PCBJAM_READ_ONLY::IsReadOnly() )
        return error( "READ_ONLY" );

    // Local intent from before this edit reaches the doc as its own diff first.
    if( g_flushScheduled )
        flushDiff();

    BOARD*                   board = aFrame->GetBoard();
    json                     held = json::array(), missing = json::array();
    std::set<std::string>    ids;
    std::vector<BOARD_ITEM*> removing;

    struct UPSERT
    {
        BOARD_ITEM* parsed;
        BOARD_ITEM* existing;
    };

    std::vector<UPSERT> upserts;
    auto discard = [&]() { for( UPSERT& u : upserts ) delete u.parsed; };

    for( const json& rid : aReq.value( "remove", json::array() ) )
    {
        const std::string id = rid.get<std::string>();

        if( !ids.insert( id ).second )
            return error( "INVALID", json::array( { id } ) );

        BOARD_ITEM* item = board->ResolveItem( KIID( wxString::FromUTF8( id.c_str() ) ), true );

        if( !item )
            missing.push_back( id );
        else if( item->GetParentFootprint() || !pluginEditableType( item->Type() ) )
            return error( "INVALID", json::array( { id } ) );   // pads change through their footprint
        else if( pluginHeld( item ) )
            held.push_back( id );
        else
            removing.push_back( item );
    }

    for( const json& u : aReq.value( "upsert", json::array() ) )
    {
        std::string code;
        BOARD_ITEM* parsed = parsePluginItem( *board, u.value( "sexpr", "" ), code );

        if( !parsed )
        {
            discard();
            return error( code.c_str() );
        }

        const std::string id = toUtf8( parsed->m_Uuid.AsString() );
        BOARD_ITEM*       existing = board->ResolveItem( parsed->m_Uuid, true );

        // One entry per id; an id keeps its item type; only top-level items are addressed.
        if( !ids.insert( id ).second
            || ( existing && ( existing->GetParentFootprint() || existing->Type() != parsed->Type() ) ) )
        {
            delete parsed;
            discard();
            return error( "INVALID", json::array( { id } ) );
        }

        if( existing && pluginHeld( existing ) )
            held.push_back( id );

        if( parsed->Type() == PCB_FOOTPRINT_T )
            freshChildIds( static_cast<FOOTPRINT*>( parsed ), existing );

        upserts.push_back( { parsed, existing } );
    }

    if( !missing.empty() || !held.empty() )
    {
        discard();
        return missing.empty() ? error( "HELD", held ) : error( "MISSING", missing );
    }

    BOARD_COMMIT             commit( aFrame );
    std::vector<BOARD_ITEM*> oldImages;   // swap leftovers holding the OLD data, freed after Push
    json                     added = json::array(), changed = json::array(), removed = json::array();
    KIGFX::VIEW*             view = aFrame->GetCanvas()->GetView();
    auto                     connectivity = board->GetConnectivity();

    for( BOARD_ITEM* item : removing )
    {
        removed.push_back( toUtf8( item->m_Uuid.AsString() ) );
        commit.Remove( item );           // the undo stack owns it now
    }

    for( UPSERT& u : upserts )
    {
        const std::string id = toUtf8( u.parsed->m_Uuid.AsString() );

        if( u.existing )
        {
            // In place, as doApplyItems does (SYNC-08): the live object keeps its identity, so
            // earlier undo pickers that point at it stay valid. Modify() takes the undo image
            // first; the view and connectivity let go of the children the swap moves.
            commit.Modify( u.existing );
            view->Remove( u.existing );
            connectivity->Remove( u.existing );
            u.existing->SwapItemData( u.parsed );
            view->Add( u.existing );
            connectivity->Add( u.existing );
            oldImages.push_back( u.parsed );
            changed.push_back( id );
        }
        else
        {
            commit.Add( u.parsed );
            added.push_back( id );
        }
    }

    commit.Push( wxString::FromUTF8( aReq.value( "label", std::string( "Plugin edit" ) ).c_str() ) );

    for( BOARD_ITEM* old : oldImages )
        delete old;

    return json{ { "status", "applied" }, { "added", added }, { "changed", changed }, { "removed", removed } };
}

// Test/PoC move (the BOARD_COMMIT body for kicadCollabTestMoveFirst). Run inside a COROUTINE by
// the caller — the context native tool edits and doApply run in, serialized through the apply
// queue. (Under the retired asyncify runtime the virtual `BOARD_ITEM::Move` additionally
// mis-dispatched off that context; same lesson as eeschema's devirtualized move.)
void collabTestMove( PCB_EDIT_FRAME* aFrame, BOARD_ITEM* aItem, int aDx, int aDy )
{
    BOARD_COMMIT commit( aFrame );
    commit.Modify( aItem );
    aItem->Move( VECTOR2I( aDx, aDy ) );
    commit.Push( wxT( "Collab test move" ) );
}

// ───────────────────────── collab presence (collab-presence 0002) ─────────────────────────
//
// Ephemeral presence: emit THIS tab's selection + cursor to JS (they ride Yjs awareness),
// and render REMOTE peers' cursors + selection outlines into a per-user-colored
// KIGFX::VIEW_OVERLAY. Never via the SELECTED/BRIGHTENED item flags — those have one
// global color and mutate real selection state (events, serialization, races with the
// local user); the overlay's command list takes a COLOR4D per command, never enters
// m_selection, and never serializes.
//
// Zero kicad-fork changes: the input triggers are wx-layer Bind() handlers on the GAL
// canvas (bound after WX_VIEW_CONTROLS' own, so they run FIRST and Skip() onward), the
// selection is read from PCB_SELECTION_TOOL after the event settles (CallAfter), and the
// repaint is the MakeOverlay()/VIEW::Update()/ForceRefresh() combo the cross-probe flash
// already uses. Selection changes with no closing canvas event (Edit→Select All from the
// menu) are missed until the next input or board change — acceptable for an ephemeral
// layer that fully resyncs on every emit.
//
// The state + event/scheduling machinery live in the shared pcbjam_presence::CORE
// (collab_presence_core.h); this TU supplies only the pcbnew-specific hooks:
// frame/tool lookup, KIID resolution via BOARD::ResolveItem, the {uuids,fpPaths}
// selection payload (0006), and the per-peer draw (exact-outline highlight + xsel
// ghosts matched against footprint GetPath() tails).

// The full selection emit payload (0006): the uuids plus, for every selected
// FOOTPRINT, its schematic link — the GetPath() KIID_PATH string ending in the
// symbol uuid. eeschema peers highlight the corresponding symbols from it.
json selectionPayload( PCB_EDIT_FRAME* aFrame );

// Cross-app selection (0006): the footprints a peer's xsel (eeschema symbol
// uuids) resolves to on this board — every footprint whose GetPath() ends in
// the symbol uuid (a reused sheet legitimately maps one symbol to N
// footprints). The per-call linear scan reflects the live board with no index
// to invalidate; boards are small relative to the redraw's own draw cost.
// ONE resolver shared by the ghost render and the test probe
// (kicadCollabTestGetCrossMapped), so the assertion can't drift from the pixels.
std::vector<FOOTPRINT*> resolveXsel( PCB_EDIT_FRAME* aFrame, const pcbjam_presence::PEER& aPeer )
{
    std::vector<FOOTPRINT*> fps;

    for( const KIID& symId : aPeer.xsel )
    {
        for( FOOTPRINT* fp : aFrame->GetBoard()->Footprints() )
        {
            const KIID_PATH& path = fp->GetPath();

            if( !path.empty() && path.back() == symId )
                fps.push_back( fp );
        }
    }

    return fps;
}

pcbjam_presence::CORE& presenceCore()
{
    static pcbjam_presence::CORE core = []()
    {
        pcbjam_presence::CORE c;

        c.frame = []() -> EDA_DRAW_FRAME* { return pcbFrame(); };

        c.selectionTool = []( EDA_DRAW_FRAME* fr ) -> SELECTION_TOOL*
        {
            return fr->GetToolManager()->GetTool<PCB_SELECTION_TOOL>();
        };

        c.selectionEmitPayload = []( EDA_DRAW_FRAME* fr ) -> json
        {
            return selectionPayload( static_cast<PCB_EDIT_FRAME*>( fr ) );
        };

        c.resolveItem = []( EDA_DRAW_FRAME* fr, const KIID& id ) -> EDA_ITEM*
        {
            return static_cast<PCB_EDIT_FRAME*>( fr )->GetBoard()
                    ->ResolveItem( id, /*aAllowNullptrReturn*/ true );
        };

        // Plugin highlight (plugins 0025 §5.4): KiCad's net highlight, as the highlight-net tool sets it.
        c.netExists = []( EDA_DRAW_FRAME* fr, const wxString& name ) -> bool
        {
            return static_cast<PCB_EDIT_FRAME*>( fr )->GetBoard()->FindNet( name ) != nullptr;
        };

        c.showNets = []( EDA_DRAW_FRAME* fr, const std::vector<wxString>& names )
        {
            BOARD*        board = static_cast<PCB_EDIT_FRAME*>( fr )->GetBoard();
            std::set<int> codes;

            for( const wxString& name : names )
                if( NETINFO_ITEM* net = board->FindNet( name ) )
                    codes.insert( net->GetNetCode() );

            KIGFX::VIEW* view = fr->GetCanvas()->GetView();
            view->GetPainter()->GetSettings()->SetHighlight( codes, !codes.empty() );
            view->UpdateAllLayersColor();
        };

        c.drawPeerShapes = []( pcbjam_presence::CORE& aCore, EDA_DRAW_FRAME* aFrame,
                               const pcbjam_presence::PEER& peer, const KIGFX::COLOR4D& color,
                               double px )
        {
            PCB_EDIT_FRAME* fr    = static_cast<PCB_EDIT_FRAME*>( aFrame );
            BOARD*          board = fr->GetBoard();
            pcbjam_presence::TAG_RECTS tags;   // one tag per cluster of items

            // Draw ONE item's selection box under the given style. Exact-geometry
            // outline (style shape 5): footprints hug their bounding hull,
            // everything else its transformed shape. Runs on the apply
            // coroutine, falls back to the bbox on anything that can't
            // produce a polygon.
            auto drawItem = [&]( BOARD_ITEM* item, const std::string& name,
                                 const KIGFX::COLOR4D& itemColor,
                                 const pcbjam_presence::STYLE& style )
            {
                SHAPE_POLY_SET outline;

                if( style.selShape == 5 )
                {
                    try
                    {
                        int pad = KiROUND( style.selPaddingPx * px );
                        int err = KiROUND( px ) + 1;

                        if( item->Type() == PCB_FOOTPRINT_T )
                        {
                            outline = static_cast<FOOTPRINT*>( item )->GetBoundingHull();

                            if( pad > 0 )
                                outline.Inflate( pad, CORNER_STRATEGY::ROUND_ALL_CORNERS, err );
                        }
                        else
                        {
                            item->TransformShapeToPolygon( outline, (PCB_LAYER_ID) itemLayer( item ),
                                                           pad, err, ERROR_OUTSIDE );
                        }
                    }
                    catch( ... )
                    {
                        outline.RemoveAllContours();
                    }
                }

                pcbjam_presence::drawSelectionBox( aCore.overlay.get(), aCore.chipOverlay.get(),
                                                   aCore.textOverlay.get(),
                                                   item->ViewBBox(), name, itemColor, px,
                                                   style, &outline, &tags );
            };

            // Reviewer (commenter) peers draw with the dashed/softer reviewer
            // style and a suffixed label (comments-ux 0003 §5.2).
            const pcbjam_presence::STYLE& base = peer.reviewer
                                                 ? pcbjam_presence::reviewerStyle( aCore.style )
                                                 : aCore.style;
            const std::string label = pcbjam_presence::peerLabel( aCore.style, peer.name,
                                                                  peer.reviewer );

            for( const KIID& id : peer.selection )
            {
                BOARD_ITEM* item = board->ResolveItem( id, /*aAllowNullptrReturn*/ true );

                if( !item )
                    continue;   // not on this board (yet) — skip silently

                drawItem( item, label, color, base );
            }

            // Cross-app ghosts (0006) — see resolveXsel for the path-tail matching.
            if( !peer.xsel.empty() )
            {
                pcbjam_presence::STYLE ghost = pcbjam_presence::ghostStyle( base );

                for( FOOTPRINT* fp : resolveXsel( fr, peer ) )
                    drawItem( fp, label, color, ghost );
            }
        };

        return c;
    }();

    return core;
}

json selectionPayload( PCB_EDIT_FRAME* aFrame )
{
    json payload;
    payload["uuids"]   = presenceCore().selectionUuids( aFrame );
    payload["fpPaths"] = json::array();

    PCB_SELECTION_TOOL* selTool = aFrame->GetToolManager()->GetTool<PCB_SELECTION_TOOL>();

    if( !selTool )
        return payload;

    for( EDA_ITEM* item : selTool->GetSelection() )
    {
        if( item->Type() != PCB_FOOTPRINT_T )
            continue;

        const KIID_PATH& path = static_cast<FOOTPRINT*>( item )->GetPath();

        if( !path.empty() )
            payload["fpPaths"].push_back( toUtf8( path.AsString() ) );
    }

    return payload;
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


// JS → C++. Apply a remote per-item delta by uuid, through BOARD_COMMIT so connectivity/ratsnest
// recompute the same way a UI edit would (0004 §apply).
//
// BOARD_COMMIT must run on the editor's main loop, not on this embind ccall or a setTimeout
// callback: wxEvtHandler::CallAfter queues onto the app's pending-event list, drained every
// frame by the wasm main loop (src/wasm/evtloop.cpp) — the exact context real UI edits run in.
// Additionally run the mutation inside a COROUTINE via the collab_common.h apply queue: a
// commit body that suspends (connectivity/GAL work) returns early from COROUTINE::Call, so
// applies must serialize with each other and with local edits or they interleave on shared
// commit/listener state (eeschema 0007, drift-trio #10).
void pcbCollabApply( std::string aJson )
{
    // Open-in-flight guard (open_gate.h): never touch the model while a
    // kicadOpenFile chain is suspended mid-load — commits/virtuals would walk
    // a half-built board mid-mutation.
    // Callers gate on kicadOpenFileBusy; fuzzed by tests/kicad/collab-load-fuzz.spec.ts.
    if( pcbjam_open::busy() )
        return;

    json delta = json::parse( aJson, nullptr, /*allow_exceptions*/ false );

    if( delta.is_discarded() )
        return;

    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return;

    pcbjam_collab::runOnCoroutine( fr, [fr, delta]() { doApply( fr, delta ); } );
}


// JS → C++, v2 items wire. Same CallAfter + COROUTINE context as kicadCollabApply
// (the blob parse + commit must run where native edits run — see above).
void pcbCollabApplyItems( std::string aJson )
{
    if( pcbjam_open::busy() ) // open in flight (open_gate.h) — see pcbCollabApply
        return;

    json wire = json::parse( aJson, nullptr, /*allow_exceptions*/ false );

    if( wire.is_discarded() )
        return;

    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return;

    pcbjam_collab::runOnCoroutine( fr, [fr, wire]() { doApplyItems( fr, wire ); } );
}


// JS pull of the full current model as an all-"added" delta (seed/baseline). Also registers the
// change listener on first call.
std::string pcbCollabSnapshot()
{
    if( pcbjam_open::busy() ) // open in flight (open_gate.h) — see pcbCollabApply
        return json{ { "added", json::array() }, { "changed", json::array() },
                     { "removed", json::array() } }.dump();

    BOARD* board = ensureBridge();

    json added = json::array();

    if( board )
    {
        forEachTopItem( *board, [&]( BOARD_ITEM* item ) { added.push_back( itemToJson( item ) ); } );
    }

    // Seed the diff baseline to exactly the model we're handing out, so the first local edit
    // diffs against this snapshot (and we don't re-broadcast the whole model).
    rebaseline();

    return json{ { "added", added }, { "changed", json::array() },
                 { "removed", json::array() } }.dump();
}


// JS pull of the full current model as an all-"added" v2 items wire: one blob per ROOT
// item (a footprint's blob embeds its children — the TS side flattens). Registers the
// listener + rebaselines exactly like kicadCollabSnapshot.
std::string pcbCollabSnapshotItems()
{
    if( pcbjam_open::busy() ) // open in flight (open_gate.h) — see pcbCollabApply
        return json{ { "added", json::array() }, { "changed", json::array() },
                     { "removed", json::array() } }.dump();

    BOARD* board = ensureBridge();

    json added = json::array();

    if( board )
    {
        noteHeaderBaseline( *board ); // the header this snapshot agrees on (WP4)
        noteProjectBaseline( pcbFrame() ); // …and the project settings (WP5)
        noteEmbeddedBaseline( *board ); // …and the embedded fonts (embedded_sync.h)

        auto push = [&]( BOARD_ITEM* item )
        {
            std::string sexpr = blobForItem( board, item );

            if( !sexpr.empty() )    // P-5: never seed a hollow envelope
                added.push_back( json{ { "sexpr", sexpr }, { "parent", nullptr } } );
        };

        for( FOOTPRINT* fp : board->Footprints() )  push( fp );
        for( PCB_TRACK* t : board->Tracks() )       push( t );
        for( ZONE* z : board->Zones() )             push( z );
        for( BOARD_ITEM* d : board->Drawings() )    push( d );
        // Every other root collection the board writer serializes (sync audit
        // SYNC-05): a root the snapshot skips never reaches the doc from a seed.
        for( PCB_POINT* pt : board->Points() )      push( pt );
        for( PCB_GENERATOR* g : board->Generators() ) push( g );
        for( PCB_GROUP* g : board->Groups() )       push( g );
    }

    rebaseline();

    return json{ { "added", added }, { "changed", json::array() },
                 { "removed", json::array() } }.dump();
}


// Programmatically save the in-memory board to a .kicad_pcb file, without driving
// the Save As dialog — pcbnew's analogue of pl_editor's kicadSaveDrawingSheet.
// Serializes exactly what the editor has loaded via the same writer eeschema/pcbnew
// use, so a test can read the file back from MEMFS and assert the file ⇄ Y.Doc
// round trip (README §A; feature 0004). Uses only public PCB_IO_KICAD_SEXPR API.
// C++ → JS save notification (standalone-hardening save routing). Called from the
// kicad fork's save chokepoint (PCB_EDIT_FRAME::SavePcbFile) after a successful
// write to MEMFS, so the web app can route the saved bytes onward (API upload,
// local-disk write-back, download). No-op without a JS listener.
// KICAD_MERGED_EMBIND: identical definition in eeschema_embind.cpp; the merged image
// gets the one in kicad_editor_embind.cpp (both fork save chokepoints call it).
#ifndef KICAD_MERGED_EMBIND
extern "C" void kicadCollabOnSave( const char* aPath )
{
    EM_ASM( {
        if( window.kicadCollab && window.kicadCollab.onSave )
            window.kicadCollab.onSave( UTF8ToString( $0 ) );
    }, aPath );
}
#endif // !KICAD_MERGED_EMBIND

// Merged-image dispatch probe (kicad_editor_embind.cpp): is the active top window the
// PCB editor? Each shared JS entry routes to the pcb*/sch* implementation whose frame
// is live — exactly the null-check its body starts with anyway.
bool pcbEditorActive()
{
    return pcbFrame() != nullptr;
}


void kicadSaveBoard( std::string path )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return;

    BOARD* board = fr->GetBoard();

    if( !board )
        return;

    try
    {
        PCB_IO_KICAD_SEXPR io;
        io.SaveBoard( wxString::FromUTF8( path.c_str() ), board );
    }
    catch( ... )
    {
        // Don't abort the wasm runtime on a save failure; the JS caller detects it
        // by the file being absent / empty.
    }
}


// Plugin exports in the browser (plugins 0029): the four fabrication exports kicad_tools
// --fab-batch runs on the server, on the board this editor has open, into MEMFS under
// aOutDir/<kind>/ (fab_export.h, shared with kicad_tools). aOptionWords: the option words of
// kicad_tools --fab-batch (plugins 0027), one per line; empty for the plain exports.
// Synchronous: the page shows its notice first. Not while a file is opening or the person is
// in the middle of a tool (a move, a route): the board is then between two states, and so
// would the files be.
std::string pcbFabExport( std::string aOutDir, std::string aKindsCsv, std::string aOptionWords )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr || !fr->GetBoard() )
        return R"({"ok":false,"error":"NO_EDITOR"})";

    if( pcbjam_open::busy() )
        return R"({"ok":false,"error":"BUSY"})";

    if( !fr->ToolStackIsEmpty() )
        return R"({"ok":false,"error":"TOOL_ACTIVE"})";

    return pcbjam_fab_export::run( fr->GetBoard(), aOutDir, aKindsCsv, aOptionWords );
}


// Test/PoC helper: move the first top-level board item by (dx,dy) IU via a real BOARD_COMMIT,
// firing the listener — a deterministic local edit for the two-tab demo / e2e. Returns the
// moved item's uuid.
std::string pcbCollabTestMoveFirst( int aDx, int aDy )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return "";

    std::string movedId;

    forEachTopItem( *fr->GetBoard(), [&]( BOARD_ITEM* item )
                    {
                        if( !movedId.empty() )
                            return;

                        movedId = toUtf8( item->m_Uuid.AsString() );
                        // Main loop + apply coroutine (runOnCoroutine) — same
                        // wrapping as doApply.
                        pcbjam_collab::runOnCoroutine( fr, [fr, item, aDx, aDy]() {
                            collabTestMove( fr, item, aDx, aDy );
                        } );
                    } );

    return movedId;
}


// Test helper: read an item's position by uuid as "x,y" (internal units).
std::string pcbCollabGetPos( std::string aId )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return "";

    KIID id( wxString::FromUTF8( aId.c_str() ) );

    if( BOARD_ITEM* item = fr->GetBoard()->ResolveItem( id, /*allowNullptr*/ true ) )
    {
        VECTOR2I p = item->GetPosition();
        return std::to_string( p.x ) + "," + std::to_string( p.y );
    }

    return "";
}


// Guide overlay (overlay-system 0002 M3): an item's bounding box as
// {"x","y","w","h"} in IU; "" when the uuid does not resolve.
std::string pcbItemBBox( std::string aId )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return "";

    KIID id( wxString::FromUTF8( aId.c_str() ) );

    if( BOARD_ITEM* item = fr->GetBoard()->ResolveItem( id, /*allowNullptr*/ true ) )
    {
        BOX2I bb = item->GetBoundingBox();
        return "{\"x\":" + std::to_string( bb.GetX() ) + ",\"y\":" + std::to_string( bb.GetY() )
               + ",\"w\":" + std::to_string( bb.GetWidth() ) + ",\"h\":" + std::to_string( bb.GetHeight() ) + "}";
    }

    return "";
}


// Guide overlay (overlay-system 0004 H3): the board as a guided tour sees it, as JSON —
// {"outlineClosed", "activeLayer", "tracks", "vias", "unrouted",
//  "footprints":[{"uuid","ref","fpid","x","y","angle","side","inside"}],
//  "zones":[{"net","layers":["B.Cu",…],"filled"}]} (positions in IU, angle in degrees 0..360;
//  overlay-system 0005: "rotate a part" is a state a tour can check; 0006: copper zones — rule
//  areas are left out — so "fill the bottom with ground" is one too).
// A pure read (never kicadCollabSnapshotItems, which rebaselines the collab differ):
//   - outlineClosed: Edge.Cuts forms at least one closed outline (NOT inferred from the
//     board's extents, as the plotter / 3D viewer would);
//   - inside: every pad of the footprint lies within that outline (pads, not the bounding
//     box: an edge connector's courtyard and notes deliberately sit on the edge);
//   - unrouted: connections still missing (the ratsnest, every commit keeps it current).
// "{}" while no board frame is up (the schematic page of the merged image).
std::string pcbBoardStatus()
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr || !fr->GetBoard() )
        return "{}";

    BOARD*         board = fr->GetBoard();
    SHAPE_POLY_SET outline;
    const bool     closed = board->GetBoardPolygonOutlines( outline, /*aInferOutlineIfNecessary*/ false )
                            && outline.OutlineCount() > 0;

    auto inOutline = [&]( const VECTOR2I& aPt )
    {
        return closed && outline.Contains( aPt );
    };

    json footprints = json::array();

    for( FOOTPRINT* fp : board->Footprints() )
    {
        bool inside = closed;

        if( fp->Pads().empty() )
        {
            inside = inOutline( fp->GetPosition() );
        }
        else
        {
            for( PAD* pad : fp->Pads() )
            {
                const BOX2I bb = pad->GetBoundingBox();

                if( !inOutline( bb.GetOrigin() ) || !inOutline( bb.GetEnd() )
                    || !inOutline( VECTOR2I( bb.GetLeft(), bb.GetBottom() ) )
                    || !inOutline( VECTOR2I( bb.GetRight(), bb.GetTop() ) ) )
                {
                    inside = false;
                    break;
                }
            }
        }

        footprints.push_back( { { "uuid", toUtf8( fp->m_Uuid.AsString() ) },
                                { "ref", toUtf8( fp->GetReference() ) },
                                { "fpid", toUtf8( fp->GetFPIDAsString() ) },
                                { "x", fp->GetPosition().x },
                                { "y", fp->GetPosition().y },
                                { "angle", fp->GetOrientation().Normalize().AsDegrees() },
                                { "side", itemLayer( fp ) == B_Cu ? "back" : "front" },
                                { "inside", inside } } );
    }

    int tracks = 0;
    int vias = 0;

    for( PCB_TRACK* t : board->Tracks() )
    {
        if( t->Type() == PCB_VIA_T )
            vias++;
        else
            tracks++;
    }

    json zones = json::array();

    for( ZONE* zone : board->Zones() )
    {
        if( zone->GetIsRuleArea() )
            continue;

        json layers = json::array();

        for( PCB_LAYER_ID layer : zone->GetLayerSet().Seq() )
            layers.push_back( toUtf8( BOARD::GetStandardLayerName( layer ) ) );

        zones.push_back( { { "net", toUtf8( zone->GetNetname() ) },
                           { "layers", layers },
                           { "filled", zone->IsFilled() } } );
    }

    const std::shared_ptr<CONNECTIVITY_DATA> conn = board->GetConnectivity();

    json out = { { "outlineClosed", closed },
                 { "activeLayer", toUtf8( BOARD::GetStandardLayerName( fr->GetActiveLayer() ) ) },
                 { "tracks", tracks },
                 { "vias", vias },
                 { "unrouted", conn ? (int) conn->GetUnconnectedCount( false ) : 0 },
                 { "footprints", footprints },
                 { "zones", zones } };
    return out.dump();
}


// ── presence entry points (collab-presence 0002) ────────────────────────────────────────────

// Install the presence input hooks on the GAL canvas (idempotent). Called by the JS
// presence binding at collab attach; also implied by the first kicadCollabSetRemote.
// Handlers Skip() so WX_VIEW_CONTROLS' own processing is untouched; selection checks
// run POST-event via CallAfter (the selection tool acts on the same event after us).
void pcbCollabPresenceStart()
{
    // Presence needs the board listener too (findings Y-1/Y-3) — see eeschema.
    ensureBridge();
    presenceCore().start();
}

// JS → C++: full remote-peers snapshot — `{peers:[{id,name,color,cursor:{x,y}|null,
// selection:[uuid]}]}`, trivially derived from awareness.getStates() and idempotent
// (the overlay is cleared + fully redrawn). An empty peers list clears the overlay.
void pcbCollabSetRemote( std::string aJson )
{
    presenceCore().setRemote( aJson );
}

// JS → C++: cursor-only update for the peers of the last snapshot (findings Y-4).
void pcbCollabSetRemoteCursors( std::string aJson )
{
    presenceCore().setRemoteCursors( aJson );
}

// JS → C++ (collab-presence 0005): comment pin dots — `{pins:[{id,x,y,color,
// resolved}]}`, world IU coords resolved by the TS side from the ydoc anchors.
// Snapshot semantics like SetRemote: cleared + fully redrawn each push.
void pcbCollabSetPins( std::string aJson )
{
    presenceCore().setPins( aJson );
}

// JS → C++ (presence tuner): live-patch the overlay STYLE (partial JSON —
// see collab_presence_style.h) and repaint. Dev-time only in practice, but
// harmless in production (nothing calls it without VITE_PRESENCE_TUNER).
void pcbCollabSetStyle( std::string aJson )
{
    presenceCore().setStyle( aJson );
}

// JS → C++ (comments-ux 0002 F4): live color-theme switch (see pcbjam_theme.h).
void pcbSetColorTheme( std::string aTheme )
{
    pcbjam_theme::setColorTheme( pcbFrame(), aTheme );
}

// Pre-main chrome appearance seed (called at onRuntimeInitialized).
void pcbSetDarkChrome( bool aDark )
{
    pcbjam_theme::setDarkChromeFlag( aDark );
}

// ── Layer bridge (viewer-panels) ─────────────────────────────────────────────
// The React layer panel's read/toggle surface for canvas-only sessions (the wx
// Appearance pane is chrome-hidden there). Per-layer visibility has no
// TOOL_ACTION, so the setter bodies mirror KiCad's IPC handlers
// (pcbnew/api/api_handler_pcb.cpp handleSetVisibleLayers/handleSetActiveLayer —
// compiled into this image but unreachable, nng transport stubbed). Both
// setters are view-only state: nothing touches the document or the save path
// (visibility persists to the .kicad_prl on native, nowhere here).

// Full layer state as one JSON payload:
//   { "active": int, "layers": [{ id, name, canonical, copper, visible, color }] }
// in UI order (the wx Appearance panel's), colors from the live COLOR_SETTINGS
// so the panel's swatches match the canvas theme.
static json layersStateJson( PCB_EDIT_FRAME* aFrame )
{
    BOARD*          board  = aFrame->GetBoard();
    COLOR_SETTINGS* colors = aFrame->GetColorSettings();

    json layers = json::array();

    for( PCB_LAYER_ID layer : board->GetEnabledLayers().UIOrder() )
    {
        layers.push_back( json{
                { "id", static_cast<int>( layer ) },
                { "name", pcbjam_collab::toUtf8( board->GetLayerName( layer ) ) },
                { "canonical", pcbjam_collab::toUtf8( BOARD::GetStandardLayerName( layer ) ) },
                { "copper", IsCopperLayer( layer ) },
                { "visible", board->IsLayerVisible( layer ) },
                { "color", colors ? pcbjam_collab::toUtf8( colors->GetColor( layer ).ToCSSString() )
                                  : std::string() } } );
    }

    return json{ { "active", static_cast<int>( aFrame->GetActiveLayer() ) },
                 { "layers", layers } };
}

// Post-apply push: window.kicadCollab.onLayersState — the panel updates
// event-driven instead of polling (both setters apply on the coroutine, so a
// synchronous re-read right after the embind call would still see old state).
static void emitLayersState( PCB_EDIT_FRAME* aFrame )
{
    std::string s = layersStateJson( aFrame ).dump();
    EM_ASM( {
        if( window.kicadCollab && window.kicadCollab.onLayersState )
            window.kicadCollab.onLayersState( UTF8ToString( $0 ) );
    }, s.c_str() );
}

std::string pcbLayersGetState()
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return "";

    return layersStateJson( fr ).dump();
}

// Show/hide ONE layer. Validated synchronously (frame up, layer enabled);
// the apply itself runs on the coroutine like every other view mutation
// from JS, then pushes the fresh state to onLayersState.
bool pcbLayersSetVisible( int aLayer, bool aVisible )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return false;

    PCB_LAYER_ID layer = static_cast<PCB_LAYER_ID>( aLayer );

    if( !fr->GetBoard()->GetEnabledLayers().Contains( layer ) )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr, layer, aVisible]() {
        BOARD* board = fr->GetBoard();
        LSET   visible = board->GetVisibleLayers();

        visible.set( layer, aVisible );
        board->SetVisibleLayers( visible );

        // Keep the (chrome-hidden but alive) wx Appearance pane in sync —
        // same follow-ups as the IPC handler.
        if( APPEARANCE_CONTROLS* panel = fr->GetAppearancePanel() )
            panel->OnBoardChanged();

        fr->GetCanvas()->SyncLayersVisibility( board );
        fr->Refresh();
        emitLayersState( fr );
    } );

    return true;
}

bool pcbLayersSetActive( int aLayer )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return false;

    PCB_LAYER_ID layer = static_cast<PCB_LAYER_ID>( aLayer );

    if( !fr->GetBoard()->GetEnabledLayers().Contains( layer ) )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr, layer]() {
        fr->SetActiveLayer( layer, /* aForceRedraw */ true );
        emitLayersState( fr );
    } );

    return true;
}

// Tuner helper: a VARIED demo-selection set — labeled uuid groups (smallest +
// largest footprint, the two busiest nets' track segments) so the style
// preview shows the real range of shapes instead of two overlapping items.
std::string pcbCollabTestDemoSet()
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    json groups = json::array();

    if( fr )
    {
        BOARD* board = fr->GetBoard();

        // Footprints by bbox area → smallest and largest.
        FOOTPRINT* smallest = nullptr;
        FOOTPRINT* largest  = nullptr;
        double     minA = 0, maxA = 0;

        for( FOOTPRINT* f : board->Footprints() )
        {
            BOX2I  bb = f->GetBoundingBox();
            double a  = (double) bb.GetWidth() * bb.GetHeight();

            if( !smallest || a < minA ) { smallest = f; minA = a; }
            if( !largest || a > maxA )  { largest = f;  maxA = a; }
        }

        if( smallest )
            groups.push_back( { { "label", "fp small (" + toUtf8( smallest->GetReference() ) + ")" },
                                { "ids", { toUtf8( smallest->m_Uuid.AsString() ) } } } );

        if( largest && largest != smallest )
            groups.push_back( { { "label", "fp large (" + toUtf8( largest->GetReference() ) + ")" },
                                { "ids", { toUtf8( largest->m_Uuid.AsString() ) } } } );

        // Tracks grouped by net → the two busiest nets (capped segment lists).
        std::map<std::string, std::vector<std::string>> nets;

        for( PCB_TRACK* t : board->Tracks() )
        {
            std::string net = toUtf8( t->GetNetname() );

            if( !net.empty() )
                nets[net].push_back( toUtf8( t->m_Uuid.AsString() ) );
        }

        std::vector<std::pair<std::string, std::vector<std::string>>> byCount( nets.begin(),
                                                                               nets.end() );
        std::sort( byCount.begin(), byCount.end(),
                   []( const auto& a, const auto& b ) { return a.second.size() > b.second.size(); } );

        for( size_t i = 0; i < byCount.size() && i < 2; ++i )
        {
            auto ids = byCount[i].second;

            if( ids.size() > 12 )
                ids.resize( 12 );

            groups.push_back( { { "label", "net " + byCount[i].first }, { "ids", ids } } );
        }
    }

    return json{ { "groups", groups } }.dump();
}

// Test/tuner helper: the first N top-level item uuids — real, resolvable KIIDs
// for synthetic remote-selection previews (a solo tab has no peer to borrow from).
std::string pcbCollabTestListItems( int aCount )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    json out = json::array();

    if( fr )
    {
        forEachTopItem( *fr->GetBoard(), [&]( BOARD_ITEM* item )
                        {
                            if( (int) out.size() < aCount && !item->GetParentFootprint() )
                                out.push_back( toUtf8( item->m_Uuid.AsString() ) );
                        } );
    }

    return out.dump();
}

// JS → C++ (0005): pan the view to a world position (comment panel "jump to
// pin"). CallAfter + COROUTINE like every other view mutation from JS.
void pcbCollabSetViewport( double aCx, double aCy )
{
    presenceCore().panTo( aCx, aCy );
}

// JS → C++ (0008 follow-user): fit a leader's world rect into this canvas.
void pcbCollabFitViewport( double aCx, double aCy, double aHalfW, double aHalfH )
{
    presenceCore().fitViewport( aCx, aCy, aHalfW, aHalfH );
}

// JS → C++: open the board's 3D viewer (read-only-viewer / hide-UI sessions have
// no wx View menu). Dispatched like a native edit — CallAfter + COROUTINE via
// runOnCoroutine — so the tool runs on its own stack, where the 3D frame's
// RunMainStack bounce (the 8/12 sleep-park fix) is valid; never from inside a
// parked bridge crossing. Returns false when no board frame is up.
bool pcbShow3DViewer()
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return false;

    pcbjam_collab::runOnCoroutine(
            fr, [fr]() { fr->GetToolManager()->RunAction( ACTIONS::show3DViewer ); } );
    return true;
}

// JS pull of the current viewport transform (world↔screen mapping for the DOM layer):
// `{cx,cy,scale,w,h}` — world center, pixels-per-IU scale, canvas size in px.
std::string pcbCollabGetViewport()
{
    return presenceCore().viewportJson();
}

// JS pull of the CURRENT selection's uuids (presence seed at attach + the e2e's
// no-state-leak probe: a remote render must leave this empty).
std::string pcbCollabGetSelection()
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return "[]";

    return presenceCore().selectionUuids( fr ).dump();
}

// JS pull of the current selection WITH the footprints' schematic paths (0006):
// `{uuids:[…], fpPaths:[…]}` — the same payload checkSelection emits. Seeds the
// cross-app presence at attach; GetSelection above keeps its bare-array shape
// for the pre-0006 callers and the e2e no-leak probe.
std::string pcbCollabGetSelectionFull()
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return "{\"uuids\":[],\"fpPaths\":[]}";

    return selectionPayload( fr ).dump();
}

// Test probe (0006): the board-item uuids the current peers' cross-app
// selections (xsel symbol uuids) resolve to on THIS board — same resolveXsel
// the render uses, so the assertion target can't drift from the pixels.
std::string pcbCollabTestGetCrossMapped()
{
    json arr = json::array();

    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return arr.dump();

    for( const pcbjam_presence::PEER& peer : presenceCore().peers )
    {
        for( FOOTPRINT* fp : resolveXsel( fr, peer ) )
            arr.push_back( toUtf8( fp->m_Uuid.AsString() ) );
    }

    return arr.dump();
}

// Test helper: REALLY select the first top-level item through the selection tool (the
// same call the cross-probe flash uses), then run the presence check — a programmatic
// select has no closing canvas event. Returns the selected uuid.
std::string pcbCollabTestSelectFirst()
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return "";

    BOARD_ITEM* target = nullptr;

    forEachTopItem( *fr->GetBoard(), [&]( BOARD_ITEM* item )
                    {
                        if( !target )
                            target = item;
                    } );

    if( !target )
        return "";

    presenceCore().selectItem( target );

    return toUtf8( target->m_Uuid.AsString() );
}

// Test helper (0006): REALLY select the first FOOTPRINT through the selection
// tool — the deterministic cross-app subject (TestSelectFirst may pick a track,
// which legitimately maps to nothing in eeschema). Returns the uuid, "" if the
// board has no footprints.
std::string pcbCollabTestSelectComponent()
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return "";

    FOOTPRINT* target = nullptr;

    for( FOOTPRINT* fp : fr->GetBoard()->Footprints() )
    {
        target = fp;
        break;
    }

    if( !target )
        return "";

    presenceCore().selectItem( target );

    return toUtf8( target->m_Uuid.AsString() );
}

// Test helper (0007): select a SPECIFIC item by uuid through the selection
// tool. The tiebreak specs need both tabs holding the SAME item, and
// cross-tab "first footprint" iteration order is not guaranteed — a
// ysync-materialized board need not match the seeding tab's parse order.
bool pcbCollabTestSelectByUuid( std::string aUuid )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return false;

    BOARD_ITEM* item = fr->GetBoard()->ResolveItem(
            KIID( wxString::FromUTF8( aUuid.c_str() ) ), /*allowNull*/ true );

    if( !item )
        return false;

    presenceCore().selectItem( item );

    return true;
}

// JS → C++ (0007): the local client LOST the selection tiebreak — release the
// contested items (only those) from the live selection. If an interactive
// tool (move/drag) holds them, cancel it first (ESC semantics — the preview
// reverts); a bare cancel is NOT sent when idle, since ESC on the base
// selection tool would clear the whole selection. Ends with a forced
// selection re-emit (programmatic changes close no canvas event).
void pcbCollabReleaseSelection( std::string aUuidsJson, std::string aHolder )
{
    presenceCore().releaseSelection( aUuidsJson, aHolder );
}

// Plugin platform (editor.select): replace the selection with these items, never
// taking one a collaborator holds. JSON in, JSON out; see CORE::pluginSelect.
// Plugin platform (board.geometry): the open board as finished shapes, a bounded slice per call.
// Read-only; see plugin_board_geometry.h for the contract.
std::string pcbPluginBoardGeometry( std::string aOptionsJson, std::string aCursorJson, double aBudgetMs,
                                    int aMaxChars )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    return pcbjam_plugin_geometry::read( fr ? fr->GetBoard() : nullptr, aOptionsJson, aCursorJson, aBudgetMs,
                                         aMaxChars );
}

// The host feature-detects this before offering editor.select (like kicadPluginPlacementVersion).
static int pluginSelectVersion()
{
    return 1;
}

std::string pcbPluginSelectItems( std::string aUuidsJson )
{
    return presenceCore().pluginSelect( aUuidsJson );
}

std::string pcbPluginHighlight( std::string aJson )
{
    return presenceCore().pluginHighlight( aJson );
}

// Test probe (0007): the current remote soft-lock set as `[{uuid, name}]`.
std::string pcbCollabTestGetLocked()
{
    return presenceCore().locksJson();
}

// Test helper: clear the selection through the tool + run the presence check.
bool pcbCollabTestClearSelection()
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return false;

    fr->CallAfter( [fr]() {
        // ClearSelection is not on the shared SELECTION_TOOL base — the one
        // presence hook that stays editor-typed.
        if( PCB_SELECTION_TOOL* st = fr->GetToolManager()->GetTool<PCB_SELECTION_TOOL>() )
        {
            st->ClearSelection();
            presenceCore().scheduleSelCheck();
        }
    } );

    return true;
}

// Test helper: the s-expr clipboard blob for an item by uuid (what the emit side attaches to an
// `added` payload). Lets the e2e round-trip the blob add path without a real draw.
std::string kicadCollabTestItemBlob( std::string aId )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return "";

    BOARD* board = fr->GetBoard();

    if( BOARD_ITEM* item = board->ResolveItem( KIID( wxString::FromUTF8( aId.c_str() ) ),
                                               /*allowNullptr*/ true ) )
    {
        return blobForItem( board, item );
    }

    return "";
}

// ── ysync-review repro hooks ─────────────────────────────────────────────────
// Local-edit test hooks for the ysync-review repro e2e (docs/features/
// ysync-review on the ysync-review branch): each drives a REAL BOARD_COMMIT on
// the app main loop inside the apply COROUTINE (the collabTestMove wrapping),
// so the COLLAB_LISTENER → flushDiff emit path runs exactly as for a UI edit. Each
// returns false when the uuid doesn't resolve, letting the spec distinguish
// "hook missed the item" from "differ missed the edit" (bug 04).

// Resolve a live board item by uuid, or null (shared by the hooks below).
static BOARD_ITEM* testResolve( PCB_EDIT_FRAME* aFrame, const std::string& aId )
{
    if( !aFrame )
        return nullptr;

    return aFrame->GetBoard()->ResolveItem( KIID( wxString::FromUTF8( aId.c_str() ) ),
                                            /*allowNullptr*/ true );
}

// Delete an item by uuid. With a footprint CHILD uuid this is the bug-03
// sending half (the UI's fp-text delete): the emit must lift to a parent
// re-blob; today it goes out as a bare child removal.
// Run Edit>Undo / read the undo depth — miss 09; frame-generic, collab_common.h.
bool pcbCollabTestUndo()
{
    return pcbjam_collab::testUndo( pcbFrame() );
}

int pcbCollabTestUndoDepth()
{
    return pcbjam_collab::testUndoDepth( pcbFrame() );
}

bool pcbCollabTestRemoveItem( std::string aId )
{
    PCB_EDIT_FRAME* fr = pcbFrame();
    BOARD_ITEM*     item = testResolve( fr, aId );

    if( !item )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr, item]() {
        BOARD_COMMIT commit( fr );
        commit.Remove( item );
        commit.Push( wxT( "Collab test remove" ) );
    } );

    return true;
}

// Rotate an item about its OWN anchor — bug 04: the scalar json carries no
// orientation for footprints, so an anchor-centred rotation is invisible to
// the differ unless a child's absolute position happens to move.
bool pcbCollabTestRotateItem( std::string aId, double aDeg )
{
    PCB_EDIT_FRAME* fr = pcbFrame();
    BOARD_ITEM*     item = testResolve( fr, aId );

    if( !item )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr, item, aDeg]() {
        BOARD_COMMIT commit( fr );
        commit.Modify( item );
        item->Rotate( item->GetPosition(), EDA_ANGLE( aDeg, DEGREES_T ) );
        commit.Push( wxT( "Collab test rotate" ) );
    } );

    return true;
}

// Resize a pad (the pad-properties dialog edit) — bug 04: pads are not visited
// by forEachTopItem at all, so the edit never reaches either wire.
bool pcbCollabTestSetPadSize( std::string aId, int aW, int aH )
{
    PCB_EDIT_FRAME* fr = pcbFrame();
    BOARD_ITEM*     item = testResolve( fr, aId );

    if( !item || item->Type() != PCB_PAD_T )
        return false;

    PAD* pad = static_cast<PAD*>( item );

    pcbjam_collab::runOnCoroutine( fr, [fr, pad, aW, aH]() {
        BOARD_COMMIT commit( fr );
        commit.Modify( pad );
        pad->SetSize( PADSTACK::ALL_LAYERS, VECTOR2I( aW, aH ) );
        commit.Push( wxT( "Collab test pad size" ) );
    } );

    return true;
}

// Drag a track/shape END point only — bug 04: Drawings' json is position-only
// and GetPosition() is the START, so an end-point reshape of a graphic shape
// is invisible (tracks DO carry endpoints — the visible control case).
bool pcbCollabTestMoveEndpoint( std::string aId, int aDx, int aDy )
{
    PCB_EDIT_FRAME* fr = pcbFrame();
    BOARD_ITEM*     item = testResolve( fr, aId );

    if( !item || ( !isTrackType( item->Type() ) && item->Type() != PCB_SHAPE_T ) )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr, item, aDx, aDy]() {
        BOARD_COMMIT commit( fr );
        commit.Modify( item );

        if( isTrackType( item->Type() ) )
        {
            auto* t = static_cast<PCB_TRACK*>( item );
            t->SetEnd( t->GetEnd() + VECTOR2I( aDx, aDy ) );
        }
        else
        {
            auto* s = static_cast<PCB_SHAPE*>( item );
            s->SetEnd( s->GetEnd() + VECTOR2I( aDx, aDy ) );
        }

        commit.Push( wxT( "Collab test endpoint" ) );
    } );

    return true;
}

// 2026-09-29 sync audit: deterministic native edits, deliberately no sync fixes.
// These use the same model setters/BOARD_COMMIT as the UI. Coordinates are IU.
bool pcbCollabTestAuditPolygon( std::string aId, std::string aPoints )
{
    PCB_EDIT_FRAME* fr = pcbFrame();
    BOARD_ITEM* item = testResolve( fr, aId );
    json points = json::parse( aPoints, nullptr, false );
    if( !item || item->Type() != PCB_SHAPE_T || !points.is_array() || points.size() < 3 )
        return false;
    std::vector<VECTOR2I> vertices;
    for( const auto& p : points )
    {
        if( !p.is_array() || p.size() != 2 || !p[0].is_number_integer() || !p[1].is_number_integer() )
            return false;
        vertices.emplace_back( p[0].get<int>(), p[1].get<int>() );
    }
    pcbjam_collab::runOnCoroutine( fr, [fr, item, vertices]() {
        BOARD_COMMIT commit( fr );
        commit.Modify( item );
        static_cast<PCB_SHAPE*>( item )->SetPolyPoints( vertices );
        commit.Push( wxT( "Sync audit polygon edit" ) );
    } );
    return true;
}

bool pcbCollabTestAuditSettings( std::string aJson )
{
    PCB_EDIT_FRAME* fr = pcbFrame();
    json settings = json::parse( aJson, nullptr, false );
    if( !fr || !settings.is_object() )
        return false;
    pcbjam_collab::runOnCoroutine( fr, [fr, settings]() {
        if( settings.contains( "paper" ) )
        {
            PAGE_INFO page = fr->GetPageSettings();
            page.SetType( wxString::FromUTF8( settings["paper"].get<std::string>().c_str() ) );
            fr->SetPageSettings( page );
        }
        TITLE_BLOCK title = fr->GetTitleBlock();
        if( settings.contains( "title" ) )
            title.SetTitle( wxString::FromUTF8( settings["title"].get<std::string>().c_str() ) );
        if( settings.contains( "revision" ) )
            title.SetRevision( wxString::FromUTF8( settings["revision"].get<std::string>().c_str() ) );
        fr->SetTitleBlock( title );
        fr->OnModify();
    } );
    return true;
}

// Proposal 21 WP4 test hook: a Board Setup → Layers edit without driving the dialog.
// { "copper": N } sets the copper layer count (removing items on dropped layers the
// way PANEL_SETUP_LAYERS does); { "rename": [layerName, userName] } renames a layer.
// Ends in OnModify(), the same trigger the real dialog's OK reaches.
bool pcbCollabTestAuditLayers( std::string aJson )
{
    PCB_EDIT_FRAME* fr = pcbFrame();
    json            edit = json::parse( aJson, nullptr, false );

    if( !fr || !edit.is_object() )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr, edit]()
    {
        BOARD* board = fr->GetBoard();

        if( edit.contains( "copper" ) && edit["copper"].is_number_integer() )
        {
            const int  n       = edit["copper"].get<int>();
            const LSET before  = board->GetEnabledLayers();
            const LSET after   = ( before & ~LSET::AllCuMask() ) | LSET::AllCuMask( n );

            for( PCB_LAYER_ID layer : LSET( before & ~after ).Seq() )
                board->RemoveAllItemsOnLayer( layer );

            board->SetEnabledLayers( after );
            board->SetVisibleLayers( board->GetVisibleLayers() | after );
        }

        if( edit.contains( "rename" ) && edit["rename"].is_array() && edit["rename"].size() == 2 )
        {
            PCB_LAYER_ID layer = board->GetLayerID(
                    wxString::FromUTF8( edit["rename"][0].get<std::string>().c_str() ) );

            if( layer != UNDEFINED_LAYER )
                board->SetLayerName( layer, wxString::FromUTF8( edit["rename"][1].get<std::string>().c_str() ) );
        }

        fr->OnModify();
    } );
    return true;
}

// Proposal 21 WP5 test hooks: a Board Setup → Net Classes edit (the default
// netclass clearance, in mm) ending in OnModify like the dialog's OK, and a read
// of the in-memory project file (what a reload must have picked up).
bool pcbCollabTestAuditNetclass( double aClearanceMm )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr, aClearanceMm]()
    {
        fr->GetBoard()->GetDesignSettings().m_NetSettings->GetDefaultNetclass()->SetClearance(
                pcbIUScale.mmToIU( aClearanceMm ) );
        fr->OnModify();
    } );
    return true;
}

std::string pcbCollabTestProjectText()
{
    PCB_EDIT_FRAME* fr = pcbFrame();
    return fr ? projectText( fr ) : std::string();
}

// Proposal 21 S6: re-read the board's custom rules (<board>.kicad_dru) after a
// peer's version was restaged into MEMFS — the same InitEngine call pcbnew makes
// on board load and the Custom Rules panel makes on OK. A malformed rules file
// is tolerated exactly as on load (the engine keeps running without it).
bool pcbReloadDesignRules()
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr || !fr->GetBoard() )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr]()
    {
        wxFileName rules( fr->GetDesignRulesPath() );

        try
        {
            if( DRC_TOOL* drcTool = fr->GetToolManager()->GetTool<DRC_TOOL>() )
                drcTool->GetDRCEngine()->InitEngine( rules );

            if( auto& engine = fr->GetBoard()->GetDesignSettings().m_DRCEngine )
                engine->InitEngine( rules );
        }
        catch( PARSE_ERROR& )
        {
        }

        fr->GetBoard()->InitializeClearanceCache();
    } );
    return true;
}

// Proposal 21 WP5: a peer's .kicad_pro (sidecar room) was restaged into MEMFS —
// re-read it (JSON_SETTINGS reloads the nested design + net settings too) and
// refresh what the frame derives from it, like a project load does.
bool pcbReloadProjectSettings()
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr || fr->Prj().IsNullProject() )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr]()
    {
        PROJECT& prj = fr->Prj();
        prj.GetProjectFile().LoadFromFile( prj.GetProjectPath() );
        fr->GetBoard()->SynchronizeNetsAndNetClasses( true );
        fr->LoadProjectSettings();

        try
        {
            if( DRC_TOOL* drcTool = fr->GetToolManager()->GetTool<DRC_TOOL>() )
                drcTool->GetDRCEngine()->InitEngine( wxFileName( fr->GetDesignRulesPath() ) );
        }
        catch( PARSE_ERROR& )
        {
        }

        fr->GetBoard()->InitializeClearanceCache();
        noteProjectBaseline( fr );
        fr->GetCanvas()->Refresh();
    } );
    return true;
}

// Proposal 21 S8: a peer's .kicad_wks edit (pl_editor room) was restaged into MEMFS —
// re-read the project's drawing sheet the way the frame does on project load.
bool pcbReloadDrawingSheet()
{
    PCB_EDIT_FRAME* fr = pcbFrame();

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
// drives a REAL BOARD_COMMIT on the apply coroutine, so the BOARD_LISTENER →
// flushDiff emit path runs exactly as for a UI edit. Names are tool-unique
// (registered outside the KICAD_MERGED_EMBIND guard — same convention as
// kicadCollabTestSetPadSize), so the merged image needs no dispatcher.

// Commit a freshly-built board item; returns its uuid.
static std::string pcbCollabTestCommitAdd( BOARD_ITEM* aItem, const wxChar* aMsg )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
    {
        delete aItem;
        return "";
    }

    std::string id = toUtf8( aItem->m_Uuid.AsString() );
    wxString    msg( aMsg );

    pcbjam_collab::runOnCoroutine( fr, [fr, aItem, msg]() {
        BOARD_COMMIT commit( fr );
        commit.Add( aItem );
        commit.Push( msg );
    } );

    return id;
}

std::string pcbCollabTestAddTrack( int aX1, int aY1, int aX2, int aY2, int aWidth,
                                   std::string aLayer )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return "";

    BOARD*     board = fr->GetBoard();
    PCB_TRACK* track = new PCB_TRACK( board );
    track->SetStart( VECTOR2I( aX1, aY1 ) );
    track->SetEnd( VECTOR2I( aX2, aY2 ) );
    track->SetWidth( aWidth );
    track->SetLayer( board->GetLayerID( wxString::FromUTF8( aLayer.c_str() ) ) );
    return pcbCollabTestCommitAdd( track, wxT( "Collab test add track" ) );
}

std::string pcbCollabTestAddVia( int aX, int aY, int aSize, int aDrill )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return "";

    PCB_VIA* via = new PCB_VIA( fr->GetBoard() );
    via->SetPosition( VECTOR2I( aX, aY ) );
    via->SetWidth( aSize );
    via->SetDrill( aDrill );
    return pcbCollabTestCommitAdd( via, wxT( "Collab test add via" ) );
}

std::string pcbCollabTestAddBoardText( std::string aText, int aX, int aY, std::string aLayer )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return "";

    BOARD*    board = fr->GetBoard();
    PCB_TEXT* text = new PCB_TEXT( board );
    text->SetText( wxString::FromUTF8( aText.c_str() ) );
    text->SetTextPos( VECTOR2I( aX, aY ) );
    text->SetLayer( board->GetLayerID( wxString::FromUTF8( aLayer.c_str() ) ) );
    return pcbCollabTestCommitAdd( text, wxT( "Collab test add text" ) );
}

// Rectangular unfilled zone outline on one layer.
std::string pcbCollabTestAddZone( int aX1, int aY1, int aX2, int aY2, std::string aLayer )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return "";

    BOARD* board = fr->GetBoard();
    ZONE*  zone = new ZONE( board );
    zone->SetLayer( board->GetLayerID( wxString::FromUTF8( aLayer.c_str() ) ) );
    zone->Outline()->NewOutline();
    zone->Outline()->Append( aX1, aY1 );
    zone->Outline()->Append( aX2, aY1 );
    zone->Outline()->Append( aX2, aY2 );
    zone->Outline()->Append( aX1, aY2 );
    return pcbCollabTestCommitAdd( zone, wxT( "Collab test add zone" ) );
}

bool pcbCollabTestFlipBoardItem( std::string aId )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !testResolve( fr, aId ) )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr, aId]() {   // re-resolve on the coroutine (S4)
        BOARD_ITEM* item = testResolve( fr, aId );

        if( !item )
            return;

        BOARD_COMMIT commit( fr );
        commit.Modify( item );
        item->Flip( item->GetPosition(), FLIP_DIRECTION::LEFT_RIGHT );
        commit.Push( wxT( "Collab test flip" ) );
    } );

    return true;
}

// aField: "Reference" | "Value" (the two mandatory text fields).
bool pcbCollabTestSetFootprintField( std::string aId, std::string aField, std::string aText )
{
    PCB_EDIT_FRAME* fr = pcbFrame();
    BOARD_ITEM*     item = testResolve( fr, aId );

    if( !item || item->Type() != PCB_FOOTPRINT_T )
        return false;

    wxString text = wxString::FromUTF8( aText.c_str() );
    bool     isRef = ( aField == "Reference" );

    if( !isRef && aField != "Value" )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr, aId, text, isRef]() {   // re-resolve on the coroutine (S4)
        BOARD_ITEM* live = testResolve( fr, aId );

        if( !live || live->Type() != PCB_FOOTPRINT_T )
            return;

        FOOTPRINT*   fp = static_cast<FOOTPRINT*>( live );
        BOARD_COMMIT commit( fr );
        commit.Modify( fp );

        if( isRef )
            fp->SetReference( text );
        else
            fp->SetValue( text );

        commit.Push( wxT( "Collab test footprint field" ) );
    } );

    return true;
}

bool pcbCollabTestSetBoardItemLocked( std::string aId, bool aLocked )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !testResolve( fr, aId ) )
        return false;

    pcbjam_collab::runOnCoroutine( fr, [fr, aId, aLocked]() {   // re-resolve on the coroutine (S4)
        BOARD_ITEM* item = testResolve( fr, aId );

        if( !item )
            return;

        BOARD_COMMIT commit( fr );
        commit.Modify( item );
        item->SetLocked( aLocked );
        commit.Push( wxT( "Collab test lock" ) );
    } );

    return true;
}

// By-uuid variant of MoveFirst (same coroutine + BOARD_COMMIT body).
bool pcbCollabTestMoveBoardItem( std::string aId, int aDx, int aDy )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !testResolve( fr, aId ) )
        return false;

    // Re-resolve ON the coroutine: a remote remove can apply between scheduling
    // and running, and doApplyItems FREES removed items — a captured pointer
    // would be dangling and the commit would resurrect a deleted item
    // (drift-trio S4 move-vs-delete). Vanished => the move loses, silently.
    pcbjam_collab::runOnCoroutine( fr, [fr, aId, aDx, aDy]() {
        if( BOARD_ITEM* item = testResolve( fr, aId ) )
            collabTestMove( fr, item, aDx, aDy );
    } );
    return true;
}

// Duplicate (fresh uuids — exercises the FOOTPRINT copy-ctor uuid class).
std::string pcbCollabTestDuplicateBoardItem( std::string aId, int aDx, int aDy )
{
    PCB_EDIT_FRAME* fr = pcbFrame();
    BOARD_ITEM*     item = testResolve( fr, aId );

    if( !item )
        return "";

    if( item->GetParentFootprint() )
        return "";                          // duplicate roots only

    BOARD_ITEM* dup = item->Duplicate( /*addToParentGroup*/ false );
    dup->Move( VECTOR2I( aDx, aDy ) );

    std::string id = toUtf8( dup->m_Uuid.AsString() );

    pcbjam_collab::runOnCoroutine( fr, [fr, dup]() {
        BOARD_COMMIT commit( fr );
        commit.Add( dup );
        commit.Push( wxT( "Collab test duplicate" ) );
    } );

    return id;
}

// Wrapper to return footprints as vector for JS iteration
std::vector<FOOTPRINT*> Board_GetFootprints(BOARD* board) {
    if (!board) return {};
    std::vector<FOOTPRINT*> result;
    for (FOOTPRINT* fp : board->Footprints()) {
        result.push_back(fp);
    }
    return result;
}

// Wrapper to return pads as vector
std::vector<PAD*> Footprint_GetPads(FOOTPRINT* fp) {
    if (!fp) return {};
    std::vector<PAD*> result;
    for (PAD* pad : fp->Pads()) {
        result.push_back(pad);
    }
    return result;
}

// Wrapper for GetFileName since it returns wxString
std::string Board_GetFileName(BOARD* board) {
    if (!board) return "";
    return board->GetFileName().ToStdString();
}

// Wrapper for footprint reference
std::string Footprint_GetReference(FOOTPRINT* fp) {
    if (!fp) return "";
    return fp->GetReference().ToStdString();
}

// Wrapper for footprint value
std::string Footprint_GetValue(FOOTPRINT* fp) {
    if (!fp) return "";
    return fp->GetValue().ToStdString();
}

// Wrapper for pad number
std::string Pad_GetNumber(PAD* pad) {
    if (!pad) return "";
    return pad->GetNumber().ToStdString();
}

// Wrapper for pad pin function
std::string Pad_GetPinFunction(PAD* pad) {
    if (!pad) return "";
    return pad->GetPinFunction().ToStdString();
}

static bool kicadCollabBusyProbe()
{
    return pcbjam_collab::applyBusy() || !pcbjam_collab::applyQueue().empty();
}


// ── libs 0017 §2d/§2c: placed-footprint usage + update-from-library ──────────

// The Footprint Editor frame opened from this board session (nullptr when
// none exists — Player(…, false) never creates one).
static FOOTPRINT_EDIT_FRAME* fpEditorFrame( PCB_EDIT_FRAME* aFrame )
{
    if( !aFrame )
        return nullptr;

    return dynamic_cast<FOOTPRINT_EDIT_FRAME*>(
            aFrame->Kiway().Player( FRAME_FOOTPRINT_EDITOR, false ) );
}

// libs 0019 F1: drop pcbnew's SECOND footprint cache for one library.
// FOOTPRINT_LIBRARY_ADAPTER::PreloadedFootprints is read before the plugin by
// the tree, the preview and LoadFootprint, and its only invalidation is
// timestamp-gated (PCB_IO_PCBJAM_FP pins the timestamp), so a remote edit
// never reached it — the tree/preview/update kept serving the old body.
void pcbLibsInvalidatePreloaded( std::string aLibNickname )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return;

    PROJECT_PCB::FootprintLibAdapter( &fr->Prj() )
            ->InvalidatePreloaded( wxString::FromUTF8( aLibNickname.c_str() ) );
}

// libs 0028 phase 9 golden check: the footprint tree's index items for one library
// against its real footprints (loads that library). JSON { lib, footprints, mismatches[] }.
// Works in any session: the adapter comes from the current project.
std::string pcbjamCompareFootprintIndex( std::string aNickname )
{
    FOOTPRINT_LIBRARY_ADAPTER* adapter =
            PROJECT_PCB::FootprintLibAdapter( &Pgm().GetSettingsManager().Prj() );

    return adapter ? adapter->CompareIndexedTreeItems( wxString::FromUTF8( aNickname ) )
                   : "{\"error\":\"no footprint library adapter\"}";
}

// Test probes (libs 0019 smoke): warm the adapter's preloaded cache the way the
// footprint editor's tree does, and read a footprint's pad sizes through the
// SAME LoadFootprint path the preview / update-from-library use.
int pcbLibsTestPreload( std::string aLibNickname )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return -1;

    FOOTPRINT_LIBRARY_ADAPTER* adapter = PROJECT_PCB::FootprintLibAdapter( &fr->Prj() );
    adapter->AsyncLoad();
    adapter->BlockUntilLoaded();
    return (int) adapter->GetFootprints( wxString::FromUTF8( aLibNickname.c_str() ), true ).size();
}

std::string pcbLibsTestLoadFootprint( std::string aLibNickname, std::string aFootprintName )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return "";

    FOOTPRINT_LIBRARY_ADAPTER* adapter = PROJECT_PCB::FootprintLibAdapter( &fr->Prj() );
    std::unique_ptr<FOOTPRINT> fp;

    try
    {
        fp.reset( adapter->LoadFootprint( wxString::FromUTF8( aLibNickname.c_str() ),
                                          wxString::FromUTF8( aFootprintName.c_str() ), false ) );
    }
    catch( ... )
    {
        return "";
    }

    if( !fp )
        return "";

    std::string out;

    for( PAD* pad : fp->Pads() )
    {
        out += std::string( pad->GetNumber().utf8_str() ) + ":"
               + std::to_string( pad->GetSize( PADSTACK::ALL_LAYERS ).x ) + "x"
               + std::to_string( pad->GetSize( PADSTACK::ALL_LAYERS ).y ) + ";";
    }

    return out;
}

// Smoke plumbing: load a library footprint into the (already open) Footprint
// Editor frame — what a tree double-click does, without tree geometry.
bool pcbLibsTestEditorLoad( std::string aLibNickname, std::string aFootprintName )
{
    FOOTPRINT_EDIT_FRAME* fe = fpEditorFrame( pcbFrame() );

    if( !fe )
        return false;

    const LIB_ID id( wxString::FromUTF8( aLibNickname.c_str() ),
                     wxString::FromUTF8( aFootprintName.c_str() ) );
    pcbjam_collab::runOnCoroutine( fe, [fe, id]() { fe->LoadFootprintFromLibrary( id ); } );
    return true;
}

// Test probe: run a Footprint Editor action by name, as its library tree's
// context menu would, with <lib>:<name> selected in the tree first (empty
// name = the library row). Copy / Paste Footprint act on that selection.
bool pcbLibsTestEditorAction( std::string aAction, std::string aLibNickname,
                              std::string aFootprintName )
{
    FOOTPRINT_EDIT_FRAME* fe = fpEditorFrame( pcbFrame() );

    if( !fe || !fe->GetToolManager() )
        return false;

    const LIB_ID id( wxString::FromUTF8( aLibNickname.c_str() ),
                     wxString::FromUTF8( aFootprintName.c_str() ) );
    pcbjam_collab::runOnCoroutine( fe,
            [fe, id, aAction]()
            {
                if( id.GetLibNickname().size() )
                    fe->FocusOnLibID( id );

                fe->GetToolManager()->RunAction( aAction );
            } );
    return true;
}

// Smoke probe: the Footprint Editor's OPEN copy — "<lib>:<name>|<pads>" or "".
std::string pcbLibsTestEditorFootprint()
{
    FOOTPRINT_EDIT_FRAME* fe = fpEditorFrame( pcbFrame() );

    if( !fe || !fe->GetBoard() )
        return "";

    FOOTPRINT* fp = fe->GetBoard()->GetFirstFootprint();

    if( !fp )
        return "";

    std::string out = std::string( fe->GetLoadedFPID().Format().c_str() ) + "|";

    for( PAD* pad : fp->Pads() )
    {
        out += std::string( pad->GetNumber().utf8_str() ) + ":"
               + std::to_string( pad->GetSize( PADSTACK::ALL_LAYERS ).x ) + "x"
               + std::to_string( pad->GetSize( PADSTACK::ALL_LAYERS ).y ) + ";";
    }

    return out;
}

// Placed-instance count for a library footprint (mirror of schLibsSymbolUsage):
// drives the "a footprint you placed was updated" notice after a remote lib
// edit. Counts the board's placements PLUS the copy open in the Footprint
// Editor (libs 0019 F3 — an open-but-unplaced footprint is "used" too).
// 0 without a board frame.
int pcbLibsFootprintUsage( std::string aLibNickname, std::string aFootprintName )
{
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr || !fr->GetBoard() )
        return 0;

    const LIB_ID target( wxString::FromUTF8( aLibNickname.c_str() ),
                         wxString::FromUTF8( aFootprintName.c_str() ) );
    int count = 0;

    for( FOOTPRINT* fp : fr->GetBoard()->Footprints() )
    {
        if( fp->GetFPID() == target )
            count++;
    }

    if( FOOTPRINT_EDIT_FRAME* fe = fpEditorFrame( fr ) )
    {
        if( fe->GetLoadedFPID() == target )
            count++;
    }

    return count;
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

// Re-read the named library footprints into every placed instance — the
// headless core of Tools ▸ Update Footprints from Library… (DIALOG_EXCHANGE_
// FOOTPRINTS::processFootprint with the dialog's defaults), scoped to
// `aNamesJson` (a JSON array of footprint names) of `aLibNickname`. Runs as a
// normal BOARD_COMMIT on the frame's coroutine so peers receive it as an
// ordinary edit. Returns {ok, updated, missing[]}.
std::string pcbUpdateFromLibrary( std::string aLibNickname, std::string aNamesJson )
{
    nlohmann::json out;
    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr || !fr->GetBoard() )
    {
        out["ok"] = false;
        out["error"] = "no board frame";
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

    const wxString lib = wxString::FromUTF8( aLibNickname.c_str() );
    pcbjam_collab::runOnCoroutine( fr, [fr, lib, names]()
    {
        int                      updated = 0;
        std::vector<std::string> missing;
        BOARD_COMMIT             commit( fr );
        // Reverse: ExchangeFootprint appends the replacement at the end of the list.
        std::vector<FOOTPRINT*> targets;

        for( FOOTPRINT* fp : fr->GetBoard()->Footprints() )
        {
            const LIB_ID& id = fp->GetFPID();

            if( wxString( id.GetLibNickname() ) == lib && names.count( wxString( id.GetLibItemName() ) ) )
                targets.push_back( fp );
        }

        for( auto it = targets.rbegin(); it != targets.rend(); ++it )
        {
            FOOTPRINT* fp = *it;
            FOOTPRINT* fresh = fr->LoadFootprint( fp->GetFPID() );

            if( !fresh )
            {
                missing.push_back( std::string( fp->GetFPID().Format().c_str() ) );
                continue;
            }

            bool changed = fp->FootprintNeedsUpdate( fresh );
            fr->ExchangeFootprint( fp, fresh, commit, /*deleteExtraTexts*/ true,
                                   /*resetTextLayers*/ true, /*resetTextEffects*/ true,
                                   /*resetTextPositions*/ true, /*resetTextContent*/ true,
                                   /*resetFabricationAttrs*/ true,
                                   /*resetClearanceOverrides*/ true, /*reset3DModels*/ true,
                                   &changed );
            updated++;
        }

        commit.Push( wxT( "Update footprints from library" ) );
        fr->GetCanvas()->Refresh();

        // The Footprint Editor's own copy (libs 0019 F3): re-open it from the
        // (fresh) library when it is one of the named items and has no local
        // edits; with edits pending it is left alone and reported, never
        // clobbered.
        if( FOOTPRINT_EDIT_FRAME* fe = fpEditorFrame( fr ) )
        {
            const LIB_ID loaded = fe->GetLoadedFPID();

            if( wxString( loaded.GetLibNickname() ) == lib
                && names.count( wxString( loaded.GetLibItemName() ) ) )
            {
                if( fe->IsContentModified() )
                    missing.push_back( std::string( loaded.Format().c_str() )
                                       + " (open in the Footprint Editor with unsaved edits — save or revert it first)" );
                else
                    fe->LoadFootprintFromLibrary( loaded );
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

// Standalone-pcbnew shape of kicadUpdateFromLibrary(kind, lib, namesJson).
static std::string pcbUpdateFromLibraryShim( std::string aKind, std::string aLib, std::string aNames )
{
    if( aKind != "footprint" )
        return "{\"ok\":false,\"error\":\"kind not handled by this editor\"}";

    return pcbUpdateFromLibrary( aLib, aNames );
}

// ── Interactive placement of an imported footprint (Import-from-file panel) ─
// `aSexpr` is the bare `(footprint …)` blob the panel builds for
// kicadCollabApplyItems. Instead of committing it at a JS-computed point with
// SKIP_UNDO (invisible to peers, not undoable), mirror the paste path
// (PCB_CONTROL::placeBoardItems with aIsNew): stage the footprint in a
// BOARD_COMMIT, select it, and drive the stock move tool synchronously — it
// hangs off the pointer, R rotates it, Esc cancels (the commit reverts, the
// footprint is gone) and the click pushes "Place Footprint" — on the undo
// stack, and broadcast by the collab bridge like any local placement.
// PCB_ACTIONS::placeFootprint is NOT used for a pre-built footprint: it
// expects the caller to have already committed the footprint at the origin,
// which would broadcast that origin position to peers.
std::string pcbPlaceImportedItem( std::string aSexpr )
{
    json out;

    if( PCBJAM_READ_ONLY::IsReadOnly() || aSexpr.empty() || aSexpr.size() > 512 * 1024
        || aSexpr.find( '\0' ) != std::string::npos )
        return json{ { "ok", false }, { "error", "invalid or read-only import" } }.dump();

    if( pcbjam_open::busy() ) // open in flight (open_gate.h) — see pcbCollabApply
    {
        out["ok"] = false;
        out["error"] = "open in flight";
        return out.dump();
    }

    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
    {
        out["ok"] = false;
        out["error"] = "no board frame";
        return out.dump();
    }

    // A receipt the host polls (kicadImportedItemStatus), as schPlaceImportedItem: "placed"
    // only after the commit, "cancelled" on Esc, a cancel, or a board that changed under it.
    const int operation = pcbjam_plugin_placement::begin();

    if( !operation )
        return json{ { "ok", false }, { "error", "another import is active" } }.dump();

    const auto generation = pcbjam_open::generation();

    // Same CallAfter + COROUTINE context as kicadCollabApplyItems. The body
    // stays on the apply slot for the whole placement (RunSynchronousAction
    // suspends inside its wxMilliSleep); remote applies queue behind it.
    pcbjam_collab::runOnCoroutine( fr, [fr, aSexpr, operation, generation]()
    {
        const auto permitted = [fr, operation, generation]()
        {
            return pcbjam_plugin_placement::allowed( operation ) && !pcbjam_open::busy()
                   && pcbjam_open::generation() == generation && pcbFrame() == fr
                   && !PCBJAM_READ_ONLY::IsReadOnly();
        };

        if( !permitted() )
        {
            pcbjam_plugin_placement::finish( operation, "cancelled" );
            return;
        }

        BOARD*      board = fr->GetBoard();
        BOARD_ITEM* item = makeFromBlob( *board, aSexpr );

        if( !item )
        {
            EM_ASM( { console.log( "[import-item] pcbnew: blob parse failed" ); } );
            pcbjam_plugin_placement::finish( operation, "error", "native footprint parse failed" );
            return;
        }

        if( item->Type() != PCB_FOOTPRINT_T )
        {
            EM_ASM( { console.log( "[import-item] pcbnew: blob is not a footprint" ); } );
            delete item;
            pcbjam_plugin_placement::finish( operation, "error", "no footprint in import" );
            return;
        }

        FOOTPRINT*            fp = static_cast<FOOTPRINT*>( item );
        TOOL_MANAGER*         tm = fr->GetToolManager();
        KIGFX::VIEW_CONTROLS* vc = fr->GetCanvas()->GetViewControls();

        tm->RunAction( ACTIONS::selectionClear );

        // New-item preparation, as placeBoardItems( aIsNew ) and the footprint
        // viewer's "add to board" do.
        const_cast<KIID&>( fp->m_Uuid ) = KIID();
        fp->RunOnChildren( []( BOARD_ITEM* aChild ) { const_cast<KIID&>( aChild->m_Uuid ) = KIID(); },
                           RECURSE_MODE::RECURSE );
        fp->SetParent( board );
        fp->SetPath( KIID_PATH() );

        for( PAD* pad : fp->Pads() )
            pad->SetNetCode( 0 ); // library pads carry orphaned nets

        if( fp->IsFlipped() )
            fp->Flip( fp->GetPosition(), fr->GetPcbNewSettings()->m_FlipDirection );

        // Start under the pointer; the move tool anchors the selection there.
        fp->SetPosition( vc->GetCursorPosition() );

        BOARD_COMMIT commit( fr );
        EDA_ITEMS    toSel{ fp };
        tm->RunAction<EDA_ITEMS*>( ACTIONS::selectItems, &toSel );
        commit.Add( fp );

        PCB_SELECTION& selection = tm->GetTool<PCB_SELECTION_TOOL>()->GetSelection();
        selection.SetReferencePoint( fp->GetPosition() );
        vc->SetCursorPosition( vc->GetMousePosition(), false );
        tm->ProcessEvent( EVENTS::SelectedEvent );

        pcbjam_plugin_placement::current().status = "placing";
        pcbjam_plugin_placement::current().cancelNative = [fr, generation, operation]()
        {
            if( pcbFrame() != fr || pcbjam_open::busy() || pcbjam_open::generation() != generation )
            {
                pcbjam_plugin_placement::finish( operation, "cancelled" );
                return;
            }

            fr->CallAfter( [fr, generation, operation]()
            {
                if( pcbjam_plugin_placement::current().id == operation
                    && pcbjam_plugin_placement::current().status == "placing"
                    && pcbjam_plugin_placement::current().cancelled && pcbFrame() == fr
                    && !pcbjam_open::busy() && pcbjam_open::generation() == generation )
                    fr->GetToolManager()->CancelTool();
            } );
        };

        // The guard again at the commit: a cancel or a reload during the move reverts it.
        if( tm->RunSynchronousAction( PCB_ACTIONS::move, &commit ) && permitted() )
        {
            commit.Push( wxT( "Place Footprint" ) );
            pcbjam_plugin_placement::finish( operation, "placed" );
        }
        else
        {
            commit.Revert();
            pcbjam_plugin_placement::finish( operation, "cancelled" );
        }
    } );

    out["ok"] = true;
    out["operation"] = operation;
    return out.dump();
}

// ── Plugin edits (plugins 0023) ─────────────────────────────────────────────
// `aJson` is {label, upsert:[{sexpr}], remove:[uuid]}. Queues ONE local commit on the apply
// coroutine (doPluginEdit) and returns a receipt; JS polls kicadPluginEditStatus.
std::string pcbPluginEditItems( std::string aJson )
{
    auto refuse = []( const char* aCode ) { return json{ { "ok", false }, { "code", aCode } }.dump(); };
    const json req = json::parse( aJson, nullptr, /*allow_exceptions*/ false );

    if( req.is_discarded() || !pcbjam_plugin_edit::wellFormed( req ) || req.contains( "libSymbols" ) )
        return refuse( "INVALID" );

    if( pcbjam_open::busy() )
        return refuse( "BUSY" );

    PCB_EDIT_FRAME* fr = pcbFrame();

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

// ── Update PCB from Schematic, asked from JS ─────────────────────────────────
// KiCad's own update (DIALOG_UPDATE_PCB::PerformUpdate) without its dialog: the netlist from
// the in-process schematic player (as FetchNetlistFromSchematic, minus its message boxes),
// BOARD_NETLIST_UPDATER with the dialog's default options, and its report as JSON. A dry run
// changes nothing; a real run is one undo step, broadcast like any local commit. New
// footprints are spread beside the board as KiCad does, but not picked up for a drag.
namespace
{
// The updater's report, line by line, with KiCad's severity.
class JSON_REPORTER : public REPORTER
{
public:
    using REPORTER::Report;

    REPORTER& Report( const wxString& aText, SEVERITY aSeverity = RPT_SEVERITY_UNDEFINED ) override
    {
        REPORTER::Report( aText, aSeverity );

        if( aText.IsEmpty() ) // the updater's spacers between sections
            return *this;

        const char* severity = aSeverity == RPT_SEVERITY_ERROR     ? "error"
                               : aSeverity == RPT_SEVERITY_WARNING ? "warning"
                               : aSeverity == RPT_SEVERITY_ACTION  ? "action"
                                                                   : "info";
        m_lines.push_back( json{ { "severity", severity }, { "text", toUtf8( aText ) } } );
        return *this;
    }

    json m_lines = json::array();
};
} // namespace

static json updateFailure( const char* aCode, const std::string& aMessage )
{
    return json{ { "status", "error" }, { "code", aCode }, { "error", aMessage } };
}

// The netlist as FetchNetlistFromSchematic gets it from the schematic player (which stays
// hidden), minus its message boxes: an empty payload skips eeschema's annotation prompt, so
// unannotated symbols are refused here instead. Null on success, else the failure.
static json fetchNetlist( PCB_EDIT_FRAME* fr, NETLIST& aNetlist )
{
    if( fr->TestStandalone() <= 0 )
        return updateFailure( "NO_SCHEMATIC", "The project's schematic could not be loaded" );

    std::string payload;
    fr->Kiway().ExpressMail( FRAME_SCH, MAIL_SCH_GET_NETLIST, payload, fr );

    if( payload.empty() )
        return updateFailure( "NO_SCHEMATIC", "The schematic editor returned no netlist" );

    try
    {
        KICAD_NETLIST_READER reader( new STRING_LINE_READER( payload, wxS( "Eeschema netlist" ) ), &aNetlist );
        reader.LoadNetlist();
    }
    catch( const IO_ERROR& e )
    {
        return updateFailure( "NETLIST", toUtf8( e.What() ) );
    }

    json unannotated = json::array();

    for( unsigned i = 0; i < aNetlist.GetCount(); i++ )
    {
        if( aNetlist.GetComponent( i )->GetReference().EndsWith( wxS( "?" ) ) )
            unannotated.push_back( toUtf8( aNetlist.GetComponent( i )->GetReference() ) );
    }

    if( !unannotated.empty() )
    {
        json out = updateFailure( "NOT_ANNOTATED", "Some symbols have no reference number yet: annotate the schematic first" );
        out["refs"] = unannotated;
        return out;
    }

    return nullptr;
}

// One BOARD_NETLIST_UPDATER pass with the dialog's defaults; its report as JSON lines.
static json runUpdater( PCB_EDIT_FRAME* fr, NETLIST& aNetlist, const json& aReq, bool aDryRun, BOARD_NETLIST_UPDATER*& aUpdater )
{
    const bool relink = aReq.value( "relinkByReference", false );
    const bool replace = aReq.value( "replaceFootprints", true );
    aNetlist.SortByReference();
    aNetlist.SetFindByTimeStamp( !relink );
    aNetlist.SetReplaceFootprints( replace );

    JSON_REPORTER reporter;
    aUpdater = new BOARD_NETLIST_UPDATER( fr, fr->GetBoard() );
    aUpdater->SetReporter( &reporter );
    aUpdater->SetIsDryRun( aDryRun );
    aUpdater->SetLookupByTimestamp( !relink );
    aUpdater->SetDeleteUnusedFootprints( aReq.value( "deleteUnused", false ) );
    aUpdater->SetReplaceFootprints( replace );
    aUpdater->SetTransferGroups( false );
    aUpdater->SetApplyDesignBlockLayouts( false );
    aUpdater->SetOverrideLocks( false );
    aUpdater->SetUpdateFields( true );
    aUpdater->SetRemoveExtraFields( false );
    aUpdater->UpdateNetlist( aNetlist );
    aUpdater->SetReporter( nullptr );
    return reporter.m_lines;
}

static json actionLines( const json& aReport )
{
    json out = json::array();

    for( const json& line : aReport )
    {
        if( line["severity"] == "action" )
            out.push_back( line["text"] );
    }

    return out;
}

// References a report line cannot bound: anything but ASCII letters, digits and _#+-.?*~/.
// The JS approval check reads KiCad's English lines, where a reference like "R1 value from x"
// would make a footprint swap read as a value change; with such a name, every change is asked.
static json oddReferences( PCB_EDIT_FRAME* fr, NETLIST& aNetlist )
{
    std::set<wxString> refs;

    for( unsigned i = 0; i < aNetlist.GetCount(); i++ )
        refs.insert( aNetlist.GetComponent( i )->GetReference() );

    for( FOOTPRINT* fp : fr->GetBoard()->Footprints() )
        refs.insert( fp->GetReference() );

    json odd = json::array();

    for( const wxString& ref : refs )
    {
        bool plain = !ref.IsEmpty();

        for( wxUniChar c : ref )
            plain = plain && c.IsAscii() && ( wxIsalnum( c ) || wxString( wxS( "_#+-.?*~/" ) ).Find( c ) != wxNOT_FOUND );

        if( !plain )
            odd.push_back( toUtf8( ref ) );
    }

    return odd;
}

// A real run carries `expect`: the change lines of the dry run the person saw (and approved
// where needed). It previews again first, in this same event-loop turn, and applies only when
// the changes are exactly those: nothing can slip in between the approval and the update.
static json doUpdatePcb( PCB_EDIT_FRAME* fr, const json& aReq )
{
    const bool dryRun = aReq.value( "dryRun", true );
    NETLIST    netlist;

    if( json failure = fetchNetlist( fr, netlist ); !failure.is_null() )
        return failure;

    const json             oddNames = oddReferences( fr, netlist );
    BOARD_NETLIST_UPDATER* updater = nullptr;

    if( dryRun )
    {
        const json report = runUpdater( fr, netlist, aReq, true, updater );
        delete updater;
        return json{ { "status", "done" }, { "dryRun", true }, { "added", json::array() },
                     { "report", report }, { "oddNames", oddNames } };
    }

    {
        NETLIST check;

        if( json failure = fetchNetlist( fr, check ); !failure.is_null() )
            return failure;

        const json preview = runUpdater( fr, check, aReq, true, updater );
        delete updater;
        updater = nullptr;

        if( actionLines( preview ) != aReq["expect"] )
            return updateFailure( "CHANGED", "The update changed since it was previewed: preview it again" );
    }

    TOOL_MANAGER* tm = fr->GetToolManager();
    tm->DeactivateTool();
    tm->RunAction( ACTIONS::selectionClear );

    const json              report = runUpdater( fr, netlist, aReq, false, updater );
    std::unique_ptr<BOARD_NETLIST_UPDATER> owned( updater );
    std::vector<FOOTPRINT*> newFootprints = updater->GetAddedFootprints();
    json                    added = json::array();

    for( FOOTPRINT* fp : newFootprints )
        added.push_back( toUtf8( fp->GetReference() ) );

    // Spreads the new footprints at the page corner and selects them for KiCad's drag;
    // a run asked from JS never drags.
    bool runDragCommand = false;
    fr->OnNetlistChanged( *updater, &runDragCommand );
    tm->RunAction( ACTIONS::selectionClear );

    // Where the person sees them instead: under the board outline (its right side is where
    // a side panel covers the view), or mid-page on a board without one. Moved as
    // OnNetlistChanged spreads them (outside the commit); the collab differ carries the
    // positions to the room.
    if( !newFootprints.empty() )
    {
        const BOX2I    edges = fr->GetBoard()->GetBoardEdgesBoundingBox();
        const VECTOR2I page = fr->GetPageSizeIU();
        const VECTOR2I target = edges.GetWidth() > 0
                                        ? VECTOR2I( edges.GetLeft(), edges.GetBottom() + pcbIUScale.mmToIU( 5 ) )
                                        : VECTOR2I( page.x / 2, page.y / 2 );
        SpreadFootprints( &newFootprints, target, true );
        fr->GetCanvas()->Refresh();
    }

    return json{ { "status", "done" }, { "dryRun", false }, { "added", added },
                 { "report", report }, { "oddNames", oddNames } };
}

// Runs on the event loop's main stack, as the person's Update PCB does (a coroutine's stack is
// too small for loading the sheets), and never in the middle of a collab apply or a file open:
// it waits for them, up to 30 s (a wedged apply would otherwise keep it waiting forever).
static void runUpdatePcb( PCB_EDIT_FRAME* fr, json aReq, int aOperation, std::chrono::steady_clock::time_point aSince )
{
    fr->CallAfter( [fr, aReq, aOperation, aSince]()
    {
        if( pcbjam_collab::applyBusy() || pcbjam_open::busy() )
        {
            if( std::chrono::steady_clock::now() - aSince > std::chrono::seconds( 30 ) )
                pcbjam_update_pcb::finish( aOperation, json{ { "status", "error" }, { "code", "BUSY" },
                                                              { "error", "The board editor stayed busy: try again in a moment" } } );
            else
                runUpdatePcb( fr, aReq, aOperation, aSince );

            return;
        }

        try
        {
            pcbjam_update_pcb::finish( aOperation, doUpdatePcb( fr, aReq ) );
        }
        catch( const std::exception& e )
        {
            pcbjam_update_pcb::finish( aOperation, json{ { "status", "error" }, { "code", "FAILED" }, { "error", e.what() } } );
        }
    } );
}

// `aJson` = {dryRun?: true, deleteUnused?: false, replaceFootprints?: true, relinkByReference?: false,
// expect: [the dry run's change lines], required for a real run}.
// Returns a receipt; JS polls kicadUpdatePcbStatus.
std::string pcbUpdatePcbFromSchematic( std::string aJson )
{
    auto refuse = []( const char* aCode ) { return json{ { "ok", false }, { "code", aCode } }.dump(); };
    const json req = json::parse( aJson, nullptr, /*allow_exceptions*/ false );

    if( req.is_discarded() || !req.is_object() )
        return refuse( "INVALID" );

    for( const char* flag : { "dryRun", "deleteUnused", "replaceFootprints", "relinkByReference" } )
    {
        if( req.contains( flag ) && !req[flag].is_boolean() )
            return refuse( "INVALID" );
    }

    // A real run must name the changes it was approved for (doUpdatePcb).
    if( !req.value( "dryRun", true ) )
    {
        const json expect = req.value( "expect", json() );

        if( !expect.is_array() || expect.size() > 10000 )
            return refuse( "INVALID" );

        for( const json& line : expect )
        {
            if( !line.is_string() || line.get_ref<const std::string&>().size() > 4096 )
                return refuse( "INVALID" );
        }
    }

    PCB_EDIT_FRAME* fr = pcbFrame();

    if( !fr )
        return refuse( "NO_EDITOR" );

    const int operation = pcbjam_update_pcb::begin();

    if( !operation )
        return refuse( "BUSY" );

    runUpdatePcb( fr, req, operation, std::chrono::steady_clock::now() );
    return json{ { "ok", true }, { "operation", operation } }.dump();
}

EMSCRIPTEN_BINDINGS(pcbnew) {
    function("pcbjamCompareFootprintIndex", &pcbjamCompareFootprintIndex PCBJAM_PARKER_POLICY);
    // Register vector types for iteration
    register_vector<FOOTPRINT*>("FootprintVector");
    register_vector<PAD*>("PadVector");

    // Helper functions that operate on pointers
    // Note: GetBoard() not available - will be added when Pyodide integration is done
    function("Board_GetFootprints", &Board_GetFootprints, allow_raw_pointers());
    function("Board_GetFileName", &Board_GetFileName, allow_raw_pointers());
    function("Footprint_GetPads", &Footprint_GetPads, allow_raw_pointers());
    function("Footprint_GetReference", &Footprint_GetReference, allow_raw_pointers());
    function("Footprint_GetValue", &Footprint_GetValue, allow_raw_pointers());
    function("Pad_GetNumber", &Pad_GetNumber, allow_raw_pointers());
    function("Pad_GetPinFunction", &Pad_GetPinFunction, allow_raw_pointers());

    // Programmatic save of the in-memory board (round-trip tests, README §A).
    function("kicadSaveBoard", &kicadSaveBoard);
    // Fabrication exports on the open board (plugins 0029; tool-unique name, merged-image safe).
    function("kicadFabExport", &pcbFabExport);
    // libs 0031: open a part's team-library copy (tool-unique name, merged-image safe).
    function("kicadFootprintEditorOpenCopy", &footprintEditorOpenCopy);
    // ai-chat 0034: an assistant reads the footprint editor's footprint (with the selection) and
    // applies a changed one as one commit of only what changed (tool-unique names, merged-image
    // safe). The apply's result is polled with kicadPluginEditStatus.
    function("kicadFootprintPartRead", &pcbjam_part_agent_fp::footprintRead);
    function("kicadFootprintPartApply", &pcbjam_part_agent_fp::footprintApply);
    function("kicadFootprintPartOpen", &pcbjam_part_agent_fp::footprintOpen);
    function("kicadFootprintPartCheck", &pcbjam_part_agent_fp::footprintCheck);
    function("kicadFootprintPartShow", &pcbjam_part_agent_fp::footprintShow);
    function("kicadFootprintPartSave", &pcbjam_part_agent_fp::footprintSave);
#ifndef KICAD_MERGED_EMBIND
    // Placed-footprint usage + update-from-library (libs 0017 §2c/2d).
    function("kicadLibsFootprintUsage", &pcbLibsFootprintUsage);
    function("kicadUpdateFromLibrary", &pcbUpdateFromLibraryShim);
    function("kicadLibsTestPreload", &pcbLibsTestPreload);
    function("kicadLibsTestLoadFootprint", &pcbLibsTestLoadFootprint);
    function("kicadLibsTestEditorFootprint", &pcbLibsTestEditorFootprint);
    function("kicadLibsTestEditorLoad", &pcbLibsTestEditorLoad);
    function("kicadLibsTestEditorAction", &pcbLibsTestEditorAction);
#endif
    // Layer bridge (viewer-panels) — pcbnew-only names, merged-image safe
    // (null-frame no-op when eeschema is the live frame).
    function("kicadLayersGetState", &pcbLayersGetState);
    // Guide overlay (overlay-system 0004): the board as a tour reads it — pcbnew-only name,
    // merged-image safe ("{}" while the schematic frame is live).
    function("kicadBoardStatus", &pcbBoardStatus);
    // KiCad's Update PCB from Schematic without its dialog, asked from JS.
    // pcbnew-only names, merged-image safe (NO_EDITOR while the schematic frame is live).
    function("kicadUpdatePcbFromSchematic", &pcbUpdatePcbFromSchematic);
    function("kicadUpdatePcbStatus", &pcbjam_update_pcb::status);
    function("kicadUpdatePcbVersion", &pcbjam_update_pcb::version);
    function("kicadLayersSetVisible", &pcbLayersSetVisible);
    function("kicadLayersSetActive", &pcbLayersSetActive);
    // Session-menu 3D entry (read-only-viewer 0003) — pcbnew-only name,
    // merged-image safe (false when no board frame is up).
    function("kicadShow3DViewer", &pcbShow3DViewer);
    // pcbnew-only test helper (no eeschema counterpart — name is not shared).
    function("kicadCollabTestItemBlob", &kicadCollabTestItemBlob);
    // pcbnew-only ysync-review repro hooks (names not shared with eeschema).
    function("kicadCollabTestSetPadSize", &pcbCollabTestSetPadSize);
    function("kicadCollabTestMoveEndpoint", &pcbCollabTestMoveEndpoint);
    // Sync audit 2026-09-29 hooks (proposal 21; tool-unique names).
    function("kicadCollabTestAuditPolygon", &pcbCollabTestAuditPolygon);
    function("kicadCollabTestAuditSettings", &pcbCollabTestAuditSettings);
    function("kicadCollabTestAuditLayers", &pcbCollabTestAuditLayers);
    function("kicadCollabTestAuditNetclass", &pcbCollabTestAuditNetclass);
    function("kicadCollabTestProjectText", &pcbCollabTestProjectText);
    // Proposal 21 S6: peer-restaged custom rules → native DRC engine.
    function("kicadReloadDesignRules", &pcbReloadDesignRules);
    // Proposal 21 WP4: live board-header sync (pcbnew-only names, merged-image safe).
    function("kicadCollabHeaderText", &pcbCollabHeaderText);
    function("kicadCollabApplyHeader", &pcbCollabApplyHeader);
    function("kicadCollabHeaderBlocked", &pcbCollabHeaderBlocked);
    // Proposal 21 S8: peer-edited drawing sheet → reload.
    function("kicadPcbReloadDrawingSheet", &pcbReloadDrawingSheet);
    // Proposal 21 WP5: peer-edited project settings → reload.
    function("kicadPcbReloadProjectSettings", &pcbReloadProjectSettings);
    // drift-trio phase B action hooks (tool-unique names, merged-image safe).
    function("kicadCollabTestAddTrack", &pcbCollabTestAddTrack);
    function("kicadCollabTestAddVia", &pcbCollabTestAddVia);
    function("kicadCollabTestAddBoardText", &pcbCollabTestAddBoardText);
    function("kicadCollabTestAddZone", &pcbCollabTestAddZone);
    function("kicadCollabTestFlipBoardItem", &pcbCollabTestFlipBoardItem);
    function("kicadCollabTestSetFootprintField", &pcbCollabTestSetFootprintField);
    function("kicadCollabTestSetBoardItemLocked", &pcbCollabTestSetBoardItemLocked);
    function("kicadCollabTestMoveBoardItem", &pcbCollabTestMoveBoardItem);
    function("kicadCollabTestDuplicateBoardItem", &pcbCollabTestDuplicateBoardItem);

#ifndef KICAD_MERGED_EMBIND
    // JS names ALSO registered by eeschema_embind.cpp — in the merged image these are
    // registered once by kicad_editor_embind.cpp, dispatching on the active frame.
    // Programmatic file open (preferred over UI automation from the web app).
    function("kicadOpenFile", &kicadOpenFile PCBJAM_PARKER_POLICY);
    function("kicadOpenFileBusy", &kicadOpenFileBusy);
    function("kicadTestSetOpenPark", &kicadTestSetOpenPark);
    function("kicadTestArmTimerPark", &kicadTestArmTimerPark);
    function("kicadTestTimerParkState", &kicadTestTimerParkState);
    function("kicadCollabBusy", &kicadCollabBusyProbe);
    // Read-only viewer lock (read-only-viewer).
    function("kicadSetReadOnly", &kicadSetReadOnly);
    // Yjs collaborative bridge entry points (same contract as pl_editor / eeschema).
    function("kicadCollabApply", &pcbCollabApply);
    function("kicadCollabSnapshot", &pcbCollabSnapshot);
    // v2 items bridge: per-item s-expr payloads (ysync 0008).
    function("kicadCollabApplyItems", &pcbCollabApplyItems);
    function("kicadPlaceImportedItem", &pcbPlaceImportedItem);
    function("kicadPluginPlacementVersion", &pcbjam_plugin_placement::version);
    function("kicadImportedItemStatus", &pcbjam_plugin_placement::status);
    function("kicadCancelImportedItem", &pcbjam_plugin_placement::cancel);
    // Plugin edits (plugins 0023): one local, undoable commit; receipts as for placement.
    function("kicadPluginEditItems", &pcbPluginEditItems);
    function("kicadPluginEditStatus", &pcbjam_plugin_edit::status);
    function("kicadCancelPluginEdit", &pcbjam_plugin_edit::cancel);
    function("kicadPluginEditVersion", &pcbjam_plugin_edit::version);
    function("kicadCollabSnapshotItems", &pcbCollabSnapshotItems);
    function("kicadCollabTestMoveFirst", &pcbCollabTestMoveFirst);
    function("kicadCollabGetPos", &pcbCollabGetPos);
    function("kicadItemBBox", &pcbItemBBox);
    // ysync-review repro hooks shared with eeschema (dispatched when merged).
    function("kicadCollabTestRemoveItem", &pcbCollabTestRemoveItem);
    function("kicadCollabTestUndo", &pcbCollabTestUndo);
    function("kicadCollabTestUndoDepth", &pcbCollabTestUndoDepth);
    function("kicadCollabTestRotateItem", &pcbCollabTestRotateItem);
    // Presence (collab-presence 0002) — shared names; eeschema's counterparts land
    // with 0003 (the merged image dispatches pcb-only until then).
    function("kicadCollabPresenceStart", &pcbCollabPresenceStart);
    function("kicadCollabSetRemote", &pcbCollabSetRemote);
    function("kicadCollabSetRemoteCursors", &pcbCollabSetRemoteCursors);
    function("kicadCollabSetPins", &pcbCollabSetPins);
    function("kicadCollabSetViewport", &pcbCollabSetViewport);
    // Follow-user (collab-presence 0008).
    function("kicadCollabFitViewport", &pcbCollabFitViewport);
    function("kicadCollabSetStyle", &pcbCollabSetStyle);
    // Live color-theme switch (comments-ux 0002 F4).
    function("kicadSetColorTheme", &pcbSetColorTheme);
    function("kicadSetDarkChrome", &pcbSetDarkChrome);
    function("kicadCollabTestListItems", &pcbCollabTestListItems);
    function("kicadCollabTestDemoSet", &pcbCollabTestDemoSet);
    function("kicadCollabGetViewport", &pcbCollabGetViewport);
    function("kicadCollabGetSelection", &pcbCollabGetSelection);
    // Cross-app selection (0006).
    function("kicadCollabGetSelectionFull", &pcbCollabGetSelectionFull);
    function("kicadCollabTestGetCrossMapped", &pcbCollabTestGetCrossMapped);
    // Selection soft-locks (0007).
    function("kicadCollabReleaseSelection", &pcbCollabReleaseSelection);
    function("kicadPluginSelectItems", &pcbPluginSelectItems);
    function("kicadPluginHighlight", &pcbPluginHighlight);
    function("kicadPluginSelectVersion", &pluginSelectVersion);
    function("kicadPluginBoardGeometry", &pcbPluginBoardGeometry);
    function("kicadPluginBoardGeometryVersion", &pcbjam_plugin_geometry::version);
    function("kicadCollabTestGetLocked", &pcbCollabTestGetLocked);
    function("kicadCollabTestSelectFirst", &pcbCollabTestSelectFirst);
    function("kicadCollabTestSelectComponent", &pcbCollabTestSelectComponent);
    function("kicadCollabTestSelectByUuid", &pcbCollabTestSelectByUuid);
    function("kicadCollabTestClearSelection", &pcbCollabTestClearSelection);
    // Library reload after a remote (synced) lib edit — r2-idb-sync realtime.
    function("kicadLibsReload", &pcbjam_libs::reloadLibrary PCBJAM_PARKER_POLICY);
    // Runtime lib-table row insert + load (a new team library appeared
    // mid-session; the lib set is otherwise frozen at boot).
    function("kicadLibsAddEntry", &pcbjam_libs::addLibraryEntry PCBJAM_PARKER_POLICY);
#endif // !KICAD_MERGED_EMBIND
}
#endif
