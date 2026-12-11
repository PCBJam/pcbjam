/*
 * The page's bridge into the footprint editor (ai-chat 0034 G3, footprint side): an
 * assistant reads the footprint on screen and applies a changed one as a single undo
 * step. Nothing is saved; Save stays the person's.
 *
 *  - kicadFootprintPartRead():  the footprint in the editor as .kicad_mod text, its
 *    library and name, whether it has unsaved changes, whether its library can be
 *    written, the uuids of the selected items, and `rev`, a hash of the text.
 *  - kicadFootprintPartApply( json ): {body, label, rev}. Brings the footprint on screen
 *    to `body` (same name) when the editor still shows what `rev` was read from, as ONE
 *    board commit that holds only what changed: an item of `body` whose uuid is on screen
 *    is changed in place when its text differs and left alone when it does not; an item
 *    with no such uuid is added; an item on screen that `body` lacks is removed. So the
 *    selection and the view of untouched items stay. Pads, graphics, texts and fields are
 *    handled; zones and groups are left as they are. Runs on the apply queue; the result
 *    is polled with kicadPluginEditStatus (plugin_edits.h).
 *
 * The frame is found through the Kiway (pcbjam_part_copy::footprintEditor), so this works
 * for the standalone footprint editor and for one opened from the board editor.
 *
 * Included by pcbnew_embind.cpp only (see part_agent_symbol.h for the symbol side). No
 * KiCad file is touched.
 */

#pragma once

#ifdef __EMSCRIPTEN__

#include <cstdint>
#include <map>
#include <memory>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include <algorithm>
#include <board.h>
#include <board_commit.h>
#include <drc/drc_item.h>
#include <tool/actions.h>
#include <footprint.h>
#include <footprint_edit_frame.h>
#include <footprint_library_adapter.h>
#include <lib_id.h>
#include <pad.h>
#include <pcb_field.h>
#include <pcb_io/kicad_sexpr/pcb_io_kicad_sexpr.h>
#include <pcbjam_read_only.h>
#include <project_pcb.h>
#include <tool/tool_manager.h>
#include <tools/pcb_selection_tool.h>
#include <array>
#include <cmath>
#include <base_units.h>
#include <pcb_draw_panel_gal.h>
#include <preview_items/ruler_item.h>
#include <preview_items/two_point_geom_manager.h>
#include <view/view.h>
#include <widgets/properties_panel.h>
#include <wx/propgrid/propgrid.h>
#include <view/view.h>

#include "collab_common.h"
#include "open_gate.h"
#include "part_copy_common.h"
#include "part_copy_footprint.h"
#include "plugin_edits.h"

namespace pcbjam_part_agent_fp {

constexpr size_t MAX_BODY_BYTES = 4 * 1024 * 1024;

/** FNV-1a 64 of a body, as hex: what a read was made from. */
inline std::string revOf( const std::string& aBody )
{
    uint64_t h = 1469598103934665603ULL;

    for( unsigned char c : aBody )
    {
        h ^= c;
        h *= 1099511628211ULL;
    }

    char out[17];
    snprintf( out, sizeof( out ), "%016llx", static_cast<unsigned long long>( h ) );
    return out;
}

inline nlohmann::json refusal( const char* aCode )
{
    return nlohmann::json{ { "ok", false }, { "code", aCode } };
}

inline FOOTPRINT* shownFootprint( FOOTPRINT_EDIT_FRAME* aFrame )
{
    return aFrame && aFrame->GetBoard() ? aFrame->GetBoard()->GetFirstFootprint() : nullptr;
}

/** A board item as KiCad writes it into a library file. */
inline std::string textOf( const BOARD_ITEM* aItem )
{
    PCB_IO_KICAD_SEXPR pi( CTL_FOR_LIBRARY );
    pi.Format( aItem );
    return pi.GetStringOutput( false );
}

inline std::string footprintRead()
{
    using namespace pcbjam_part_copy;
    using nlohmann::json;

    FOOTPRINT_EDIT_FRAME* fr = footprintEditor();

    if( !fr )
        return refusal( "NO_EDITOR" ).dump();

    FOOTPRINT* fp = shownFootprint( fr );

    if( !fp )
        return json{ { "ok", true }, { "open", false } }.dump();

    std::string body;

    try
    {
        body = textOf( fp );
    }
    catch( ... )
    {
        return refusal( "FAILED" ).dump();
    }

    const LIB_ID   id = fp->GetFPID();
    const wxString lib = id.GetLibNickname();
    const bool     fromBoard = fr->IsCurrentFPFromBoard();
    bool           writable = false;

    if( !fromBoard && !lib.empty() )
    {
        try
        {
            writable = PROJECT_PCB::FootprintLibAdapter( &fr->Prj() )->IsFootprintLibWritable( lib );
        }
        catch( ... )
        {
        }
    }

    json selected = json::array();

    if( TOOL_MANAGER* tools = fr->GetToolManager() )
    {
        if( PCB_SELECTION_TOOL* sel = tools->GetTool<PCB_SELECTION_TOOL>() )
        {
            for( EDA_ITEM* item : sel->GetSelection() )
            {
                if( item )
                    selected.push_back( std::string( item->m_Uuid.AsString().ToUTF8() ) );
            }
        }
    }

    return json{ { "ok", true },
                 { "open", true },
                 { "kind", "footprint" },
                 { "lib", std::string( lib.ToUTF8() ) },
                 { "name", std::string( wxString( id.GetLibItemName() ).ToUTF8() ) },
                 { "fromBoard", fromBoard },
                 { "modified", fr->IsContentModified() },
                 { "readOnly", fromBoard ? false : !writable },
                 { "body", body },
                 { "rev", revOf( body ) },
                 { "selection", selected } }
            .dump();
}

/** Every pad, graphic, text and field of a footprint by its uuid. */
inline std::map<KIID, BOARD_ITEM*> childrenOf( FOOTPRINT* aFootprint )
{
    std::map<KIID, BOARD_ITEM*> out;

    for( PCB_FIELD* field : aFootprint->GetFields() )
    {
        if( field )
            out[field->m_Uuid] = field;
    }

    for( BOARD_ITEM* item : aFootprint->GraphicalItems() )
        out[item->m_Uuid] = item;

    for( PAD* pad : aFootprint->Pads() )
        out[pad->m_Uuid] = pad;

    return out;
}

inline nlohmann::json doFootprintApply( const std::string& aBody, const wxString& aLabel,
                                        const std::string& aRev, const LIB_ID& aId )
{
    using namespace pcbjam_part_copy;
    using pcbjam_plugin_edit::error;

    FOOTPRINT_EDIT_FRAME* fr = footprintEditor();
    FOOTPRINT*            cur = shownFootprint( fr );

    if( !cur )
        return error( "NO_EDITOR" );

    // The person may have opened another footprint, or edited this one, since the read.
    if( cur->GetFPID() != aId || revOf( textOf( cur ) ) != aRev )
        return error( "STALE" );

    if( !fr->ToolStackIsEmpty() )
        return error( "TOOL_ACTIVE" );

    std::unique_ptr<FOOTPRINT> next;

    try
    {
        PCB_IO_KICAD_SEXPR pi( CTL_FOR_LIBRARY );
        next.reset( dynamic_cast<FOOTPRINT*>( pi.Parse( wxString::FromUTF8( aBody ) ) ) );
    }
    catch( ... )
    {
        return error( "INVALID" );
    }

    if( !next || next->GetFPID().GetLibItemName() != aId.GetLibItemName() )
        return error( "INVALID" );

    std::map<KIID, BOARD_ITEM*> have = childrenOf( cur );
    std::map<KIID, BOARD_ITEM*> want = childrenOf( next.get() );

    KIGFX::VIEW*             view = fr->GetCanvas() ? fr->GetCanvas()->GetView() : nullptr;
    BOARD_COMMIT             commit( fr );
    std::vector<BOARD_ITEM*> oldImages;
    int                      added = 0, changed = 0, removed = 0;

    for( auto& [id, item] : have )
    {
        // The four fields every footprint has are never removed, only changed.
        if( want.count( id ) || ( item->Type() == PCB_FIELD_T && static_cast<PCB_FIELD*>( item )->IsMandatory() ) )
            continue;

        commit.Remove( item );          // the undo stack owns it now
        removed++;
    }

    for( auto& [id, item] : want )
    {
        auto at = have.find( id );

        if( at == have.end() )
        {
            // A new item: out of the parsed footprint, into the one on screen.
            next->Remove( item );
            item->SetParent( cur );
            commit.Add( item );
            added++;
            continue;
        }

        BOARD_ITEM* existing = at->second;

        if( existing->Type() != item->Type() || textOf( existing ) == textOf( item ) )
            continue;

        // In place: the live object keeps its identity, so the selection and earlier undo
        // steps that point at it stay valid (as the board's plugin edit does).
        commit.Modify( existing );

        if( view )
            view->Remove( existing );

        next->Remove( item );
        item->SetParent( cur );
        existing->SwapItemData( item );

        if( view )
            view->Add( existing );

        oldImages.push_back( item );
        changed++;
    }

    if( added + changed + removed == 0 )
        return nlohmann::json{ { "status", "applied" }, { "added", 0 }, { "changed", 0 }, { "removed", 0 }, { "rev", aRev } };

    commit.Push( aLabel );

    for( BOARD_ITEM* old : oldImages )
        delete old;

    FOOTPRINT* now = shownFootprint( fr );

    return nlohmann::json{ { "status", "applied" },
                           { "added", added },
                           { "changed", changed },
                           { "removed", removed },
                           { "rev", now ? revOf( textOf( now ) ) : std::string() } };
}

inline std::string footprintApply( std::string aJson )
{
    using namespace pcbjam_part_copy;
    using nlohmann::json;

    const json req = json::parse( aJson, nullptr, /*allow_exceptions*/ false );

    if( req.is_discarded() || !req.is_object() || !req.value( "body", json() ).is_string()
            || !req.value( "label", json() ).is_string() || !req.value( "rev", json() ).is_string() )
    {
        return refusal( "INVALID" ).dump();
    }

    const std::string body = req["body"].get<std::string>();
    const std::string label = req["label"].get<std::string>();
    const std::string rev = req["rev"].get<std::string>();

    if( body.empty() || body.size() > MAX_BODY_BYTES || body.find( '\0' ) != std::string::npos
            || label.empty() || label.size() > pcbjam_plugin_edit::MAX_LABEL )
    {
        return refusal( "INVALID" ).dump();
    }

    if( PCBJAM_READ_ONLY::IsReadOnly() )
        return refusal( "READ_ONLY" ).dump();

    if( pcbjam_open::busy() )
        return refusal( "BUSY" ).dump();

    FOOTPRINT_EDIT_FRAME* fr = footprintEditor();
    FOOTPRINT*            cur = shownFootprint( fr );

    if( !cur )
        return refusal( "NO_EDITOR" ).dump();

    const int operation = pcbjam_plugin_edit::begin();

    if( !operation )
        return refusal( "EDIT_PENDING" ).dump();

    // Named now: the queued body must not act on whatever is on screen when it runs.
    const LIB_ID id = cur->GetFPID();

    pcbjam_collab::runOnCoroutine( fr,
            [body, label, rev, id, operation]()
            {
                if( !pcbjam_plugin_edit::start( operation ) )
                    return;

                json result;

                try
                {
                    result = doFootprintApply( body, wxString::FromUTF8( label ), rev, id );
                }
                catch( ... )
                {
                    result = pcbjam_plugin_edit::error( "FAILED" );
                }

                pcbjam_plugin_edit::finish( operation, result );
            } );

    return json{ { "ok", true }, { "operation", operation } }.dump();
}

/** Open a library footprint in the editor. Refused while the one on screen has unsaved changes. */
inline std::string footprintOpen( std::string aLib, std::string aName )
{
    using namespace pcbjam_part_copy;
    using nlohmann::json;

    if( aLib.empty() || aName.empty() || aLib.size() > 400 || aName.size() > 400 )
        return refusal( "INVALID" ).dump();

    if( pcbjam_open::busy() )
        return refusal( "BUSY" ).dump();

    FOOTPRINT_EDIT_FRAME* fr = footprintEditor();

    if( !fr )
        return refusal( "NO_EDITOR" ).dump();

    if( shownFootprint( fr ) && fr->IsContentModified() )
        return refusal( "MODIFIED" ).dump();

    const int operation = pcbjam_plugin_edit::begin();

    if( !operation )
        return refusal( "EDIT_PENDING" ).dump();

    const LIB_ID id( wxString::FromUTF8( aLib ), wxString::FromUTF8( aName ) );

    pcbjam_collab::runOnCoroutine( fr,
            [id, operation]()
            {
                if( !pcbjam_plugin_edit::start( operation ) )
                    return;

                json result = pcbjam_plugin_edit::error( "NOT_FOUND" );

                try
                {
                    FOOTPRINT_EDIT_FRAME* frame = footprintEditor();

                    if( frame )
                    {
                        frame->LoadFootprintFromLibrary( id );

                        FOOTPRINT* fp = shownFootprint( frame );

                        if( fp && fp->GetFPID() == id )
                        {
                            result = json{ { "status", "applied" }, { "added", 0 }, { "changed", 0 },
                                           { "removed", 0 } };
                        }
                    }
                }
                catch( ... )
                {
                    result = pcbjam_plugin_edit::error( "FAILED" );
                }

                pcbjam_plugin_edit::finish( operation, result );
            } );

    return json{ { "ok", true }, { "operation", operation } }.dump();
}

/**
 * KiCad's own check of the footprint on screen (Inspect > Footprint Checker), without its
 * dialog: the same calls, in the same order (dialog_footprint_checker.cpp). A read.
 * Each row: the error's name, KiCad's detail text when it gives one, and the pads it is about.
 */
inline std::string footprintCheck()
{
    using namespace pcbjam_part_copy;
    using nlohmann::json;

    FOOTPRINT_EDIT_FRAME* fr = footprintEditor();

    if( !fr )
        return refusal( "NO_EDITOR" ).dump();

    FOOTPRINT* fp = shownFootprint( fr );

    if( !fp )
        return json{ { "ok", true }, { "open", false } }.dump();

    json rows = json::array();

    auto row = [&]( int aCode, const wxString& aDetail, std::initializer_list<const BOARD_ITEM*> aItems )
    {
        json r = { { "error", std::string() } };

        if( std::shared_ptr<DRC_ITEM> item = DRC_ITEM::Create( aCode ) )
            r["error"] = utf8( item->GetErrorText( false ) );

        if( !aDetail.IsEmpty() )
            r["detail"] = utf8( aDetail );

        json pads = json::array();

        for( const BOARD_ITEM* item : aItems )
        {
            if( item && item->Type() == PCB_PAD_T )
                pads.push_back( utf8( static_cast<const PAD*>( item )->GetNumber() ) );
        }

        if( !pads.empty() )
            r["pads"] = pads;

        rows.push_back( r );
    };

    try
    {
        if( !fp->AllowMissingCourtyard() && fp->GetCourtyard( F_CrtYd ).OutlineCount() == 0
                && fp->GetCourtyard( B_CrtYd ).OutlineCount() == 0 )
        {
            row( DRCE_MISSING_COURTYARD, wxEmptyString, {} );
        }

        fp->CheckFootprintAttributes(
                [&]( const wxString& aMsg )
                {
                    row( DRCE_FOOTPRINT_TYPE_MISMATCH, aMsg, {} );
                } );

        fp->CheckPads( fr,
                [&]( const PAD* aPad, int aErrorCode, const wxString& aMsg )
                {
                    row( aErrorCode, aMsg, { aPad } );
                } );

        fp->CheckShortingPads(
                [&]( const PAD* aPadA, const PAD* aPadB, int aErrorCode, const VECTOR2I& )
                {
                    row( aErrorCode, wxEmptyString, { aPadA, aPadB } );
                } );

        if( fp->IsNetTie() )
        {
            fp->CheckNetTiePadGroups(
                    [&]( const wxString& aMsg )
                    {
                        row( DRCE_FOOTPRINT, aMsg, {} );
                    } );

            fp->CheckNetTies(
                    [&]( const BOARD_ITEM* aItemA, const BOARD_ITEM* aItemB, const BOARD_ITEM* aItemC,
                         const VECTOR2I& )
                    {
                        row( DRCE_SHORTING_ITEMS, wxEmptyString, { aItemA, aItemB, aItemC } );
                    } );
        }

        fp->CheckClippedSilk(
                [&]( BOARD_ITEM* aItemA, BOARD_ITEM* aItemB, const VECTOR2I& )
                {
                    row( DRCE_SILK_MASK_CLEARANCE, wxEmptyString, { aItemA, aItemB } );
                } );
    }
    catch( ... )
    {
        return refusal( "FAILED" ).dump();
    }

    const LIB_ID id = fp->GetFPID();

    return json{ { "ok", true },
                 { "open", true },
                 { "kind", "footprint" },
                 { "lib", utf8( id.GetLibNickname().wx_str() ) },
                 { "name", utf8( id.GetLibItemName().wx_str() ) },
                 { "rev", revOf( textOf( fp ) ) },
                 { "messages", rows } }
            .dump();
}

/**
 * Select pads (by number) and items (by uuid, as the read's body carries them) and zoom to
 * them: for pointing at what a message is about. Changes nothing of the footprint.
 * {pads: ["1", "7"], uuids: ["…"]}. Polled like the apply.
 */
/**
 * A measuring ruler the show call draws (the editor's own ruler, added to the view as the Measure tool adds
 * its own), with the two points it is drawn between. The rulers stay until the next show call.
 */
struct ShownRulerPoints
{
    KIGFX::PREVIEW::TWO_POINT_GEOMETRY_MANAGER m_points;
};

class SHOWN_RULER : private ShownRulerPoints, public KIGFX::PREVIEW::RULER_ITEM
{
public:
    SHOWN_RULER( const VECTOR2I& aFrom, const VECTOR2I& aTo, EDA_UNITS aUnits ) :
            KIGFX::PREVIEW::RULER_ITEM( m_points, pcbIUScale, aUnits, false, false )
    {
        m_points.SetOrigin( aFrom );
        m_points.SetEnd( aTo );
    }
};

/** The rulers on screen, and the editor and view they were added to. */
struct ShownRulers
{
    std::vector<SHOWN_RULER*> m_items;
    FOOTPRINT_EDIT_FRAME*     m_frame = nullptr;
    KIGFX::VIEW*              m_view = nullptr;
};

inline ShownRulers& shownRulers()
{
    static ShownRulers rulers;
    return rulers;
}

/**
 * Takes the rulers off the view. Only the view they were added to is touched: when that editor is gone
 * (its view with it) the items are left as they are, since an item frees itself through its view.
 */
inline void clearShownRulers( FOOTPRINT_EDIT_FRAME* aFrame )
{
    ShownRulers& shown = shownRulers();
    KIGFX::VIEW* view = aFrame && aFrame->GetCanvas() ? aFrame->GetCanvas()->GetView() : nullptr;

    if( aFrame && aFrame == shown.m_frame && view && view == shown.m_view )
    {
        for( SHOWN_RULER* item : shown.m_items )
        {
            view->Remove( item );
            delete item;
        }
    }

    shown.m_items.clear();
    shown.m_frame = nullptr;
    shown.m_view = nullptr;
}

/** Selects the row of the properties panel with this label (the selection's "Size X"), when the panel shows one. */
inline void selectShownProperty( const std::string& aLabel )
{
    FOOTPRINT_EDIT_FRAME* frame = pcbjam_part_copy::footprintEditor();
    PROPERTIES_PANEL*     panel = frame ? frame->GetPropertiesPanel() : nullptr;
    wxPropertyGrid*       grid = panel && panel->IsShownOnScreen() ? panel->GetPropertyGrid() : nullptr;

    if( !grid )
        return;

    if( wxPGProperty* row = grid->GetPropertyByLabel( wxString::FromUTF8( aLabel ) ) )
    {
        grid->SelectProperty( row, false );
        grid->EnsureVisible( row );
    }
}

inline std::string footprintShow( std::string aJson )
{
    using namespace pcbjam_part_copy;
    using nlohmann::json;

    const json req = json::parse( aJson, nullptr, /*allow_exceptions*/ false );

    if( req.is_discarded() || !req.is_object() )
        return refusal( "INVALID" ).dump();

    std::vector<wxString> pads;
    std::vector<std::string> uuids;

    for( const char* key : { "pads", "uuids" } )
    {
        const json list = req.value( key, json::array() );

        if( !list.is_array() || list.size() > 400 )
            return refusal( "INVALID" ).dump();

        for( const json& v : list )
        {
            if( !v.is_string() || v.get<std::string>().size() > 64 )
                return refusal( "INVALID" ).dump();

            if( std::string( key ) == "pads" )
                pads.push_back( wxString::FromUTF8( v.get<std::string>() ) );
            else
                uuids.push_back( v.get<std::string>() );
        }
    }

    // A row of the properties panel to select with the items ("Size X"), and rulers to draw: each from one
    // point to another, in mm from the footprint's origin. Rulers alone are a show too, and `clear` (nothing
    // else) takes the last ones away.
    const std::string property = req.value( "property", json( "" ) ).is_string() ? req.value( "property", "" ) : "";
    const json        rulerList = req.value( "rulers", json::array() );
    const bool        clear = req.value( "clear", json( false ) ) == json( true );
    std::vector<std::array<double, 4>> rulers;

    if( property.size() > 60 || !rulerList.is_array() || rulerList.size() > 8 )
        return refusal( "INVALID" ).dump();

    for( const json& r : rulerList )
    {
        if( !r.is_array() || r.size() != 4 )
            return refusal( "INVALID" ).dump();

        std::array<double, 4> at{};

        for( int i = 0; i < 4; i++ )
        {
            if( !r[i].is_number() || std::abs( r[i].get<double>() ) > 2000.0 )
                return refusal( "INVALID" ).dump();

            at[i] = r[i].get<double>();
        }

        rulers.push_back( at );
    }

    if( pads.empty() && uuids.empty() && rulers.empty() && !clear )
        return refusal( "INVALID" ).dump();

    if( pcbjam_open::busy() )
        return refusal( "BUSY" ).dump();

    FOOTPRINT_EDIT_FRAME* fr = footprintEditor();

    if( !fr || !shownFootprint( fr ) )
        return refusal( "NO_EDITOR" ).dump();

    const int operation = pcbjam_plugin_edit::begin();

    if( !operation )
        return refusal( "EDIT_PENDING" ).dump();

    pcbjam_collab::runOnCoroutine( fr,
            [pads, uuids, property, rulers, clear, operation]()
            {
                if( !pcbjam_plugin_edit::start( operation ) )
                    return;

                json result = pcbjam_plugin_edit::error( "NOT_FOUND" );

                try
                {
                    FOOTPRINT_EDIT_FRAME* frame = footprintEditor();
                    FOOTPRINT*            fp = shownFootprint( frame );
                    TOOL_MANAGER*         tools = frame ? frame->GetToolManager() : nullptr;
                    PCB_SELECTION_TOOL*   sel = tools ? tools->GetTool<PCB_SELECTION_TOOL>() : nullptr;
                    std::vector<BOARD_ITEM*> hits;

                    if( fp && sel )
                    {
                        for( PAD* pad : fp->Pads() )
                        {
                            if( std::find( pads.begin(), pads.end(), pad->GetNumber() ) != pads.end() )
                                hits.push_back( pad );
                        }

                        for( const auto& [id, item] : childrenOf( fp ) )
                        {
                            const std::string text( id.AsString().ToUTF8() );

                            if( std::find( uuids.begin(), uuids.end(), text ) != uuids.end()
                                    && std::find( hits.begin(), hits.end(), item ) == hits.end() )
                            {
                                hits.push_back( item );
                            }
                        }
                    }

                    KIGFX::VIEW* view = fp && sel && frame->GetCanvas() ? frame->GetCanvas()->GetView() : nullptr;

                    if( view && ( !hits.empty() || !rulers.empty() || clear ) )
                    {
                        // The rulers of the show before this one go, whatever this one shows.
                        clearShownRulers( frame );

                        if( !hits.empty() )
                        {
                            tools->RunAction( ACTIONS::selectionClear );

                            for( BOARD_ITEM* item : hits )
                                sel->AddItemToSel( item );

                            tools->RunAction( ACTIONS::zoomFitSelection );
                        }

                        const VECTOR2I origin = fp->GetPosition();

                        for( const std::array<double, 4>& r : rulers )
                        {
                            SHOWN_RULER* ruler =
                                    new SHOWN_RULER( origin + VECTOR2I( pcbIUScale.mmToIU( r[0] ), pcbIUScale.mmToIU( r[1] ) ),
                                                     origin + VECTOR2I( pcbIUScale.mmToIU( r[2] ), pcbIUScale.mmToIU( r[3] ) ),
                                                     frame->GetUserUnits() );

                            view->Add( ruler );
                            view->SetVisible( ruler, true );
                            view->Update( ruler, KIGFX::GEOMETRY );
                            shownRulers().m_items.push_back( ruler );
                            shownRulers().m_frame = frame;
                            shownRulers().m_view = view;
                        }

                        if( !property.empty() && !hits.empty() )
                        {
                            // The panel follows the selection; its row is selected now, and once more after the
                            // selection's own events have run (they build the panel again).
                            frame->UpdateProperties();
                            selectShownProperty( property );
                            frame->CallAfter( [property]() { selectShownProperty( property ); } );
                        }

                        frame->GetCanvas()->Refresh();
                        result = json{ { "status", "applied" }, { "added", 0 }, { "changed", 0 },
                                       { "removed", 0 }, { "shown", (int) hits.size() } };
                    }
                }
                catch( ... )
                {
                    result = pcbjam_plugin_edit::error( "FAILED" );
                }

                pcbjam_plugin_edit::finish( operation, result );
            } );

    return json{ { "ok", true }, { "operation", operation } }.dump();
}

/**
 * Save the part on screen, as the editor's own Save does (File > Save, the toolbar's button): for the
 * page's Save button beside an applied change, and for a Cmd/Ctrl+S pressed while the keyboard is in the
 * page's panel and not in the editor. Polled like the apply; answers whether anything is still unsaved.
 */
inline std::string footprintSave()
{
    using namespace pcbjam_part_copy;
    using nlohmann::json;

    if( PCBJAM_READ_ONLY::IsReadOnly() )
        return refusal( "READ_ONLY" ).dump();

    if( pcbjam_open::busy() )
        return refusal( "BUSY" ).dump();

    auto* fr = footprintEditor();

    if( !fr || !( shownFootprint( fr ) ) )
        return refusal( "NO_EDITOR" ).dump();

    const int operation = pcbjam_plugin_edit::begin();

    if( !operation )
        return refusal( "EDIT_PENDING" ).dump();

    pcbjam_collab::runOnCoroutine( fr,
            [operation]()
            {
                if( !pcbjam_plugin_edit::start( operation ) )
                    return;

                json result = pcbjam_plugin_edit::error( "NO_EDITOR" );

                try
                {
                    auto* frame = footprintEditor();

                    if( frame && frame->GetToolManager() )
                    {
                        frame->GetToolManager()->RunAction( ACTIONS::save );
                        result = json{ { "status", "applied" }, { "added", 0 }, { "changed", 0 },
                                       { "removed", 0 }, { "modified", frame->IsContentModified() } };
                    }
                }
                catch( ... )
                {
                    result = pcbjam_plugin_edit::error( "FAILED" );
                }

                pcbjam_plugin_edit::finish( operation, result );
            } );

    return json{ { "ok", true }, { "operation", operation } }.dump();
}

} // namespace pcbjam_part_agent_fp

#endif // __EMSCRIPTEN__
