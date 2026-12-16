/*
 * KiCad's Footprint Checker on one footprint, as rows (ai-chat 0034 G7, 0037 step 6): the checks of
 * pcbnew/dialogs/dialog_footprint_checker.cpp in its order. Needs only the footprint and something
 * that formats lengths, so the footprint editor's bridge (part_agent_footprint.h) and the headless
 * tools (cli/pcb_convert_main.cpp, --check-part) answer the same rows.
 *
 * Each row: {error, detail?, pads?}. May throw what KiCad's checks throw. No KiCad file is touched.
 */

#pragma once

#include <initializer_list>
#include <memory>
#include <string>

#include <nlohmann/json.hpp>

#include <board_item.h>
#include <drc/drc_item.h>
#include <footprint.h>
#include <layer_ids.h>
#include <pad.h>
#include <units_provider.h>

namespace pcbjam_part_check {

inline nlohmann::json footprintRows( FOOTPRINT* fp, UNITS_PROVIDER* aUnits )
{
    using nlohmann::json;

    json rows = json::array();

    auto row = [&]( int aCode, const wxString& aDetail, std::initializer_list<const BOARD_ITEM*> aItems )
    {
        json r = { { "error", std::string() } };

        if( std::shared_ptr<DRC_ITEM> item = DRC_ITEM::Create( aCode ) )
            r["error"] = std::string( item->GetErrorText( false ).utf8_str() );

        if( !aDetail.IsEmpty() )
            r["detail"] = std::string( aDetail.utf8_str() );

        json pads = json::array();

        for( const BOARD_ITEM* item : aItems )
        {
            if( item && item->Type() == PCB_PAD_T )
                pads.push_back( std::string( static_cast<const PAD*>( item )->GetNumber().utf8_str() ) );
        }

        if( !pads.empty() )
            r["pads"] = pads;

        rows.push_back( r );
    };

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

    fp->CheckPads( aUnits,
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

    return rows;
}

} // namespace pcbjam_part_check
