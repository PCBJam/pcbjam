// Compare copper occupancy by electrical net and layer using KiCad's zone polygons.
#pragma once

#include <board.h>
#include <zone.h>
#include <geometry/shape_poly_set.h>
#include <map>
#include <nlohmann/json.hpp>

using FillKey = std::pair<PCB_LAYER_ID, int>;
using SavedZoneFills = std::map<FillKey, SHAPE_POLY_SET>;

static SavedZoneFills SnapshotZoneFills( BOARD& aBoard )
{
    SavedZoneFills saved;

    for( ZONE* zone : aBoard.GetZoneList( true ) )
    {
        if( zone->GetIsRuleArea() )
            continue;

        for( PCB_LAYER_ID layer : zone->GetLayerSet() )
        {
            const SHAPE_POLY_SET* fill = zone->GetFill( layer );

            if( !fill || !fill->OutlineCount() )
                continue;

            auto [it, inserted] = saved.try_emplace( { layer, zone->GetNetCode() } );

            if( inserted )
                it->second = fill->CloneDropTriangulation();
            else
                it->second.BooleanAdd( *fill );
        }
    }

    return saved;
}

static nlohmann::json MeasureRefilledZones( BOARD& aBoard, SavedZoneFills& aSaved )
{
    double rawArea = 0;
    double substantialArea = 0;
    double largest = 0;
    nlohmann::json location;
    auto refilled = SnapshotZoneFills( aBoard );

    for( const auto& entry : refilled )
        aSaved.try_emplace( entry.first );

    for( auto& [key, before] : aSaved )
    {
        const auto& after = refilled[key];

        if( before.GetHash() == after.GetHash() )
            continue;

        SHAPE_POLY_SET difference;
        difference.BooleanXor( before, after );
        rawArea += std::abs( difference.Area() );

        for( int i = 0; i < difference.OutlineCount(); ++i )
        {
            const auto& outline = difference.COutline( i );
            const double area = std::abs( outline.Area() );

            if( area > largest && outline.PointCount() )
            {
                largest = area;
                const VECTOR2I& point = outline.CPoint( 0 );
                location = { { "x", pcbIUScale.IUTomm( point.x ) },
                             { "y", pcbIUScale.IUTomm( point.y ) },
                             { "layer", aBoard.GetLayerName( key.first ).ToStdString( wxConvUTF8 ) } };
            }
        }

        // This diagnostic describes the extent of wider changes. Slivers still count in rawArea.
        difference.Deflate( pcbIUScale.mmToIU( 0.05 ), CORNER_STRATEGY::ROUND_ALL_CORNERS,
                            pcbIUScale.mmToIU( 0.005 ) );
        substantialArea += std::abs( difference.Area() );
    }

    const double scale = pcbIUScale.mmToIU( 1.0 );
    nlohmann::json result = { { "area", substantialArea / ( scale * scale ) },
                              { "rawArea", rawArea / ( scale * scale ) },
                              { "source", "kicad-net-layer" } };

    if( !location.is_null() )
        result["at"] = std::move( location );

    return result;
}
