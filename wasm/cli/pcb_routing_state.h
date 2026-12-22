// Metadata needed to verify a routing edit with KiCad's own connectivity engine.
// This header belongs to the headless tools wrapper, outside upstream KiCad.
#pragma once
#include <algorithm>
#include <fstream>
#include <set>
#include <map>
#include <string>
#include <vector>
#include <nlohmann/json.hpp>
#include <board.h>
#include <connectivity/connectivity_data.h>
#include <pad.h>
#include <footprint.h>
#include <pcb_track.h>
#include <zone.h>
#include "pcb_placement_state.h"

using PadGroups = std::vector<std::pair<std::string, std::vector<std::string>>>;

static PadGroups RoutingPadGroups( BOARD& aBoard, PadGroups* aCopperGroups = nullptr )
{
    aBoard.BuildConnectivity();
    auto connectivity = aBoard.GetConnectivity();
    std::set<const BOARD_CONNECTED_ITEM*> seen;
    PadGroups groups;

    auto visit = [&]( BOARD_CONNECTED_ITEM* source )
    {
        if( seen.count( source ) || source->GetNetname().empty() )
            return;

        std::vector<std::string> pads, copper;
        auto add = [&]( const BOARD_CONNECTED_ITEM* item )
        {
            if( item->GetNetCode() != source->GetNetCode() )
                return;

            const bool pad = item->Type() == PCB_PAD_T;
            if( !pad && ( !aCopperGroups || ( item->Type() != PCB_TRACE_T &&
                                             item->Type() != PCB_ARC_T && item->Type() != PCB_VIA_T ) ) )
                return;

            if( !seen.insert( item ).second )
                return;

            const std::string uuid = item->m_Uuid.AsString().ToStdString();
            if( pad )
                pads.push_back( uuid );
            if( aCopperGroups )
                copper.push_back( uuid );
        };

        add( source );
        for( auto* item : connectivity->GetConnectedItems( source ) )
            add( item );

        const std::string net = source->GetNetname().ToStdString( wxConvUTF8 );
        if( !pads.empty() )
        {
            std::sort( pads.begin(), pads.end() );
            groups.emplace_back( net, std::move( pads ) );
        }
        if( aCopperGroups && !copper.empty() )
        {
            std::sort( copper.begin(), copper.end() );
            aCopperGroups->emplace_back( net, std::move( copper ) );
        }
    };

    for( PAD* pad : aBoard.GetPads() )
        visit( pad );

    if( aCopperGroups )
    {
        for( PCB_TRACK* track : aBoard.Tracks() )
            visit( track );
        std::sort( aCopperGroups->begin(), aCopperGroups->end() );
    }

    std::sort( groups.begin(), groups.end() );
    return groups;
}


static bool WriteRoutingProgress( BOARD& aBoard, const char* aPath, bool aRefill, int aMarkers,
                                  bool aIgnored, bool aLimitReached, const nlohmann::json& aFillDifference )
{
    std::map<std::string, int> count;
    for( const auto& group : RoutingPadGroups( aBoard ) )
        ++count[group.first];

    int joins = 0;
    std::vector<std::pair<std::string,int>> open;
    for( const auto& [net, parts] : count )
    {
        joins += parts - 1;
        if( parts > 1 ) open.emplace_back( net, parts - 1 );
    }
    std::sort( open.begin(), open.end(), []( const auto& a, const auto& b ) {
        return a.second != b.second ? a.second > b.second : a.first < b.first;
    } );
    const auto openNets = open.size();
    if( open.size() > 10 ) open.resize( 10 );
    nlohmann::json result = {
        { "physicalPadJoins", joins }, { "netsWithSeparatePads", openNets },
        { "topNets", open }, { "activeUnconnectedMarkers", aMarkers },
        { "unconnectedSeverityIgnored", aIgnored }, { "markerLimitReached", aLimitReached },
        { "fill", aRefill ? "refilled" : "stored" }
    };
    if( !aFillDifference.is_null() )
        result["zoneFillDifference"] = aFillDifference;
    std::ofstream out( aPath );
    out << result.dump() << "\n";
    out.close();
    return !out.fail();
}

static bool WriteRoutingState( BOARD& aBoard, const char* aPath )
{
    PadGroups copperGroups;
    const auto groups = RoutingPadGroups( aBoard, &copperGroups );
    nlohmann::json padNets = nlohmann::json::object();
    nlohmann::json placement = nlohmann::json::object();
    nlohmann::json footprintBounds = nlohmann::json::object();
    for( FOOTPRINT* footprint : aBoard.Footprints() )
    {
        std::string ref = footprint->GetReference().ToStdString( wxConvUTF8 );
        const VECTOR2I pos = footprint->GetPosition();
        nlohmann::json pads = nlohmann::json::object();
        for( PAD* pad : footprint->Pads() )
        {
            const auto id = pad->m_Uuid.AsString().ToStdString();
            const auto number = pad->GetNumber().ToStdString( wxConvUTF8 );
            const VECTOR2I center = pad->GetPosition(), size = pad->GetSize( PADSTACK::ALL_LAYERS );
            padNets[id] = { ref + "." + number, pad->GetNetname().ToStdString( wxConvUTF8 ) };
            std::vector<int> layers;
            for( PCB_LAYER_ID layer : pad->GetLayerSet().Seq() )
                layers.push_back( static_cast<int>( layer ) );
            pads[id] = { number, center.x, center.y, size.x, size.y, layers,
                         static_cast<int>( pad->GetShape( PADSTACK::ALL_LAYERS ) ), pad->GetOrientation().AsDegrees() };
        }
        const BOX2I bounds = footprint->GetBoundingBox( false );
        footprintBounds[footprint->m_Uuid.AsString().ToStdString()] = {
            bounds.GetLeft(), bounds.GetTop(), bounds.GetRight(), bounds.GetBottom() };
        placement[footprint->m_Uuid.AsString().ToStdString()] = {
            ref, footprint->GetFPIDAsString().ToStdString( wxConvUTF8 ), pos.x, pos.y,
            footprint->GetOrientationDegrees(), static_cast<int>( footprint->GetLayer() ),
            footprint->IsLocked(), pads };
    }
    nlohmann::json tracks = nlohmann::json::object();
    std::map<std::string,double> lengthByNet, lengthByLayer;
    double length = 0;
    int vias = 0, arcs = 0, segments = 0, ruleAreas = 0;
    for( PCB_TRACK* track : aBoard.Tracks() )
    {
        tracks[track->m_Uuid.AsString().ToStdString()] = track->IsLocked() || track->GetParentGroup();
        if( track->Type() == PCB_VIA_T )
        {
            ++vias;
            continue;
        }
        if( track->Type() == PCB_ARC_T )
            ++arcs;
        else
            ++segments;
        const double mm = pcbIUScale.IUTomm( track->GetLength() );
        length += mm;
        lengthByLayer[aBoard.GetLayerName( track->GetLayer() ).ToStdString( wxConvUTF8 )] += mm;
        lengthByNet[track->GetNetname().ToStdString( wxConvUTF8 )] += mm;
    }
    for( ZONE* zone : aBoard.Zones() )
        if( zone->GetIsRuleArea() )
            ++ruleAreas;
    nlohmann::json copper = { { "copperLengthMm", length }, { "lengthByNetMm", lengthByNet },
        { "lengthByLayerMm", lengthByLayer }, { "vias", vias }, { "arcs", arcs },
        { "segments", segments }, { "ruleAreas", ruleAreas }, { "routedNets", lengthByNet.size() } };
    std::set<std::string> teardrops;
    for( ZONE* zone : aBoard.Zones() )
        if( zone->IsTeardropArea() )
            teardrops.insert( zone->GetNetname().ToStdString( wxConvUTF8 ) );
    std::map<std::string, std::string> zoneNets;
    for( ZONE* zone : aBoard.GetZoneList( true ) )
    {
        if( !zone->GetIsRuleArea() && !zone->GetNetname().empty() )
            zoneNets.emplace( zone->m_Uuid.AsString().ToStdString(),
                              zone->GetNetname().ToStdString( wxConvUTF8 ) );
    }

    std::ofstream output( aPath );
    output << nlohmann::json{ { "groups", groups }, { "copperGroups", copperGroups }, { "zoneNets", zoneNets }, { "trackProtection", tracks },
                              { "teardropNets", teardrops }, { "padNets", padNets },
                              { "mechanical", PlacementState( aBoard ) }, { "footprintBounds", footprintBounds }, { "placement", placement }, { "layerCount", aBoard.GetCopperLayerCount() },
                              { "copper", copper } };
    output.close();
    return !output.fail();
}

