// Placement grading from KiCad's board outline, courtyard shapes and rule areas.
#pragma once
#include <algorithm>
#include <string>
#include <vector>
#include <nlohmann/json.hpp>
#include <board.h>
#include <footprint.h>
#include <zone.h>
#include <geometry/shape_poly_set.h>

static nlohmann::json PlacementState( BOARD& aBoard )
{
    SHAPE_POLY_SET outline;
    const bool hasOutline = aBoard.GetBoardPolygonOutlines( outline, false );
    nlohmann::json inside = nlohmann::json::object();
    std::vector<std::string> conflicts;
    struct Body { std::string id; PCB_LAYER_ID side; SHAPE_POLY_SET shape; BOX2I bounds; };
    std::vector<Body> bodies;
    std::vector<ZONE*> prohibited;
    auto addZone = [&]( ZONE* z ) {
        if( z->GetIsRuleArea() && z->GetDoNotAllowFootprints() )
            prohibited.push_back( z );
    };
    for( ZONE* z : aBoard.Zones() )
        addZone( z );
    for( FOOTPRINT* fp : aBoard.Footprints() )
    {
        for( ZONE* z : fp->Zones() )
            addZone( z );
        fp->BuildCourtyardCaches();
        const auto id = fp->m_Uuid.AsString().ToStdString();
        bool whollyInside = hasOutline;
        for( PCB_LAYER_ID side : { F_Cu, B_Cu } )
        {
            SHAPE_POLY_SET body( fp->GetCourtyard( side == F_Cu ? F_CrtYd : B_CrtYd ) );
            if( !body.OutlineCount() )
            {
                if( side != fp->GetLayer() )
                    continue;
                const BOX2I bb = fp->GetBoundingBox( false );
                body.NewOutline();
                body.Append( bb.GetLeft(), bb.GetTop() );
                body.Append( bb.GetRight(), bb.GetTop() );
                body.Append( bb.GetRight(), bb.GetBottom() );
                body.Append( bb.GetLeft(), bb.GetBottom() );
            }
            if( hasOutline )
            {
                SHAPE_POLY_SET outside( body );
                outside.BooleanSubtract( outline );
                if( outside.OutlineCount() && outside.Area() > 1 )
                    whollyInside = false;
            }
            const auto bounds = body.BBox();
            bodies.push_back( { id, side, std::move( body ), bounds } );
        }
        inside[id] = whollyInside;
    }
    auto overlap = []( const SHAPE_POLY_SET& a, const SHAPE_POLY_SET& b ) {
        SHAPE_POLY_SET common;
        common.BooleanIntersection( a, b );
        return common.OutlineCount() && common.Area() > 1;
    };
    for( size_t i = 0; i < bodies.size(); ++i )
    {
        const auto& a = bodies[i];
        for( size_t j = 0; j < i; ++j )
        {
            const auto& b = bodies[j];
            if( a.side == b.side && a.bounds.Intersects( b.bounds ) && overlap( a.shape, b.shape ) )
                conflicts.push_back( "body:" + std::min( a.id, b.id ) + ":" + std::max( a.id, b.id )
                                     + ":" + std::to_string( static_cast<int>( a.side ) ) );
        }
        for( ZONE* z : prohibited )
            if( z->GetLayerSet().Contains( a.side ) && a.bounds.Intersects( z->Outline()->BBox() )
                && overlap( a.shape, *z->Outline() ) )
                conflicts.push_back( "keepout:" + a.id + ":" + z->m_Uuid.AsString().ToStdString() );
    }
    std::sort( conflicts.begin(), conflicts.end() );
    return { { "boardOutlineValid", hasOutline }, { "inside", inside }, { "conflicts", conflicts } };
}
