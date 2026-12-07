// Stock KiCad 10 headless PNS driver v2 (wasm/cli layer only — zero upstream KiCad edits).
// Supports:
//   --probe-diff-pair / --pns-pair : waypoint-guided coupled diff-pair routing (walkaround or shove)
//   --pns-route                    : waypoint-guided single-net routing (walkaround or shove)
//   --pns-optimize                 : PNS::OPTIMIZER smoothing & collinear/obtuse merge post-pass
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <string>
#include <unordered_set>
#include <vector>

#include <geometry/shape_circle.h>
#include <geometry/shape_segment.h>
#include <router/pns_arc.h>
#include <router/pns_diff_pair.h>
#include <router/pns_diff_pair_placer.h>
#include <router/pns_kicad_iface.h>
#include <router/pns_line.h>
#include <router/pns_line_placer.h>
#include <router/pns_meander.h>
#include <router/pns_meander_placer_base.h>
#include <router/pns_node.h>
#include <router/pns_optimizer.h>
#include <router/pns_router.h>
#include <router/pns_routing_settings.h>
#include <router/pns_sizes_settings.h>
#include <router/pns_topology.h>

static PCB_LAYER_ID parseCopperLayer( BOARD* board, const std::string& name, bool& ok )
{
    ok = false;
    if( !board || name.empty() )
        return UNDEFINED_LAYER;
    PCB_LAYER_ID id = board->GetLayerID( wxString::FromUTF8( name ) );
    if( id != UNDEFINED_LAYER && IsCopperLayer( id ) && board->GetEnabledLayers().Contains( id ) )
    {
        ok = true;
        return id;
    }
    return UNDEFINED_LAYER;
}

static std::string pnsItemKindName( PNS::ITEM::PnsKind k )
{
    switch( k )
    {
    case PNS::ITEM::SEGMENT_T: return "track";
    case PNS::ITEM::ARC_T:     return "arc";
    case PNS::ITEM::VIA_T:     return "via";
    case PNS::ITEM::SOLID_T:   return "pad";
    default:                   return "item";
    }
}

// Layer-specific effective pad-copper contact helpers (Commit D1: avoids center-only misses
// and avoids PNS::ITEM::Collide's same-net skip).
static bool padShapeTouchesPoint( const PAD* pad, PCB_LAYER_ID lay, const VECTOR2I& pt, int tolNm )
{
    if( !pad || !pad->IsOnLayer( lay ) )
        return false;
    auto shape = pad->GetEffectiveShape( lay );
    if( !shape )
        return ( pad->GetPosition() - pt ).EuclideanNorm() <= (double) tolNm;
    SHAPE_CIRCLE probe( pt, std::max( 0, tolNm ) );
    return shape->Collide( &probe, 0 );
}

static std::shared_ptr<SHAPE> trackEffectiveShape( const PCB_TRACK* tr )
{
    if( !tr )
        return nullptr;
    auto sh = tr->GetEffectiveShape( tr->GetLayer() );
    if( sh )
        return sh;
    return std::make_shared<SHAPE_SEGMENT>( tr->GetStart(), tr->GetEnd(), tr->GetWidth() );
}

static bool padShapeTouchesTrack( const PAD* pad, const PCB_TRACK* tr, int tolNm )
{
    if( !pad || !tr )
        return false;
    const PCB_LAYER_ID lay = tr->GetLayer();
    if( !pad->IsOnLayer( lay ) )
        return false;
    auto shape = pad->GetEffectiveShape( lay );
    if( !shape )
        return ( ( tr->GetStart() - pad->GetPosition() ).EuclideanNorm() <= (double) tolNm )
            || ( ( tr->GetEnd() - pad->GetPosition() ).EuclideanNorm() <= (double) tolNm );
    auto trShape = trackEffectiveShape( tr );
    return trShape && shape->Collide( trShape.get(), tolNm );
}

static bool padShapeTouchesVia( const PAD* pad, const PCB_VIA* v, int tolNm )
{
    if( !pad || !v )
        return false;
    LSET common = pad->GetLayerSet() & v->GetLayerSet() & LSET::AllCuMask();
    for( PCB_LAYER_ID lay : common.CuStack() )
    {
        auto shape = pad->GetEffectiveShape( lay );
        int rad = std::max( 0, v->GetWidth( lay ) / 2 ) + std::max( 0, tolNm );
        if( !shape )
        {
            if( ( v->GetPosition() - pad->GetPosition() ).EuclideanNorm() <= (double) rad )
                return true;
            continue;
        }
        SHAPE_CIRCLE viaCirc( v->GetPosition(), rad );
        if( shape->Collide( &viaCirc, 0 ) )
            return true;
    }
    return false;
}

static bool tracksTouch( const PCB_TRACK* a, const PCB_TRACK* b, int tolNm )
{
    if( !a || !b || a->GetLayer() != b->GetLayer() )
        return false;
    auto sa = trackEffectiveShape( a );
    auto sb = trackEffectiveShape( b );
    return sa && sb && sa->Collide( sb.get(), tolNm );
}

static bool viaTouchesTrack( const PCB_VIA* v, const PCB_TRACK* tr, int tolNm )
{
    if( !v || !tr )
        return false;
    const PCB_LAYER_ID lay = tr->GetLayer();
    if( !v->IsOnLayer( lay ) )
        return false;
    auto sh = trackEffectiveShape( tr );
    SHAPE_CIRCLE vc( v->GetPosition(), std::max( 0, v->GetWidth( lay ) / 2 ) + std::max( 0, tolNm ) );
    return sh && sh->Collide( &vc, 0 );
}

static bool pointTouchesTrack( const VECTOR2I& pt, PCB_LAYER_ID lay, const PCB_TRACK* tr, int tolNm )
{
    if( !tr || tr->GetLayer() != lay )
        return false;
    auto sh = trackEffectiveShape( tr );
    SHAPE_CIRCLE probe( pt, std::max( 0, tolNm ) );
    return sh && sh->Collide( &probe, 0 );
}

static nlohmann::json resolvedEndpointJson( BOARD* board, const std::string& requested,
                                            const std::string& kind, const VECTOR2I& pos,
                                            PCB_LAYER_ID lay )
{
    nlohmann::json j = nlohmann::json::object();
    j["requested"] = requested;
    j["kind"] = kind;
    j["pos"] = { std::round( (double) pos.x / 1e3 ) / 1e3, std::round( (double) pos.y / 1e3 ) / 1e3 };
    j["layer"] = ( board && IsCopperLayer( lay ) ) ? board->GetLayerName( lay ).ToStdString( wxConvUTF8 ) : "";
    return j;
}

static void emitPnsFailureJson( BOARD* board, PNS_KICAD_IFACE& iface, PNS::ROUTER& router,
                                const char* stage, int stepIdx, const VECTOR2I& at,
                                int pnsLayer, const std::unordered_set<int>& allowedNets,
                                bool shove, const std::string& detail = "",
                                const std::vector<VECTOR2I>& extraScanPts = {},
                                const nlohmann::json& extraMeta = nlohmann::json() )
{
    nlohmann::json out = nlohmann::json::object();
    out["stage"] = stage;
    if( stepIdx >= 0 ) out["step"] = stepIdx;
    out["at"] = { std::round( (double) at.x / 1e3 ) / 1e3, std::round( (double) at.y / 1e3 ) / 1e3 };

    // On mid-route / arrival / connect failures, inspect where the PNS placer head actually stopped
    // rather than only scanning around the final target endpoint!
    VECTOR2I scanAt = at;
    if( router.Placer() && stage
        && ( std::strcmp( stage, "step" ) == 0 || std::strcmp( stage, "arrive" ) == 0
             || std::strcmp( stage, "connect" ) == 0 ) )
    {
        const VECTOR2I head = router.Placer()->CurrentEnd();
        if( head.x != 0 || head.y != 0 )
        {
            out["headAt"] = { std::round( (double) head.x / 1e3 ) / 1e3,
                              std::round( (double) head.y / 1e3 ) / 1e3 };
            if( ( head - at ).EuclideanNorm() > 50000.0 )
                scanAt = head;
        }
    }

    PCB_LAYER_ID bl = iface.GetBoardLayerFromPNSLayer( pnsLayer );
    out["layer"] = ( bl != UNDEFINED_LAYER ) ? board->GetLayerName( bl ).ToStdString( wxConvUTF8 ) : "unknown";
    out["shove"] = shove;
    const std::string reason = router.FailureReason().ToStdString( wxConvUTF8 );
    if( !reason.empty() ) out["reason"] = reason;
    if( !detail.empty() ) out["detail"] = detail;
    if( extraMeta.is_object() )
    {
        for( auto it = extraMeta.begin(); it != extraMeta.end(); ++it )
            out[it.key()] = it.value();
    }

    struct Hit { double distMm; std::string net; std::string kind; std::string layer; std::string uuid; bool locked; double x; double y; };
    const bool isArrive = ( stage && std::strcmp( stage, "arrive" ) == 0 );
    // A through-via spans every copper layer, so on switch_layer failures inspect ALL copper layers!
    const bool anyLayer = ( stage && std::strcmp( stage, "switch_layer" ) == 0 );

    auto collectHits = [&]( const std::vector<VECTOR2I>& scanPts, double searchR ) -> std::vector<Hit> {
        std::vector<Hit> hits;
        auto maybeAddDist = [&]( BOARD_CONNECTED_ITEM* item, const VECTOR2I& pos, double d, const char* kind, const std::string& itemLayer, bool sameLayer ) {
            if( !item || !sameLayer ) return;
            if( allowedNets.count( item->GetNetCode() ) ) return;
            if( d > searchR ) return;
            hits.push_back( {
                std::round( std::max( 0.0, d ) / 1e3 ) / 1e3,
                item->GetNetname().ToStdString( wxConvUTF8 ),
                kind,
                itemLayer,
                item->m_Uuid.AsString().ToStdString( wxConvUTF8 ),
                item->IsLocked(),
                std::round( (double) pos.x / 1e3 ) / 1e3,
                std::round( (double) pos.y / 1e3 ) / 1e3
            } );
        };
        for( PCB_TRACK* tr : board->Tracks() )
        {
            if( tr->Type() == PCB_VIA_T )
            {
                double bestD = 1e18;
                const double rVia = 0.5 * (double) static_cast<PCB_VIA*>( tr )->GetWidth( F_Cu );
                for( const VECTOR2I& sp : scanPts )
                    bestD = std::min( bestD, std::max( 0.0, ( tr->GetPosition() - sp ).EuclideanNorm() - rVia ) );
                maybeAddDist( tr, tr->GetPosition(), bestD, "via", "*", true );
            }
            else if( tr->Type() == PCB_TRACE_T )
            {
                if( !anyLayer && bl != UNDEFINED_LAYER && tr->GetLayer() != bl ) continue;
                SEG seg( tr->GetStart(), tr->GetEnd() );
                double bestD = 1e18;
                VECTOR2I bestNear = tr->GetStart();
                const double rTr = 0.5 * (double) tr->GetWidth();
                for( const VECTOR2I& sp : scanPts )
                {
                    VECTOR2I near = seg.NearestPoint( sp );
                    double d = std::max( 0.0, ( near - sp ).EuclideanNorm() - rTr );
                    if( d < bestD ) { bestD = d; bestNear = near; }
                }
                maybeAddDist( tr, bestNear, bestD, "track", board->GetLayerName( tr->GetLayer() ).ToStdString( wxConvUTF8 ), true );
            }
            else if( tr->Type() == PCB_ARC_T )
            {
                if( !anyLayer && bl != UNDEFINED_LAYER && tr->GetLayer() != bl ) continue;
                auto* arc = static_cast<PCB_ARC*>( tr );
                VECTOR2I pts[3] = { arc->GetStart(), arc->GetMid(), arc->GetEnd() };
                VECTOR2I bestP = pts[0];
                double bestD = 1e18;
                for( const VECTOR2I& sp : scanPts )
                {
                    for( const VECTOR2I& p : pts )
                    {
                        double dd = ( p - sp ).EuclideanNorm();
                        if( dd < bestD ) { bestD = dd; bestP = p; }
                    }
                }
                maybeAddDist( tr, bestP, std::max( 0.0, bestD - 0.5 * (double) tr->GetWidth() ), "arc",
                              board->GetLayerName( tr->GetLayer() ).ToStdString( wxConvUTF8 ), true );
            }
        }
        for( FOOTPRINT* fp : board->Footprints() )
        {
            for( PAD* pad : fp->Pads() )
            {
                bool onL = anyLayer || ( bl == UNDEFINED_LAYER ) || pad->IsOnLayer( bl );
                if( !onL ) continue;
                // Measure to pad bounding box edge, not just center, so large pads are never missed!
                const BOX2I bb = pad->GetBoundingBox();
                double bestD = 1e18;
                for( const VECTOR2I& sp : scanPts )
                {
                    const double dx = std::max( 0.0, std::max( (double) ( bb.GetLeft() - sp.x ),
                                                               (double) ( sp.x - bb.GetRight() ) ) );
                    const double dy = std::max( 0.0, std::max( (double) ( bb.GetTop() - sp.y ),
                                                               (double) ( sp.y - bb.GetBottom() ) ) );
                    bestD = std::min( bestD, std::hypot( dx, dy ) );
                }
                std::string pLayer = pad->IsOnLayer( F_Cu ) ? ( pad->IsOnLayer( B_Cu ) ? "*" : "F.Cu" )
                                                            : ( pad->IsOnLayer( B_Cu ) ? "B.Cu" : "inner" );
                maybeAddDist( pad, pad->GetPosition(), bestD, "pad", pLayer, true );
            }
        }
        return hits;
    };

    std::vector<VECTOR2I> scanPts = { scanAt };
    if( isArrive )
    {
        if( ( at - scanAt ).EuclideanNorm() > 50000.0 )
            scanPts.push_back( at );
        for( const VECTOR2I& ep : extraScanPts )
            scanPts.push_back( ep );
    }
    bool usedProximityFallback = isArrive;
    std::vector<Hit> hits = collectHits( scanPts, isArrive ? 2.5e6 : 1.2e6 );
    if( hits.empty() && !isArrive )
    {
        usedProximityFallback = true;
        if( ( at - scanAt ).EuclideanNorm() > 50000.0 )
            scanPts.push_back( at );
        for( const VECTOR2I& ep : extraScanPts )
            scanPts.push_back( ep );
        hits = collectHits( scanPts, 2.5e6 );
    }
    std::sort( hits.begin(), hits.end(), []( const Hit& a, const Hit& b ) { return a.distMm < b.distMm; } );
    nlohmann::json cols = nlohmann::json::array();
    std::unordered_set<std::string> seenKey;
    for( const Hit& h : hits )
    {
        std::string key = h.net + ":" + h.kind + ":" + h.layer;
        if( !seenKey.insert( key ).second ) continue;
        nlohmann::json cj = {
            { "net", h.net },
            { "kind", h.kind },
            { "layer", h.layer },
            { "uuid", h.uuid },
            { "locked", h.locked },
            { "distMm", h.distMm },
            { "at", { h.x, h.y } },
            { "source", usedProximityFallback ? "proximity_scan" : "head_scan" }
        };
        cols.push_back( cj );
        if( cols.size() >= 6 ) break;
    }
    out["colliderSource"] = usedProximityFallback ? "proximity_scan" : "head_scan";
    out["nearby"] = cols;
    out["colliders"] = cols;
    std::fprintf( stderr, "PNS_FAIL %s\n", out.dump().c_str() );
}

// Delegating PNS::RULE_RESOLVER wrapper allowing ANY two explicit net handles (e.g. series-cap halves
// like Net-(C52-Pad2) + Net-(C53-Pad2) without _P/_N suffixes) to route natively through stock KiCad 10
// PNS::DIFF_PAIR_PLACER with ZERO upstream KiCad edits.
class HEADLESS_DP_RULE_RESOLVER : public PNS::RULE_RESOLVER
{
public:
    PNS::RULE_RESOLVER* base = nullptr;
    PNS::NET_HANDLE overrideP = nullptr;
    PNS::NET_HANDLE overrideN = nullptr;

    int Clearance( const PNS::ITEM* aA, const PNS::ITEM* aB, bool aUseClearanceEpsilon = true ) override
    {
        return base->Clearance( aA, aB, aUseClearanceEpsilon );
    }
    bool HasUserDefinedPhysicalConstraint() override { return base->HasUserDefinedPhysicalConstraint(); }
    PNS::NET_HANDLE DpCoupledNet( PNS::NET_HANDLE aNet ) override
    {
        if( overrideP && overrideN )
        {
            if( aNet == overrideP ) return overrideN;
            if( aNet == overrideN ) return overrideP;
        }
        return base->DpCoupledNet( aNet );
    }
    int DpNetPolarity( PNS::NET_HANDLE aNet ) override
    {
        if( overrideP && overrideN )
        {
            if( aNet == overrideP ) return 1;
            if( aNet == overrideN ) return -1;
        }
        return base->DpNetPolarity( aNet );
    }
    bool DpNetPair( const PNS::ITEM* aItem, PNS::NET_HANDLE& aNetP, PNS::NET_HANDLE& aNetN ) override
    {
        if( overrideP && overrideN && aItem )
        {
            PNS::NET_HANDLE n = aItem->Net();
            if( n == overrideP || n == overrideN )
            {
                aNetP = overrideP;
                aNetN = overrideN;
                return true;
            }
        }
        return base->DpNetPair( aItem, aNetP, aNetN );
    }
    int NetCode( PNS::NET_HANDLE aNet ) override { return base->NetCode( aNet ); }
    wxString NetName( PNS::NET_HANDLE aNet ) override { return base->NetName( aNet ); }
    bool IsInNetTie( const PNS::ITEM* aA ) override { return base->IsInNetTie( aA ); }
    bool IsNetTieExclusion( const PNS::ITEM* aItem, const VECTOR2I& aCollisionPos, const PNS::ITEM* aCollidingItem ) override
    {
        return base->IsNetTieExclusion( aItem, aCollisionPos, aCollidingItem );
    }
    bool IsDrilledHole( const PNS::ITEM* aItem ) override { return base->IsDrilledHole( aItem ); }
    bool IsNonPlatedSlot( const PNS::ITEM* aItem ) override { return base->IsNonPlatedSlot( aItem ); }
    bool IsKeepout( const PNS::ITEM* aObstacle, const PNS::ITEM* aItem, bool* aEnforce ) override
    {
        return base->IsKeepout( aObstacle, aItem, aEnforce );
    }
    bool QueryConstraint( PNS::CONSTRAINT_TYPE aType, const PNS::ITEM* aItemA, const PNS::ITEM* aItemB,
                          int aLayer, PNS::CONSTRAINT* aConstraint ) override
    {
        return base->QueryConstraint( aType, aItemA, aItemB, aLayer, aConstraint );
    }
    void ClearCacheForItems( std::vector<const PNS::ITEM*>& aItems ) override { base->ClearCacheForItems( aItems ); }
    void ClearCaches() override { base->ClearCaches(); }
    void ClearTemporaryCaches() override { base->ClearTemporaryCaches(); }
    int ClearanceEpsilon() const override { return base->ClearanceEpsilon(); }
    const SHAPE_LINE_CHAIN& HullCache( const PNS::ITEM* aItem, int aClearance, int aWalkaroundThickness, int aLayer ) override
    {
        return base->HullCache( aItem, aClearance, aWalkaroundThickness, aLayer );
    }
};

class HEADLESS_PNS_IFACE : public PNS_KICAD_IFACE
{
public:
    BOARD* targetBoard = nullptr;
    std::unordered_set<int> allowedNets;
    bool allowShove = false;
    HEADLESS_DP_RULE_RESOLVER dpResolver;
    bool useDpResolver = false;
    std::unordered_set<BOARD_ITEM*> addedItems;
    std::unordered_set<BOARD_ITEM*> touchedItems;
    int addedCount = 0;
    int updatedCount = 0;
    int removedCount = 0;
    int collateralCount = 0;
    bool refused = false;

    PNS::RULE_RESOLVER* GetRuleResolver() override
    {
        PNS::RULE_RESOLVER* base = PNS_KICAD_IFACE::GetRuleResolver();
        if( useDpResolver && base )
        {
            dpResolver.base = base;
            return &dpResolver;
        }
        return base;
    }

    void EraseView() override {}
    void HideItem( PNS::ITEM* ) override {}
    void DisplayItem( const PNS::ITEM*, int, bool, int ) override {}
    void DisplayPathLine( const SHAPE_LINE_CHAIN&, int ) override {}
    void DisplayRatline( const SHAPE_LINE_CHAIN&, PNS::NET_HANDLE ) override {}
    bool IsAnyLayerVisible( const PNS_LAYER_RANGE& ) const override { return true; }
    bool IsItemVisible( const PNS::ITEM* ) const override { return true; }
    EDA_UNITS GetUnits() const override { return EDA_UNITS::MM; }
    void UpdateNet( PNS::NET_HANDLE ) override {}
    void Commit() override {}

    bool isPermitted( BOARD_ITEM* parent, int netCode ) const
    {
        if( parent && addedItems.count( parent ) )
            return true;
        if( allowedNets.count( netCode ) )
            return true;
        if( allowShove && parent && !parent->IsLocked() )
            return true;
        return false;
    }

    void AddItem( PNS::ITEM* candidate ) override
    {
        if( !candidate || !targetBoard )
            return;
        BOARD_CONNECTED_ITEM* item = createBoardItem( candidate );
        if( !item )
            return; // Match stock PNS_KICAD_IFACE::AddItem (some internal markers/zero-len items return nullptr)
        const int netCode = item->GetNetCode();
        if( !allowedNets.count( netCode ) && !allowShove )
        {
            delete item;
            std::fprintf( stderr, "REFUSED AddItem net=%d\n", netCode );
            refused = true;
            return;
        }
        if( !allowedNets.count( netCode ) )
            collateralCount++;
        candidate->SetParent( item );
        targetBoard->Add( item );
        addedItems.insert( item );
        touchedItems.insert( item );
        addedCount++;
    }

    void UpdateItem( PNS::ITEM* aItem ) override
    {
        BOARD_ITEM* parent = aItem ? aItem->Parent() : nullptr;
        if( !parent )
            return;
        const int netCode = static_cast<BOARD_CONNECTED_ITEM*>( parent )->GetNetCode();
        if( !isPermitted( parent, netCode ) )
        {
            std::fprintf( stderr, "REFUSED UpdateItem net=%d\n", netCode );
            refused = true;
            return;
        }
        if( !allowedNets.count( netCode ) )
            collateralCount++;
        // Update BOARD_ITEM geometry directly (avoid PNS_KICAD_IFACE::modifyBoardItem which dereferences null m_commit in headless mode!).
        // CRITICAL: PNS layers are 0..N-1 copper indices (NOT PCB_LAYER_ID values: B_Cu=2, In1_Cu=4, In2_Cu=6!).
        // ALWAYS convert via GetBoardLayerFromPNSLayer(), handle PCB_ARC explicitly, and refuse unknown items!
        if( aItem->Kind() == PNS::ITEM::SEGMENT_T )
        {
            const auto* seg = static_cast<const PNS::SEGMENT*>( aItem );
            const PCB_LAYER_ID bl = GetBoardLayerFromPNSLayer( seg->Layer() );
            auto* tr = dynamic_cast<PCB_TRACK*>( parent );
            if( !tr || bl == UNDEFINED_LAYER )
            {
                std::fprintf( stderr, "REFUSED UpdateItem invalid segment/layer pnsLayer=%d\n", seg->Layer() );
                refused = true;
                return;
            }
            tr->SetStart( seg->Seg().A );
            tr->SetEnd( seg->Seg().B );
            tr->SetWidth( seg->Width() );
            tr->SetLayer( bl );
            updatedCount++;
        }
        else if( aItem->Kind() == PNS::ITEM::ARC_T )
        {
            const auto* arc = static_cast<const PNS::ARC*>( aItem );
            const PCB_LAYER_ID bl = GetBoardLayerFromPNSLayer( arc->Layer() );
            auto* arcBoard = dynamic_cast<PCB_ARC*>( parent );
            const auto* arcShape = static_cast<const SHAPE_ARC*>( arc->Shape( -1 ) );
            if( !arcBoard || !arcShape || bl == UNDEFINED_LAYER )
            {
                std::fprintf( stderr, "REFUSED UpdateItem invalid arc/layer pnsLayer=%d\n", arc->Layer() );
                refused = true;
                return;
            }
            arcBoard->SetStart( VECTOR2I( arcShape->GetP0() ) );
            arcBoard->SetEnd( VECTOR2I( arcShape->GetP1() ) );
            arcBoard->SetMid( VECTOR2I( arcShape->GetArcMid() ) );
            arcBoard->SetWidth( arc->Width() );
            arcBoard->SetLayer( bl );
            updatedCount++;
        }
        else if( aItem->Kind() == PNS::ITEM::VIA_T )
        {
            const auto* via = static_cast<const PNS::VIA*>( aItem );
            auto* pv = dynamic_cast<PCB_VIA*>( parent );
            if( !pv )
            {
                std::fprintf( stderr, "REFUSED UpdateItem invalid via parent\n" );
                refused = true;
                return;
            }
            pv->SetPosition( via->Pos() );
            pv->SetWidth( PADSTACK::ALL_LAYERS, via->Diameter( 0 ) );
            pv->SetDrill( via->Drill() );
            updatedCount++;
        }
        else
        {
            std::fprintf( stderr, "REFUSED UpdateItem unsupported kind=%d\n", (int) aItem->Kind() );
            refused = true;
            return;
        }
        touchedItems.insert( parent );
    }

    void RemoveItem( PNS::ITEM* aItem ) override
    {
        BOARD_ITEM* parent = aItem ? aItem->Parent() : nullptr;
        if( !parent || !targetBoard )
            return;
        const int netCode = static_cast<BOARD_CONNECTED_ITEM*>( parent )->GetNetCode();
        if( !isPermitted( parent, netCode ) )
        {
            std::fprintf( stderr, "REFUSED RemoveItem net=%d\n", netCode );
            refused = true;
            return;
        }
        if( !allowedNets.count( netCode ) )
            collateralCount++;
        targetBoard->Remove( parent );
        addedItems.erase( parent );
        touchedItems.erase( parent );
        removedCount++;
    }
};

struct LockGuard
{
    std::vector<std::pair<PCB_TRACK*, bool>> saved;
    void lockOthers( BOARD* board, const std::unordered_set<int>& allowedNets,
                     const std::unordered_set<std::string>& extraLocked, bool lockAllOthers )
    {
        for( PCB_TRACK* tr : board->Tracks() )
        {
            const int code = tr->GetNetCode();
            const std::string name = tr->GetNetname().ToStdString( wxConvUTF8 );
            if( allowedNets.count( code ) )
                continue;
            if( lockAllOthers || extraLocked.count( name ) )
            {
                saved.emplace_back( tr, tr->IsLocked() );
                tr->SetLocked( true );
            }
        }
    }
    void restore()
    {
        for( auto& kv : saved )
            kv.first->SetLocked( kv.second );
        saved.clear();
    }
    ~LockGuard() { restore(); }
};

static void emitPnsResult( bool committed, int exitCode, const std::string& reason, const std::string& anchor = "" )
{
    nlohmann::json resLog = { { "committed", committed }, { "exit", exitCode } };
    if( !reason.empty() ) resLog["reason"] = reason;
    if( !anchor.empty() ) resLog["anchor"] = anchor;
    std::fprintf( stderr, "PNS_RESULT: %s\n", resLog.dump().c_str() );
}

static bool saveBoardSafe( const char* output, BOARD* board )
{
    try
    {
        PCB_IO_MGR::Save( PCB_IO_MGR::KICAD_SEXP, wxString::FromUTF8( output ), board );
        return true;
    }
    catch( const std::exception& ex )
    {
        std::fprintf( stderr, "PCB_IO_MGR::Save failed for %s: %s\n", output ? output : "<null>", ex.what() );
    }
    catch( ... )
    {
        std::fprintf( stderr, "PCB_IO_MGR::Save failed for %s: unknown error\n", output ? output : "<null>" );
    }
    emitPnsResult( false, 5, "save_failed" );
    return false;
}

static int headlessPairProbe( BOARD* board, const char* netName, const char* output, const char* configFile )
{
    nlohmann::json plan = { { "reverse", false }, { "steps", nlohmann::json::array() } };
    if( configFile )
    {
        std::ifstream input( configFile );
        input >> plan;
        if( !plan.contains( "steps" ) )
            plan["steps"] = nlohmann::json::array();
        if( !plan.at( "steps" ).is_array() || plan.at( "steps" ).size() > 64 )
        {
            std::fprintf( stderr, "INVALID_INPUT: steps must be an array of at most 64 waypoints\n" );
            emitPnsResult( false, 4, "invalid_input" );
            return 4;
        }
    }

    const auto padKey = []( const PAD* pad ) {
        return ( pad->GetParentFootprint()->GetReference() + "." + pad->GetNumber() ).ToStdString( wxConvUTF8 );
    };

    std::vector<PAD*> allPads;
    for( FOOTPRINT* fp : board->Footprints() )
        for( PAD* pad : fp->Pads() )
            if( pad->GetNetname() == wxString::FromUTF8( netName ) )
                allPads.push_back( pad );
    if( allPads.size() < 2 )
    {
        std::fprintf( stderr, "INVALID_ENDPOINT: net %s has fewer than 2 pads (%zu)\n", netName, allPads.size() );
        emitPnsResult( false, 4, "invalid_endpoint" );
        return 4;
    }

    std::vector<PAD*> pads;
    if( plan.contains( "startPad" ) && plan.contains( "endPad" ) )
    {
        const std::string sKey = plan.at( "startPad" ).get<std::string>();
        const std::string eKey = plan.at( "endPad" ).get<std::string>();
        PAD *sPad = nullptr, *ePad = nullptr;
        for( PAD* p : allPads )
        {
            if( padKey( p ) == sKey ) sPad = p;
            if( padKey( p ) == eKey ) ePad = p;
        }
        if( !sPad || !ePad || sPad == ePad )
        {
            std::fprintf( stderr, "INVALID_ENDPOINT: startPad=%s (%s) endPad=%s (%s) on net %s\n",
                          sKey.c_str(), sPad ? "ok" : "not_found", eKey.c_str(), ePad ? "ok" : "not_found", netName );
            emitPnsResult( false, 4, "invalid_endpoint" );
            return 4;
        }
        pads = { sPad, ePad };
    }
    else
    {
        if( allPads.size() != 2 )
        {
            std::fprintf( stderr, "INVALID_ENDPOINT: net %s has %zu pads; pass explicit startPad and endPad\n",
                          netName, allPads.size() );
            emitPnsResult( false, 4, "invalid_endpoint" );
            return 4;
        }
        pads = allPads;
        if( plan.value( "reverse", false ) )
            std::reverse( pads.begin(), pads.end() );
    }

    int netP = 0, netN = 0;
    NETINFO_ITEM* netInfoP = nullptr;
    NETINFO_ITEM* netInfoN = nullptr;
    bool customPair = false;
    if( plan.contains( "mateNet" ) && !plan.at( "mateNet" ).get<std::string>().empty() )
    {
        netInfoP = pads.front()->GetNet();
        netInfoN = board->FindNet( wxString::FromUTF8( plan.at( "mateNet" ).get<std::string>() ) );
        if( !netInfoP || !netInfoN || netInfoP == netInfoN )
        {
            std::fprintf( stderr, "INVALID_ENDPOINT: mateNet %s not found or equals %s\n",
                          plan.at( "mateNet" ).get<std::string>().c_str(), netName );
            emitPnsResult( false, 4, "invalid_endpoint" );
            return 4;
        }
        netP = netInfoP->GetNetCode();
        netN = netInfoN->GetNetCode();
        // Only enable custom rule resolver when KiCad's native suffix matcher doesn't recognize the pair
        int autoP = 0, autoN = 0;
        if( !DRC_ENGINE::IsNetADiffPair( board, netInfoP, autoP, autoN )
            || ( autoP != netP && autoN != netP ) || ( autoP != netN && autoN != netN ) )
        {
            customPair = true;
        }
    }
    else
    {
        if( !DRC_ENGINE::IsNetADiffPair( board, pads.front()->GetNet(), netP, netN ) )
        {
            std::fprintf( stderr, "INVALID_ENDPOINT: net %s is not a diff pair and no mateNet was supplied\n", netName );
            emitPnsResult( false, 4, "invalid_endpoint" );
            return 4;
        }
    }

    int mateCode = ( pads.front()->GetNetCode() == netP ) ? netN : netP;
    std::vector<PAD*> matePads;
    for( FOOTPRINT* fp : board->Footprints() )
        for( PAD* pad : fp->Pads() )
            if( pad->GetNetCode() == mateCode )
                matePads.push_back( pad );
    if( matePads.size() < 2 )
    {
        std::fprintf( stderr, "INVALID_ENDPOINT: mate net has fewer than 2 pads (%zu)\n", matePads.size() );
        emitPnsResult( false, 4, "invalid_endpoint" );
        return 4;
    }

    // Honor explicit mateStartPad / mateEndPad when provided (fail closed if invalid); otherwise nearest mate pads.
    auto findMatePad = [&]( const std::string& key ) -> PAD* {
        for( PAD* mp : matePads )
            if( padKey( mp ) == key ) return mp;
        return nullptr;
    };
    auto nearestMate = [&]( const VECTOR2I& refPt, PAD* exclude ) -> PAD* {
        PAD* best = nullptr;
        double bestD = 1e18;
        for( PAD* mp : matePads )
        {
            if( mp == exclude ) continue;
            double d = ( mp->GetPosition() - refPt ).EuclideanNorm();
            if( d < bestD ) { bestD = d; best = mp; }
        }
        return best;
    };
    PAD* mateStartPad = nullptr;
    PAD* mateEndPad = nullptr;
    if( plan.contains( "mateStartPad" ) && !plan.at( "mateStartPad" ).get<std::string>().empty() )
    {
        mateStartPad = findMatePad( plan.at( "mateStartPad" ).get<std::string>() );
        if( !mateStartPad )
        {
            std::fprintf( stderr, "INVALID_ENDPOINT: Invalid mateStartPad: %s\n", plan.at( "mateStartPad" ).get<std::string>().c_str() );
            emitPnsResult( false, 4, "invalid_endpoint" );
            return 4;
        }
    }
    if( plan.contains( "mateEndPad" ) && !plan.at( "mateEndPad" ).get<std::string>().empty() )
    {
        mateEndPad = findMatePad( plan.at( "mateEndPad" ).get<std::string>() );
        if( !mateEndPad )
        {
            std::fprintf( stderr, "INVALID_ENDPOINT: Invalid mateEndPad: %s\n", plan.at( "mateEndPad" ).get<std::string>().c_str() );
            emitPnsResult( false, 4, "invalid_endpoint" );
            return 4;
        }
    }
    if( !mateStartPad ) mateStartPad = nearestMate( pads[0]->GetPosition(), mateEndPad );
    if( !mateEndPad ) mateEndPad = nearestMate( pads[1]->GetPosition(), mateStartPad );
    if( !mateStartPad || !mateEndPad || mateStartPad == mateEndPad )
    {
        std::fprintf( stderr, "INVALID_ENDPOINT: could not resolve two distinct mate pads\n" );
        emitPnsResult( false, 4, "invalid_endpoint" );
        return 4;
    }

    const bool shove = plan.value( "shove", false );
    std::unordered_set<std::string> lockedNets;
    if( plan.contains( "lockedNets" ) && plan["lockedNets"].is_array() )
        for( const auto& ln : plan["lockedNets"] )
            lockedNets.insert( ln.get<std::string>() );

    HEADLESS_PNS_IFACE iface;
    iface.targetBoard = board;
    iface.allowedNets = { netP, netN };
    iface.allowShove = shove;
    if( customPair )
    {
        iface.dpResolver.overrideP = netInfoP;
        iface.dpResolver.overrideN = netInfoN;
        iface.useDpResolver = true;
    }

    LockGuard lockGuard;
    lockGuard.lockOthers( board, iface.allowedNets, lockedNets, !shove );

    PNS::ROUTING_SETTINGS settings( nullptr, "" );
    settings.SetMode( shove ? PNS::RM_Shove : PNS::RM_Walkaround );
    settings.SetFixAllSegments( true );
    settings.SetAllowDRCViolations( false );
    settings.SetOptimizerEffort( PNS::OE_MEDIUM );

    PNS::ROUTER router;
    iface.SetBoard( board );
    router.SetInterface( &iface );
    router.LoadSettings( &settings );
    router.SetMode( PNS::PNS_MODE_ROUTE_DIFF_PAIR );
    router.SyncWorld();
    if( customPair )
        router.GetWorld()->SetRuleResolver( iface.GetRuleResolver() );

    // Resolve a pad to its dangling fanout-track tip (if already fanned out) so KiCad's
    // DIFF_PAIR_PLACER::FindDpPrimitivePair can launch from and land on BGA/QFN fanout exits!
    struct DpEndpoint
    {
        PNS::ITEM*   item = nullptr;
        BOARD_ITEM*  boardParent = nullptr;
        std::vector<BOARD_ITEM*> stubItems;
        VECTOR2I     pos;
        PCB_LAYER_ID layer = F_Cu;
        bool         isFanTip = false;
        bool         hasVia = false;
        std::string  kind = "pad";
    };
    auto resolveDpEndpoint = [&]( PAD* pad ) -> DpEndpoint {
        DpEndpoint out;
        out.item = router.GetWorld()->FindItemByParent( pad );
        out.boardParent = pad;
        out.pos = pad->GetPosition();
        out.layer = pad->IsOnLayer( F_Cu ) ? F_Cu : B_Cu;
        out.kind = "pad";
        const int nc = pad->GetNetCode();
        std::vector<PCB_TRACK*> netTracks;
        std::vector<PCB_VIA*>   netVias;
        for( PCB_TRACK* tr : board->Tracks() )
        {
            if( tr->GetNetCode() != nc )
                continue;
            if( tr->Type() == PCB_VIA_T )
                netVias.push_back( static_cast<PCB_VIA*>( tr ) );
            else if( tr->Type() == PCB_TRACE_T || tr->Type() == PCB_ARC_T )
                netTracks.push_back( tr );
        }

        // Exact layer-specific copper contact (0 nm) so a 10 um air gap can NEVER substitute a
        // disconnected via/stub for a named pad (Astra D1-fix3 Critical #1); nearTolNm is used ONLY
        // to deduplicate coincident tip coordinates.
        constexpr int contactTolNm = 0;
        constexpr int nearTolNm = 15000; // 0.015 mm
        auto nearPt = [&]( const VECTOR2I& p1, const VECTOR2I& p2 ) {
            return ( p1 - p2 ).EuclideanNorm() <= (double) nearTolNm;
        };

        std::vector<PCB_VIA*> padVias;
        for( PCB_VIA* v : netVias )
            if( padShapeTouchesVia( pad, v, contactTolNm ) )
                padVias.push_back( v );

        auto touchesOtherVia = [&]( const PCB_VIA* v ) -> bool {
            for( FOOTPRINT* fp : board->Footprints() )
                for( PAD* other : fp->Pads() )
                    if( other != pad && other->GetNetCode() == nc && padShapeTouchesVia( other, v, contactTolNm ) )
                        return true;
            return false;
        };

        auto bindPurePadVia = [&]() {
            PCB_VIA* bestVia = nullptr;
            double bestD = 1e18;
            for( PCB_VIA* v : padVias )
            {
                if( touchesOtherVia( v ) )
                    continue;
                double d = ( v->GetPosition() - pad->GetPosition() ).EuclideanNorm();
                if( d < bestD )
                {
                    bestD = d;
                    bestVia = v;
                }
            }
            if( bestVia )
            {
                if( PNS::ITEM* viaItem = router.GetWorld()->FindItemByParent( bestVia ) )
                {
                    out.item = viaItem;
                    out.boardParent = bestVia;
                    out.stubItems.clear();
                    out.stubItems.push_back( bestVia );
                    out.pos = bestVia->GetPosition();
                    out.hasVia = true;
                    out.kind = "via";
                }
            }
        };

        if( netTracks.empty() )
        {
            bindPurePadVia();
            return out;
        }

        // BFS from pad along same-net tracks & vias using layer-specific effective copper shapes (0 nm contact)
        std::vector<bool> vis( netTracks.size(), false );
        std::vector<size_t> q;
        std::vector<PCB_VIA*> qVias = padVias;
        auto recordVia = [&]( PCB_VIA* v ) {
            if( std::find( qVias.begin(), qVias.end(), v ) == qVias.end() )
                qVias.push_back( v );
        };

        for( size_t i = 0; i < netTracks.size(); i++ )
        {
            PCB_TRACK* tr = netTracks[i];
            bool hit = padShapeTouchesTrack( pad, tr, contactTolNm );
            if( !hit )
            {
                for( PCB_VIA* v : padVias )
                {
                    if( viaTouchesTrack( v, tr, contactTolNm ) )
                    {
                        hit = true;
                        break;
                    }
                }
            }
            if( hit )
            {
                vis[i] = true;
                q.push_back( i );
            }
        }
        for( size_t qi = 0; qi < q.size(); qi++ )
        {
            PCB_TRACK* cur = netTracks[q[qi]];
            std::vector<PCB_VIA*> curVias;
            for( PCB_VIA* v : netVias )
            {
                if( viaTouchesTrack( v, cur, contactTolNm ) )
                {
                    curVias.push_back( v );
                    recordVia( v );
                }
            }
            for( size_t j = 0; j < netTracks.size(); j++ )
            {
                if( vis[j] ) continue;
                PCB_TRACK* cand = netTracks[j];
                bool connected = tracksTouch( cur, cand, contactTolNm );
                if( !connected )
                {
                    for( PCB_VIA* v : curVias )
                        if( viaTouchesTrack( v, cand, contactTolNm ) ) { connected = true; break; }
                }
                if( connected )
                {
                    vis[j] = true;
                    q.push_back( j );
                }
            }
        }
        if( q.empty() )
        {
            bindPurePadVia();
            return out;
        }

        // Guard (Commit D1): only follow pure single-pad fanout stubs — NEVER hijack already-routed
        // multi-pad chains (checked against layer-specific effective pad copper shapes, 0 nm contact!).
        // On a VIPPO pad with a pure pad-only via, preserve `bindPurePadVia()` so PNS still knows
        // the bare pad has a via without following the multi-pad track.
        for( FOOTPRINT* fp : board->Footprints() )
        {
            for( PAD* other : fp->Pads() )
            {
                if( other == pad || other->GetNetCode() != nc )
                    continue;
                for( size_t idx : q )
                {
                    if( padShapeTouchesTrack( other, netTracks[idx], contactTolNm ) )
                    {
                        bindPurePadVia();
                        return out;
                    }
                }
                for( PCB_VIA* v : qVias )
                {
                    if( padShapeTouchesVia( other, v, contactTolNm ) )
                    {
                        bindPurePadVia();
                        return out;
                    }
                }
            }
        }

        // Collect unique dangling free tips outside pad's effective copper shape; only substitute when unique (size == 1)!
        struct TipCand
        {
            VECTOR2I pos;
            PCB_LAYER_ID layer;
            PCB_TRACK* track;
            PCB_VIA* via;
        };
        std::vector<TipCand> tips;
        for( size_t idx : q )
        {
            PCB_TRACK* tr = netTracks[idx];
            VECTOR2I pts[2] = { tr->GetStart(), tr->GetEnd() };
            for( const VECTOR2I& ep : pts )
            {
                if( padShapeTouchesPoint( pad, tr->GetLayer(), ep, contactTolNm ) )
                    continue;
                bool onPadVia = false;
                for( PCB_VIA* pv : padVias )
                    if( nearPt( ep, pv->GetPosition() ) ) { onPadVia = true; break; }
                if( onPadVia )
                    continue;
                std::vector<PCB_VIA*> epVias;
                for( PCB_VIA* v : netVias )
                    if( v->IsOnLayer( tr->GetLayer() )
                        && ( ep - v->GetPosition() ).EuclideanNorm() <= (double) ( v->GetWidth( tr->GetLayer() ) / 2 ) )
                        epVias.push_back( v );
                int deg = 0;
                for( size_t j : q )
                {
                    if( j == idx ) continue;
                    PCB_TRACK* o = netTracks[j];
                    if( pointTouchesTrack( ep, tr->GetLayer(), o, contactTolNm ) )
                    {
                        deg++;
                        continue;
                    }
                    for( PCB_VIA* v : epVias )
                    {
                        if( viaTouchesTrack( v, o, contactTolNm ) )
                        {
                            deg++;
                            break;
                        }
                    }
                }
                if( deg == 0 )
                {
                    bool dup = false;
                    for( const TipCand& tc : tips )
                    {
                        if( !nearPt( ep, tc.pos ) ) continue;
                        if( tc.layer == tr->GetLayer() ) { dup = true; break; }
                        for( PCB_VIA* v : netVias )
                        {
                            if( v->IsOnLayer( tc.layer ) && v->IsOnLayer( tr->GetLayer() )
                                && ( ep - v->GetPosition() ).EuclideanNorm()
                                       <= (double) ( std::max( v->GetWidth( tc.layer ), v->GetWidth( tr->GetLayer() ) ) / 2 ) )
                            {
                                dup = true;
                                break;
                            }
                        }
                        if( dup ) break;
                    }
                    if( !dup )
                    {
                        PCB_VIA* tipVia = nullptr;
                        for( PCB_VIA* v : netVias )
                            if( v->IsOnLayer( tr->GetLayer() ) && nearPt( ep, v->GetPosition() ) ) { tipVia = v; break; }
                        tips.push_back( { ep, tr->GetLayer(), tr, tipVia } );
                    }
                }
            }
        }
        if( tips.size() == 1 )
        {
            const TipCand& tc = tips[0];
            PNS::ITEM* viaItem = tc.via ? router.GetWorld()->FindItemByParent( tc.via ) : nullptr;
            PNS::ITEM* segItem = router.GetWorld()->FindItemByParent( tc.track );
            if( viaItem || segItem )
            {
                out.item = viaItem ? viaItem : segItem;
                out.boardParent = viaItem ? static_cast<BOARD_ITEM*>( tc.via ) : static_cast<BOARD_ITEM*>( tc.track );
                for( size_t idx : q )
                    out.stubItems.push_back( netTracks[idx] );
                for( PCB_VIA* v : qVias )
                    out.stubItems.push_back( v );
                out.pos = tc.pos;
                out.layer = tc.layer;
                out.isFanTip = true;
                out.hasVia = ( tc.via != nullptr );
                out.kind = viaItem ? "via" : "stub-tip";
            }
        }
        return out;
    };

    const DpEndpoint startEp = resolveDpEndpoint( pads[0] );
    const DpEndpoint endEp = resolveDpEndpoint( pads[1] );
    const DpEndpoint mateStartEp = mateStartPad ? resolveDpEndpoint( mateStartPad ) : DpEndpoint{};
    const DpEndpoint mateEndEp = mateEndPad ? resolveDpEndpoint( mateEndPad ) : DpEndpoint{};
    auto* a = startEp.item;
    auto* b = endEp.item;
    if( !a || !b )
    {
        std::fprintf( stderr, "INVALID_ENDPOINT: PNS world item missing for %s or %s\n",
                      padKey( pads[0] ).c_str(), padKey( pads[1] ).c_str() );
        emitPnsResult( false, 4, "invalid_endpoint" );
        lockGuard.restore();
        return 4;
    }

    const auto from = startEp.pos, to = endEp.pos;

    enum class PadOwnership { MATCH, MISMATCH, NET_TOO_LARGE };
    constexpr size_t kMaxOwnershipNetItems = 512;

    // Check in pre-gathered `netVec` whether `item` belongs exclusively to `expectedPad` (exact pad match
    // for SOLID_T, or 0 nm copper-contact BFS reaching `expectedPad` and NO other same-net pad).
    // Returns NET_TOO_LARGE distinctly when `netVec.size() > 512` (Fable D1-fix3 Important #4 / Astra Minor #1).
    auto pnsItemExclusivelyOnPad = [&]( const std::vector<PNS::ITEM*>& netVec, PNS::ITEM* item, PAD* expectedPad ) -> PadOwnership {
        if( !item || !expectedPad )
            return PadOwnership::MISMATCH;
        if( item->Kind() == PNS::ITEM::SOLID_T )
            return ( item->Parent() == expectedPad ) ? PadOwnership::MATCH : PadOwnership::MISMATCH;
        if( netVec.size() > kMaxOwnershipNetItems )
            return PadOwnership::NET_TOO_LARGE;
        std::vector<bool> vis( netVec.size(), false );
        std::vector<PNS::ITEM*> q;
        q.push_back( item );
        for( size_t i = 0; i < netVec.size(); i++ )
            if( netVec[i] == item ) vis[i] = true;
        bool hitExpected = false;
        bool hitOther = false;
        for( size_t qi = 0; qi < q.size(); qi++ )
        {
            PNS::ITEM* cur = q[qi];
            if( cur->Kind() == PNS::ITEM::SOLID_T )
            {
                if( cur->Parent() == expectedPad ) hitExpected = true;
                else if( cur->Parent() && cur->Parent()->Type() == PCB_PAD_T ) hitOther = true;
            }
            for( size_t j = 0; j < netVec.size(); j++ )
            {
                if( vis[j] ) continue;
                PNS::ITEM* cand = netVec[j];
                if( !cur->Layers().Overlaps( cand->Layers() ) ) continue;
                const int lo = std::max( cur->Layers().Start(), cand->Layers().Start() );
                const int hi = std::min( cur->Layers().End(), cand->Layers().End() );
                bool hit = false;
                for( int lay = lo; lay <= hi; lay++ )
                {
                    const SHAPE* sa = cur->Shape( lay );
                    const SHAPE* sb = cand->Shape( lay );
                    if( sa && sb && sa->Collide( sb, 0 ) )
                    {
                        hit = true;
                        break;
                    }
                }
                if( hit )
                {
                    vis[j] = true;
                    q.push_back( cand );
                }
            }
        }
        return ( hitExpected && !hitOther ) ? PadOwnership::MATCH : PadOwnership::MISMATCH;
    };

    // Resolve a LIVE PNS::ITEM* in `node` via a SINGLE `AllItemsInNet` gather (Astra D1-fix3 Minor #1).
    auto resolveLiveTargetItem = [&]( PNS::NODE* node, PAD* targetPad, const DpEndpoint& origEp ) -> PNS::ITEM* {
        if( !node || !targetPad ) return nullptr;
        PNS::ITEM* rootPad = router.GetWorld() ? router.GetWorld()->FindItemByParent( targetPad ) : nullptr;
        if( !rootPad ) return nullptr;
        std::set<PNS::ITEM*> netItems;
        node->AllItemsInNet( rootPad->Net(), netItems );
        std::vector<PNS::ITEM*> netVec( netItems.begin(), netItems.end() );
        if( origEp.boardParent )
        {
            for( PNS::ITEM* it : netVec )
                if( it->Parent() == origEp.boardParent )
                    return it;
        }
        if( origEp.isFanTip && netVec.size() <= kMaxOwnershipNetItems )
        {
            PNS::ITEM* best = nullptr;
            double bestD = 1e18;
            for( PNS::ITEM* it : netVec )
            {
                if( !it->OfKind( PNS::ITEM::SEGMENT_T | PNS::ITEM::ARC_T | PNS::ITEM::VIA_T ) )
                    continue;
                if( pnsItemExclusivelyOnPad( netVec, it, targetPad ) != PadOwnership::MATCH )
                    continue;
                VECTOR2I anchor = it->Anchor( 0 );
                double d = ( anchor - origEp.pos ).EuclideanNorm();
                if( it->OfKind( PNS::ITEM::SEGMENT_T | PNS::ITEM::ARC_T ) )
                {
                    double d1 = ( it->Anchor( 1 ) - origEp.pos ).EuclideanNorm();
                    if( d1 < d ) d = d1;
                }
                if( d < bestD ) { bestD = d; best = it; }
            }
            if( best ) return best;
        }
        for( PNS::ITEM* it : netVec )
            if( it->Parent() == targetPad )
                return it;
        return nullptr;
    };

    // Verify KiCad's ACTUAL primitive-pair selection via public FindDpPrimitivePair (Astra D1 Critical #1)
    // on the specified routing node so a closer competing mate pad/stub can NEVER silently hijack launch or landing!
    auto verifyActualDpPair = [&]( PNS::NODE* node, const char* role, const VECTOR2I& p, PNS::ITEM* prim,
                                   PAD* expectedMatePad, const DpEndpoint& expectedMateEp,
                                   bool requireFound, nlohmann::json& actualOut,
                                   VECTOR2I* outAnchorP = nullptr, VECTOR2I* outAnchorN = nullptr ) -> bool {
        if( !node || !prim )
        {
            actualOut = { { "ok", false }, { "error", "missing routing node or primary item" } };
            return !requireFound;
        }
        PNS::DP_PRIMITIVE_PAIR dpPair;
        wxString errMsg;
        if( !PNS::DIFF_PAIR_PLACER::FindDpPrimitivePair( node, p, prim, dpPair, &errMsg ) )
        {
            actualOut = { { "ok", false }, { "error", errMsg.ToStdString( wxConvUTF8 ) } };
            return !requireFound;
        }
        // DP_PRIMITIVE_PAIR clones its PNS::ITEM members, so identify primary vs mate by Net()
        // and verify against expectedMatePad via Parent() or exclusive active-node stub connectivity!
        const bool primIsP = ( dpPair.PrimP() && dpPair.PrimP()->Net() == prim->Net() );
        PNS::ITEM* chosenMate = primIsP ? dpPair.PrimN() : dpPair.PrimP();
        const VECTOR2I chosenPrimPos = primIsP ? dpPair.AnchorP() : dpPair.AnchorN();
        const VECTOR2I chosenMatePos = primIsP ? dpPair.AnchorN() : dpPair.AnchorP();
        if( outAnchorP && outAnchorN && dpPair.PrimP() && dpPair.PrimN() )
        {
            const bool kiPMatchesNetP = ( iface.GetNetCode( dpPair.PrimP()->Net() ) == netP );
            *outAnchorP = kiPMatchesNetP ? dpPair.AnchorP() : dpPair.AnchorN();
            *outAnchorN = kiPMatchesNetP ? dpPair.AnchorN() : dpPair.AnchorP();
        }
        std::string chosenMatePad;
        if( chosenMate && chosenMate->Parent() && chosenMate->Parent()->Type() == PCB_PAD_T )
            chosenMatePad = padKey( static_cast<PAD*>( chosenMate->Parent() ) );
        actualOut = {
            { "ok", true },
            { "primaryKind", pnsItemKindName( prim->Kind() ) },
            { "primaryPos", { std::round( (double) chosenPrimPos.x / 1e3 ) / 1e3, std::round( (double) chosenPrimPos.y / 1e3 ) / 1e3 } },
            { "mateKind", chosenMate ? pnsItemKindName( chosenMate->Kind() ) : "none" },
            { "matePad", chosenMatePad },
            { "matePos", { std::round( (double) chosenMatePos.x / 1e3 ) / 1e3, std::round( (double) chosenMatePos.y / 1e3 ) / 1e3 } },
        };
        if( !expectedMatePad )
            return true;
        if( !chosenMate )
        {
            actualOut["mismatch"] = true;
            actualOut["requestedMate"] = padKey( expectedMatePad );
            std::fprintf( stderr, "PNS_MATE_MISMATCH %s: requested mate %s, KiCad FindDpPrimitivePair chose none\n",
                          role, padKey( expectedMatePad ).c_str() );
            return false;
        }
        const BOARD_ITEM* chosenParent = chosenMate->Parent();
        PadOwnership own = PadOwnership::MISMATCH;
        if( chosenMate->Kind() == PNS::ITEM::SOLID_T )
        {
            own = ( chosenParent == expectedMatePad ) ? PadOwnership::MATCH : PadOwnership::MISMATCH;
        }
        else if( chosenParent && ( chosenParent == expectedMatePad || chosenParent == expectedMateEp.boardParent ) )
        {
            // Cheap O(1) direct-identity match BEFORE gathering >512 net items (Commit D1-fix5)
            own = PadOwnership::MATCH;
        }
        else
        {
            std::set<PNS::ITEM*> mateNetItems;
            node->AllItemsInNet( chosenMate->Net(), mateNetItems );
            std::vector<PNS::ITEM*> mateNetVec( mateNetItems.begin(), mateNetItems.end() );
            if( mateNetVec.size() > kMaxOwnershipNetItems )
            {
                own = PadOwnership::NET_TOO_LARGE;
            }
            else
            {
                own = pnsItemExclusivelyOnPad( mateNetVec, chosenMate, expectedMatePad );
            }
        }
        if( own == PadOwnership::NET_TOO_LARGE )
        {
            actualOut["ok"] = false;
            actualOut["netTooLarge"] = true;
            actualOut["requestedMate"] = padKey( expectedMatePad );
            actualOut["error"] = "net exceeds 512-item ownership check limit";
            std::fprintf( stderr,
                          "PNS_NET_TOO_LARGE %s: net exceeds %zu-item ownership check limit for requested mate %s\n",
                          role, kMaxOwnershipNetItems, padKey( expectedMatePad ).c_str() );
            return false;
        }
        if( own != PadOwnership::MATCH )
        {
            actualOut["mismatch"] = true;
            actualOut["requestedMate"] = padKey( expectedMatePad );
            std::fprintf( stderr,
                          "PNS_MATE_MISMATCH %s: requested mate %s, KiCad FindDpPrimitivePair chose %s (%s at %.3f,%.3f)\n",
                          role, padKey( expectedMatePad ).c_str(),
                          pnsItemKindName( chosenMate->Kind() ).c_str(),
                          chosenMatePad.empty() ? "non-pad" : chosenMatePad.c_str(),
                          (double) chosenMatePos.x / 1e6, (double) chosenMatePos.y / 1e6 );
            return false;
        }
        actualOut["verifiedMatePad"] = padKey( expectedMatePad );
        return true;
    };

    nlohmann::json actualStartJson = nlohmann::json::object();
    nlohmann::json actualEndJson = nlohmann::json::object();
    VECTOR2I startAnchorP = ( pads[0]->GetNetCode() == netP ) ? startEp.pos : mateStartEp.pos;
    VECTOR2I startAnchorN = ( pads[0]->GetNetCode() == netP ) ? mateStartEp.pos : startEp.pos;
    const bool startMateOk = verifyActualDpPair( router.GetWorld(), "start", from, a, mateStartPad, mateStartEp, true, actualStartJson, &startAnchorP, &startAnchorN );
    const bool endMateOk = verifyActualDpPair( router.GetWorld(), "end", to, b, mateEndPad, mateEndEp, true, actualEndJson );
    {
        nlohmann::json epLog = nlohmann::json::object();
        epLog["from"] = resolvedEndpointJson( board, padKey( pads[0] ), startEp.kind, startEp.pos, startEp.layer );
        epLog["to"] = resolvedEndpointJson( board, padKey( pads[1] ), endEp.kind, endEp.pos, endEp.layer );
        if( mateStartPad )
            epLog["mateFrom"] = resolvedEndpointJson( board, padKey( mateStartPad ), mateStartEp.kind, mateStartEp.pos, mateStartEp.layer );
        if( mateEndPad )
            epLog["mateTo"] = resolvedEndpointJson( board, padKey( mateEndPad ), mateEndEp.kind, mateEndEp.pos, mateEndEp.layer );
        epLog["actualStart"] = actualStartJson;
        epLog["actualEnd"] = actualEndJson;
        std::fprintf( stderr, "PNS_ENDPOINTS: %s\n", epLog.dump().c_str() );
    }
    if( !startMateOk || !endMateOk )
    {
        const nlohmann::json& badCheck = !startMateOk ? actualStartJson : actualEndJson;
        const bool tooLarge = badCheck.value( "netTooLarge", false );
        const std::string msg = tooLarge
            ? ( "Ownership check refused: mate net exceeds 512-item limit for "
                + ( !startMateOk ? ( mateStartPad ? padKey( mateStartPad ) : padKey( pads[0] ) )
                                 : ( mateEndPad ? padKey( mateEndPad ) : padKey( pads[1] ) ) ) )
            : ( !startMateOk
                ? ( "KiCad FindDpPrimitivePair launch mate mismatch for requested " + ( mateStartPad ? padKey( mateStartPad ) : padKey( pads[0] ) ) )
                : ( "KiCad FindDpPrimitivePair landing mate mismatch for requested " + ( mateEndPad ? padKey( mateEndPad ) : padKey( pads[1] ) ) ) );
        emitPnsFailureJson( board, iface, router, tooLarge ? "net_too_large" : "mate_verify", -1,
                            !startMateOk ? from : to,
                            iface.GetPNSLayerFromBoardLayer( !startMateOk ? startEp.layer : endEp.layer ),
                            iface.allowedNets, shove, msg );
        emitPnsResult( false, 4, tooLarge ? "net_too_large" : "mate_verify" );
        lockGuard.restore();
        return 4;
    }
    PCB_LAYER_ID defaultStart = startEp.layer;
    PCB_LAYER_ID startLayer = defaultStart;
    if( ( !startEp.isFanTip || startEp.hasVia ) && plan.contains( "startLayer" ) )
    {
        bool okL = false;
        const std::string lName = plan.at( "startLayer" ).get<std::string>();
        startLayer = parseCopperLayer( board, lName, okL );
        if( !okL )
        {
            std::fprintf( stderr, "Invalid startLayer: %s\n", lName.c_str() );
            emitPnsResult( false, 4, "invalid_start_layer" );
            return 4;
        }
    }
    const int layer = iface.GetPNSLayerFromBoardLayer( startLayer );

    PNS::SIZES_SETTINGS sizes( router.Sizes() );
    iface.SetStartLayerFromPNS( layer );
    if( !iface.ImportSizes( sizes, a, a->Net(), from ) )
    {
        emitPnsResult( false, 4, "import_sizes_failed" );
        return 4;
    }
    if( plan.contains( "width" ) )
    {
        int w = KiROUND( plan.at( "width" ).get<double>() * 1e6 );
        sizes.SetDiffPairWidth( w );
        sizes.SetTrackWidth( w );
        sizes.SetTrackWidthIsExplicit( true );
    }
    if( plan.contains( "gap" ) )
    {
        int g = KiROUND( plan.at( "gap" ).get<double>() * 1e6 );
        sizes.SetDiffPairGap( g );
        sizes.SetDiffPairViaGap( g );
        sizes.SetDiffPairViaGapSameAsTraceGap( true );
    }
    if( plan.contains( "viaGap" ) )
    {
        int vg = KiROUND( plan.at( "viaGap" ).get<double>() * 1e6 );
        sizes.SetDiffPairViaGap( vg );
        sizes.SetDiffPairViaGapSameAsTraceGap( false );
    }
    if( plan.contains( "viaDiameter" ) )
        sizes.SetViaDiameter( KiROUND( plan.at( "viaDiameter" ).get<double>() * 1e6 ) );
    if( plan.contains( "viaDrill" ) )
        sizes.SetViaDrill( KiROUND( plan.at( "viaDrill" ).get<double>() * 1e6 ) );
    router.UpdateSizes( sizes );

    if( !router.StartRouting( from, a, layer ) )
    {
        emitPnsFailureJson( board, iface, router, "start", -1, from, layer, iface.allowedNets, shove,
                            "No coupled launch at starting pad " + padKey( pads[0] ) );
        std::fprintf( stderr, "No coupled launch at starting pad %s\n", padKey( pads[0] ).c_str() );
        emitPnsResult( false, 1, "start" );
        lockGuard.restore();
        return 1;
    }

    // Track committed pair head coordinates across EVERY Move/FixRoute (Commit B10c):
    // Upstream DIFF_PAIR_PLACER::routeHead() returns stale m_currentTraceOk=true (and leaves
    // m_snapOnTarget=true!) when FitGateways() fails after an earlier waypoint FixRoute(), and
    // tryWalkDp() initializes bestScore=1e14 > 0 returning an empty DIFF_PAIR when all 4 walks fail.
    // Validating router.Placer()->Traces() on EVERY Move against the committed head (startP/N) and
    // requested destination (endP/N) eliminates stale-trace commits cleanly inside the WASM layer.
    VECTOR2I prevHeadP = startAnchorP;
    VECTOR2I prevHeadN = startAnchorN;
    VECTOR2I prevDir{ 0, 0 };
    bool     hasPrevDir = false;
    // When launching from an existing fanout stub tip (not a free via/pad), initialize prevDir from the
    // stub's committed exit heading so computeChamferPivot handles >45 deg first turns cleanly!
    if( startEp.isFanTip && !startEp.hasVia && startEp.boardParent
        && startEp.boardParent->Type() == PCB_TRACE_T )
    {
        auto* stTr = static_cast<PCB_TRACK*>( startEp.boardParent );
        const double dStart = ( stTr->GetStart() - startEp.pos ).EuclideanNorm();
        const double dEnd   = ( stTr->GetEnd()   - startEp.pos ).EuclideanNorm();
        VECTOR2I dir = ( dEnd <= dStart ) ? ( stTr->GetEnd() - stTr->GetStart() )
                                          : ( stTr->GetStart() - stTr->GetEnd() );
        if( dir.EuclideanNorm() > 1000.0 )
        {
            prevDir = dir;
            hasPrevDir = true;
        }
    }
    struct PairTraceCheck
    {
        bool     ok = false;
        VECTOR2I startP, endP, startN, endN;
        VECTOR2I dirP{ 0, 0 };
        bool     hasVias = false;
        double   spanNm = 0.0;
    };
    auto inspectPairTraces = [&]() -> PairTraceCheck {
        PairTraceCheck out;
        if( !router.Placer() )
            return out;
        const PNS::ITEM_SET trs = router.Placer()->Traces();
        const PNS::LINE* lineP = nullptr;
        const PNS::LINE* lineN = nullptr;
        for( const PNS::ITEM* it : trs.CItems() )
        {
            if( !it || it->Kind() != PNS::ITEM::LINE_T )
                continue;
            auto* ln = static_cast<const PNS::LINE*>( it );
            const int lnNet = iface.GetNetCode( ln->Net() );
            if( lnNet == netP ) lineP = ln;
            else if( lnNet == netN ) lineN = ln;
        }
        if( !lineP || !lineN || lineP->SegmentCount() < 1 || lineN->SegmentCount() < 1 )
            return out;
        out.startP  = lineP->CLine().CPoint( 0 );
        out.endP    = lineP->CLine().CLastPoint();
        out.startN  = lineN->CLine().CPoint( 0 );
        out.endN    = lineN->CLine().CLastPoint();
        if( lineP->PointCount() >= 2 )
            out.dirP = lineP->CLine().CLastPoint() - lineP->CLine().CPoint( lineP->PointCount() - 2 );
        out.hasVias = lineP->EndsWithVia() && lineN->EndsWithVia();
        out.spanNm  = ( out.endP - out.endN ).EuclideanNorm();
        // Trace MUST start at the previously committed head (rejects stale m_currentTrace from an earlier FixRoute!)
        constexpr double headStartTolNm = 50000.0; // 0.05 mm
        const bool startsAtHead =
            ( out.startP - prevHeadP ).EuclideanNorm() <= headStartTolNm
            && ( out.startN - prevHeadN ).EuclideanNorm() <= headStartTolNm;
        if( !startsAtHead )
            return out;
        // Both legs must advance away from the previously committed head
        constexpr double minAdvanceNm = 10000.0; // 0.01 mm
        if( ( out.endP - prevHeadP ).EuclideanNorm() < minAdvanceNm
            || ( out.endN - prevHeadN ).EuclideanNorm() < minAdvanceNm )
            return out;
        out.ok = true;
        return out;
    };
    auto pairMidpointReached = [&]( const PairTraceCheck& tr, const VECTOR2I& targetPt, double tolMm ) -> bool {
        const VECTOR2I mid = ( tr.endP + tr.endN ) / 2;
        const double maxTolNm = std::max( tolMm * 1e6, 1.5 * tr.spanNm );
        return ( mid - targetPt ).EuclideanNorm() <= maxTolNm;
    };
    // KiCad's DP_GATEWAYS::FitGateways only builds a 2-segment (entry_dir -> 45 deg turn) elbow from
    // a committed EndingPrimitives() heading, so turning >45 deg between consecutive --through waypoints
    // (e.g. South -> SE -> East) is geometrically impossible in one Move() and ALSO causes rhShoveOnly()
    // to run m_shove on the stale previous trace. Detect >45 deg turns UP FRONT (before any Move!)
    // and insert one clean octilinear 45 deg chamfer pivot toward targetPt.
    auto computeChamferPivot = [&]( const VECTOR2I& targetPt, VECTOR2I& pivotOut, bool requireWideTurn ) -> bool {
        if( !hasPrevDir || prevDir.EuclideanNorm() < 1000.0 )
            return false;
        const VECTOR2I midHead = ( prevHeadP + prevHeadN ) / 2;
        const double dx = (double) ( targetPt.x - midHead.x ) / 1e6;
        const double dy = (double) ( targetPt.y - midHead.y ) / 1e6;
        const double dist = std::hypot( dx, dy );
        if( dist < 1.2 )
            return false;
        static const int dirs[8][2] = { {1,0}, {1,1}, {0,1}, {-1,1}, {-1,0}, {-1,-1}, {0,-1}, {1,-1} };
        const double pdx = (double) prevDir.x;
        const double pdy = (double) prevDir.y;
        const double plen = std::hypot( pdx, pdy );
        int bestIdx = 0;
        double bestDot = -2.0;
        for( int k = 0; k < 8; ++k )
        {
            const double dlen = std::hypot( (double) dirs[k][0], (double) dirs[k][1] );
            const double dot = ( pdx * dirs[k][0] + pdy * dirs[k][1] ) / ( plen * dlen );
            if( dot > bestDot ) { bestDot = dot; bestIdx = k; }
        }
        auto unitDot = [&]( int k ) -> double {
            const double dlen = std::hypot( (double) dirs[k][0], (double) dirs[k][1] );
            return ( dx * dirs[k][0] + dy * dirs[k][1] ) / ( dist * dlen );
        };
        // If target is already within the legal <=45 deg forward cone of prevDir (cos 45 deg = 0.7071),
        // no pre-chamfer is needed when requireWideTurn == true.
        if( requireWideTurn && unitDot( bestIdx ) >= 0.705 )
            return false;
        const int leftIdx  = ( bestIdx + 1 ) % 8;
        const int rightIdx = ( bestIdx + 7 ) % 8;
        const int turnIdx = ( unitDot( leftIdx ) >= unitDot( rightIdx ) ) ? leftIdx : rightIdx;
        if( unitDot( turnIdx ) <= 0.1 )
            return false;
        const int ux = dirs[bestIdx][0];
        const int uy = dirs[bestIdx][1];
        const int vx = dirs[turnIdx][0];
        const int vy = dirs[turnIdx][1];
        const bool turnIsDiag = ( vx != 0 && vy != 0 );
        double pxMm = 0.0, pyMm = 0.0;
        // Leave >=0.5 mm strictly-interior lead along prevDir AND >=0.5 mm headroom along turnDir
        // so BOTH (midHead -> pivot) and (pivot -> targetPt) stay strictly inside KiCad's 2-segment FitGateways cone.
        const double lead = 0.5;
        if( turnIsDiag )
        {
            double d = ( dx * vx > 0.0 && dy * vy > 0.0 )
                ? std::min( std::abs( dx ), std::abs( dy ) )
                : 0.0;
            const double maxLeg = std::max( std::abs( dx ), std::abs( dy ) ) - 0.5;
            double diagLeg = ( d >= 1.6 && d <= maxLeg )
                ? ( d - 2.0 * lead )
                : std::min( 1.5, std::max( 0.6, 0.3 * dist ) );
            pxMm = ux * lead + vx * diagLeg;
            pyMm = uy * lead + vy * diagLeg;
        }
        else
        {
            double d = std::abs( std::abs( dx ) - std::abs( dy ) );
            double axLeg = ( d >= 1.6 && d <= dist - 1.0 )
                ? ( d - 2.0 * lead )
                : std::min( 1.5, std::max( 0.6, 0.3 * dist ) );
            pxMm = ux * lead + vx * axLeg;
            pyMm = uy * lead + vy * axLeg;
        }
        pivotOut = VECTOR2I( midHead.x + KiROUND( pxMm * 1e6 ), midHead.y + KiROUND( pyMm * 1e6 ) );
        return true;
    };
    auto tryStepSingle = [&]( const VECTOR2I& pt, double tolMm ) -> PairTraceCheck {
        auto checkOnce = [&]() -> PairTraceCheck {
            PairTraceCheck t = inspectPairTraces();
            if( t.ok && pairMidpointReached( t, pt, tolMm ) )
                return t;
            return PairTraceCheck{};
        };
        if( router.Move( pt, nullptr ) )
        {
            PairTraceCheck t0 = checkOnce();
            if( t0.ok ) return t0;
        }
        router.FlipPosture();
        if( router.Move( pt, nullptr ) )
        {
            PairTraceCheck t1 = checkOnce();
            if( t1.ok ) return t1;
        }
        router.FlipPosture();
        return PairTraceCheck{};
    };

    int i = 0;
    for( const auto& step : plan["steps"] )
    {
        const double x = step.at( "x" ), y = step.at( "y" );
        if( !std::isfinite( x ) || !std::isfinite( y ) || std::abs( x ) > 1000 || std::abs( y ) > 1000 )
        {
            std::fprintf( stderr, "INVALID_INPUT: step %d coordinates out of range\n", i );
            emitPnsResult( false, 4, "invalid_input" );
            router.StopRouting();
            lockGuard.restore();
            return 4;
        }
        const VECTOR2I point( KiROUND( x * 1e6 ), KiROUND( y * 1e6 ) );
        const int here = router.GetCurrentLayer();
        int next = here;
        bool change = step.value( "via", false );
        if( step.contains( "layer" ) )
        {
            bool okL = false;
            const std::string lName = step.at( "layer" ).get<std::string>();
            PCB_LAYER_ID targetL = parseCopperLayer( board, lName, okL );
            if( !okL )
            {
                std::fprintf( stderr, "Invalid step layer: %s at step %d\n", lName.c_str(), i );
                emitPnsResult( false, 4, "invalid_step_layer" );
                router.StopRouting();
                lockGuard.restore();
                return 4;
            }
            next = iface.GetPNSLayerFromBoardLayer( targetL );
            if( next != here )
                change = true;
        }
        else if( change )
        {
            int back = iface.GetPNSLayerFromBoardLayer( B_Cu );
            next = ( here == back ) ? iface.GetPNSLayerFromBoardLayer( F_Cu ) : back;
        }

        if( change )
        {
            sizes.ClearLayerPairs();
            sizes.AddLayerPair( here, next );
            sizes.SetViaType( VIATYPE::THROUGH );
            router.UpdateSizes( sizes );
            // First approach cleanly near the via site, then attempt paired via placement once at the first legal offset.
            static const double offsets[][2] = {
                {0,0}, {0.6,0}, {-0.6,0}, {0,0.6}, {0,-0.6},
                {1.2,0}, {-1.2,0}, {0,1.2}, {0,-1.2},
                {1.0,1.0}, {-1.0,-1.0}, {1.0,-1.0}, {-1.0,1.0},
                {2.0,0}, {-2.0,0}, {0,2.0}, {0,-2.0},
                {2.0,1.0}, {-2.0,-1.0}, {1.0,-2.0}, {-1.0,2.0}
            };
            bool switched = false;
            if( !router.IsPlacingVia() )
                router.ToggleViaPlacement();
            for( const auto& off : offsets )
            {
                if( !router.IsPlacingVia() )
                    router.ToggleViaPlacement();
                VECTOR2I pt( KiROUND( ( x + off[0] ) * 1e6 ), KiROUND( ( y + off[1] ) * 1e6 ) );
                auto tryViaAt = [&]() -> PairTraceCheck {
                    if( router.Move( pt, nullptr ) )
                    {
                        PairTraceCheck t0 = inspectPairTraces();
                        if( t0.ok && t0.hasVias && pairMidpointReached( t0, pt, 2.5 ) )
                            return t0;
                    }
                    router.FlipPosture();
                    if( !router.IsPlacingVia() )
                        router.ToggleViaPlacement();
                    if( router.Move( pt, nullptr ) )
                    {
                        PairTraceCheck t1 = inspectPairTraces();
                        if( t1.ok && t1.hasVias && pairMidpointReached( t1, pt, 2.5 ) )
                            return t1;
                    }
                    router.FlipPosture();
                    return PairTraceCheck{};
                };
                PairTraceCheck tr = tryViaAt();
                if( tr.ok )
                {
                    const int addedBefore = iface.addedCount;
                    router.FixRoute( pt, nullptr, false, false );
                    if( router.SwitchLayer( next ) && router.GetCurrentLayer() == next )
                    {
                        prevHeadP = tr.endP;
                        prevHeadN = tr.endN;
                        hasPrevDir = false;
                        switched = true;
                        break;
                    }
                    // Only abort if FixRoute actually committed tracks without placing vias
                    if( iface.addedCount > addedBefore )
                        break;
                }
            }
            if( router.IsPlacingVia() )
                router.ToggleViaPlacement();
            if( !switched )
            {
                emitPnsFailureJson( board, iface, router, "switch_layer", i, point, here, iface.allowedNets, shove,
                                    "No legal paired layer change" );
                std::fprintf( stderr, "No legal paired layer change at waypoint %d (%.2f,%.2f)\n", i, x, y );
                emitPnsResult( false, 1, "switch_layer" );
                router.StopRouting();
                lockGuard.restore();
                return 1;
            }
        }
        else
        {
            static const double nudges[][2] = { {0,0}, {0.5,0}, {-0.5,0}, {0,0.5}, {0,-0.5}, {1.0,1.0}, {-1.0,-1.0} };
            auto tryNudgedWaypoint = [&]() -> bool {
                for( const auto& off : nudges )
                {
                    VECTOR2I pt( KiROUND( ( x + off[0] ) * 1e6 ), KiROUND( ( y + off[1] ) * 1e6 ) );
                    PairTraceCheck tr = tryStepSingle( pt, 1.5 );
                    if( tr.ok )
                    {
                        router.FixRoute( pt, nullptr, false, false );
                        prevHeadP = tr.endP;
                        prevHeadN = tr.endN;
                        if( tr.dirP.EuclideanNorm() > 1000.0 )
                        {
                            prevDir = tr.dirP;
                            hasPrevDir = true;
                        }
                        return true;
                    }
                }
                return false;
            };
            // If the next mandatory waypoint requires a >45 deg turn from the committed heading,
            // take the clean 45 deg chamfer pivot FIRST so rhShoveOnly never runs on a stale trace!
            if( hasPrevDir )
            {
                VECTOR2I pivot;
                if( computeChamferPivot( point, pivot, true ) )
                {
                    PairTraceCheck trPivot = tryStepSingle( pivot, 1.5 );
                    if( trPivot.ok )
                    {
                        router.FixRoute( pivot, nullptr, false, false );
                        prevHeadP = trPivot.endP;
                        prevHeadN = trPivot.endN;
                        if( trPivot.dirP.EuclideanNorm() > 1000.0 )
                        {
                            prevDir = trPivot.dirP;
                            hasPrevDir = true;
                        }
                    }
                }
            }
            bool moved = tryNudgedWaypoint();
            if( !moved && hasPrevDir )
            {
                VECTOR2I pivot;
                if( computeChamferPivot( point, pivot, false ) )
                {
                    PairTraceCheck trPivot = tryStepSingle( pivot, 1.5 );
                    if( trPivot.ok )
                    {
                        router.FixRoute( pivot, nullptr, false, false );
                        prevHeadP = trPivot.endP;
                        prevHeadN = trPivot.endN;
                        if( trPivot.dirP.EuclideanNorm() > 1000.0 )
                        {
                            prevDir = trPivot.dirP;
                            hasPrevDir = true;
                        }
                        moved = tryNudgedWaypoint();
                    }
                }
            }
            if( !moved )
            {
                // Fail closed on unreachable mandatory --through waypoint (never silently skip a requested corridor!)
                emitPnsFailureJson( board, iface, router, "step", i, point, here, iface.allowedNets, shove,
                                    "Blocked mandatory diff-pair waypoint" );
                std::fprintf( stderr, "Blocked mandatory diff-pair waypoint %d (%.2f,%.2f)\n", i, x, y );
                emitPnsResult( false, 1, "step" );
                router.StopRouting();
                lockGuard.restore();
                return 1;
            }
        }
        i++;
    }

    // Automatic end-layer paired via transition: when start and target endpoints live on different copper
    // layers (e.g. B.Cu BGA inner-row fanout exit -> F.Cu SMD connector) and no explicit via waypoint
    // already switched layers, place a paired via ~2.5-5 mm in front of the target before snapping!
    const int targetPnsLayer = iface.GetPNSLayerFromBoardLayer( endEp.layer );
    if( !endEp.hasVia && router.GetCurrentLayer() != targetPnsLayer )
    {
        const int curL = router.GetCurrentLayer();
        sizes.ClearLayerPairs();
        sizes.AddLayerPair( curL, targetPnsLayer );
        sizes.SetViaType( VIATYPE::THROUGH );
        router.UpdateSizes( sizes );

        const DpEndpoint mateEndPre = mateEndPad ? resolveDpEndpoint( mateEndPad ) : DpEndpoint{};
        const VECTOR2I targetMid = mateEndPad ? ( ( to + mateEndPre.pos ) / 2 ) : to;
        const VECTOR2I delta = from - targetMid;
        const double dlen = std::hypot( (double) delta.x, (double) delta.y );
        const double ux = dlen > 1.0 ? ( (double) delta.x / dlen ) : 0.0;
        const double uy = dlen > 1.0 ? ( (double) delta.y / dlen ) : 1.0;
        const double px = -uy, py = ux;

        static const double standoffsMm[] = { 3.0, 4.5, 2.0, 6.0, 8.0 };
        static const double lateralsMm[] = { 0.0, 1.0, -1.0, 2.0, -2.0 };
        bool switched = false;
        for( double sMm : standoffsMm )
        {
            if( switched ) break;
            for( double lMm : lateralsMm )
            {
                VECTOR2I pt(
                    targetMid.x + KiROUND( ( ux * sMm + px * lMm ) * 1e6 ),
                    targetMid.y + KiROUND( ( uy * sMm + py * lMm ) * 1e6 ) );
                if( !router.IsPlacingVia() )
                    router.ToggleViaPlacement();
                if( router.Move( pt, nullptr ) )
                {
                    PairTraceCheck tr = inspectPairTraces();
                    if( tr.ok && tr.hasVias )
                    {
                        const int addedBefore = iface.addedCount;
                        router.FixRoute( pt, nullptr, false, false );
                        if( router.SwitchLayer( targetPnsLayer ) && router.GetCurrentLayer() == targetPnsLayer )
                        {
                            prevHeadP = tr.endP;
                            prevHeadN = tr.endN;
                            hasPrevDir = false;
                            switched = true;
                            break;
                        }
                        if( iface.addedCount > addedBefore )
                            break;
                    }
                }
            }
        }
        if( router.IsPlacingVia() )
            router.ToggleViaPlacement();
    }

    // Target arrival helper: resolves LIVE PNS::ITEM* from immutable BOARD_ITEM* on the ACTIVE routing
    // node (never dereferencing stale pre-FixRoute or pre-FlipPosture PNS::ITEM* pointers!), verifies
    // FindDpPrimitivePair (fail-closed, requireFound=true), AND verifies router.Placer()->Traces()
    // starts at (prevHeadP, prevHeadN) and reaches BOTH live P/N target anchors BEFORE calling FixRoute()!
    nlohmann::json finalLandingJson = nlohmann::json::object();
    nlohmann::json lastSnapDiag = nlohmann::json::object();
    auto trySnap = [&]( const VECTOR2I& targetPt, PAD* targetPad, const DpEndpoint& origTargetEp,
                        PAD* expectedMatePad, const DpEndpoint& expectedMateEp ) -> bool {
        auto attemptSnap = [&]( int postureIdx ) -> bool {
            PNS::NODE* activeNode = ( router.Placer() && router.Placer()->CurrentNode() )
                ? router.Placer()->CurrentNode()
                : router.GetWorld();
            PNS::ITEM* activeTarget = resolveLiveTargetItem( activeNode, targetPad, origTargetEp );
            if( !activeTarget )
            {
                lastSnapDiag = { { "snapReason", "active_target_null" }, { "posture", postureIdx } };
                return false;
            }
            nlohmann::json snapCheck = nlohmann::json::object();
            VECTOR2I targetAnchorP, targetAnchorN;
            if( !verifyActualDpPair( activeNode, "landing", targetPt, activeTarget,
                                     expectedMatePad, expectedMateEp, true, snapCheck,
                                     &targetAnchorP, &targetAnchorN ) )
            {
                lastSnapDiag = { { "snapReason", "mate_pair_mismatch" }, { "posture", postureIdx } };
                return false;
            }
            if( !router.Move( targetPt, activeTarget ) )
            {
                lastSnapDiag = { { "snapReason", "move_failed" }, { "posture", postureIdx } };
                return false;
            }
            PairTraceCheck tr = inspectPairTraces();
            constexpr double arriveTolNm = 50000.0; // 0.05 mm
            const double gapPMm = tr.ok ? std::round( ( tr.endP - targetAnchorP ).EuclideanNorm() / 1e3 ) / 1e3 : -1.0;
            const double gapNMm = tr.ok ? std::round( ( tr.endN - targetAnchorN ).EuclideanNorm() / 1e3 ) / 1e3 : -1.0;
            const bool reachesBoth =
                tr.ok
                && ( tr.endP - targetAnchorP ).EuclideanNorm() <= arriveTolNm
                && ( tr.endN - targetAnchorN ).EuclideanNorm() <= arriveTolNm;
            if( !reachesBoth )
            {
                lastSnapDiag = {
                    { "snapReason", tr.ok ? "short_of_target" : "traces_empty_or_stale" },
                    { "posture", postureIdx },
                    { "endPGapMm", gapPMm },
                    { "endNGapMm", gapNMm }
                };
                return false;
            }
            if( router.FixRoute( targetPt, activeTarget, false, false ) )
            {
                prevHeadP = tr.endP;
                prevHeadN = tr.endN;
                finalLandingJson = snapCheck;
                finalLandingJson.erase( "ok" );
                finalLandingJson["snapOk"] = true;
                finalLandingJson["posture"] = postureIdx;
                finalLandingJson["targetPad"] = padKey( targetPad );
                if( expectedMatePad )
                    finalLandingJson["verifiedMatePad"] = padKey( expectedMatePad );
                return true;
            }
            lastSnapDiag = { { "snapReason", "fix_route_failed" }, { "posture", postureIdx } };
            return false;
        };
        if( attemptSnap( 0 ) )
            return true;
        router.FlipPosture();
        if( attemptSnap( 1 ) )
            return true;
        router.FlipPosture();
        return false;
    };

    bool finished = trySnap( to, pads[1], endEp, mateEndPad, mateEndEp );

    if( !finished && mateEndPad )
    {
        const VECTOR2I toMate = mateEndEp.pos;
        finished = trySnap( toMate, mateEndPad, mateEndEp, pads[1], endEp );
        if( !finished && hasPrevDir )
        {
            VECTOR2I mid = ( to + toMate ) / 2;
            VECTOR2I pivot;
            if( computeChamferPivot( mid, pivot, false ) )
            {
                PairTraceCheck trPivot = tryStepSingle( pivot, 1.5 );
                if( trPivot.ok )
                {
                    router.FixRoute( pivot, nullptr, false, false );
                    prevHeadP = trPivot.endP;
                    prevHeadN = trPivot.endN;
                    if( trPivot.dirP.EuclideanNorm() > 1000.0 )
                    {
                        prevDir = trPivot.dirP;
                        hasPrevDir = true;
                    }
                    finished = trySnap( to, pads[1], endEp, mateEndPad, mateEndEp )
                        || trySnap( toMate, mateEndPad, mateEndEp, pads[1], endEp );
                }
            }
        }
        if( !finished )
        {
            // Approach standoff outside the target pad bounding box (never commit FixRoute(mid) right
            // between the two pads, which leaves 0 fanout room and masks real colliders!).
            VECTOR2I mid = ( to + toMate ) / 2;
            VECTOR2I axis = toMate - to;
            double alen = std::hypot( (double) axis.x, (double) axis.y );
            double uxPerp = alen > 1.0 ? ( -axis.y / alen ) : 0.0;
            double uyPerp = alen > 1.0 ? (  axis.x / alen ) : 1.0;
            const BOX2I padBb = pads[1]->GetBoundingBox();
            const double padHalfPerp = 0.5 * ( std::abs( uxPerp ) * (double) padBb.GetWidth()
                                             + std::abs( uyPerp ) * (double) padBb.GetHeight() );
            const double standoffNm = std::max( 2.0e6, padHalfPerp + 1.2e6 );
            VECTOR2I perp( KiROUND( uxPerp * standoffNm ), KiROUND( uyPerp * standoffNm ) );
            const VECTOR2I midHead = ( prevHeadP + prevHeadN ) / 2;
            VECTOR2I leadA = mid + perp;
            VECTOR2I leadB = mid - perp;
            if( ( leadB - midHead ).EuclideanNorm() < ( leadA - midHead ).EuclideanNorm() )
                std::swap( leadA, leadB );
            for( const VECTOR2I& lead : { leadA, leadB } )
            {
                if( hasPrevDir )
                {
                    VECTOR2I pivot;
                    if( computeChamferPivot( lead, pivot, true ) )
                    {
                        PairTraceCheck trPiv = tryStepSingle( pivot, 1.5 );
                        if( trPiv.ok )
                        {
                            router.FixRoute( pivot, nullptr, false, false );
                            prevHeadP = trPiv.endP;
                            prevHeadN = trPiv.endN;
                            if( trPiv.dirP.EuclideanNorm() > 1000.0 )
                            {
                                prevDir = trPiv.dirP;
                                hasPrevDir = true;
                            }
                        }
                    }
                }
                PairTraceCheck tr = tryStepSingle( lead, 2.0 );
                if( tr.ok )
                {
                    router.FixRoute( lead, nullptr, false, false );
                    prevHeadP = tr.endP;
                    prevHeadN = tr.endN;
                    if( tr.dirP.EuclideanNorm() > 1000.0 )
                    {
                        prevDir = tr.dirP;
                        hasPrevDir = true;
                    }
                    if( trySnap( to, pads[1], endEp, mateEndPad, mateEndEp )
                        || trySnap( toMate, mateEndPad, mateEndEp, pads[1], endEp ) )
                    {
                        finished = true;
                        break;
                    }
                }
            }
        }
    }

    if( !finished || iface.refused )
    {
        std::vector<VECTOR2I> arriveScanPts = { to };
        if( mateEndPad )
            arriveScanPts.push_back( mateEndEp.pos );
        arriveScanPts.push_back( ( prevHeadP + prevHeadN ) / 2 );
        emitPnsFailureJson( board, iface, router, "arrive", -1, to, router.GetCurrentLayer(), iface.allowedNets, shove,
                            "Diff pair blocked before reaching target " + padKey( pads[1] ),
                            arriveScanPts, lastSnapDiag );
        emitPnsResult( false, 1, iface.refused ? "refused" : "arrive" );
        router.StopRouting();
        lockGuard.restore();
        return 1;
    }
    if( !finalLandingJson.empty() )
        std::fprintf( stderr, "PNS_LANDING: %s\n", finalLandingJson.dump().c_str() );

    // Capture resolved stub BOARD_ITEM* parent pointers (safe immutable pointers, never stale PNS::ITEM*)
    std::unordered_set<BOARD_ITEM*> allowedStubUpdates;
    for( const DpEndpoint* epPtr : { &startEp, &endEp, &mateStartEp, &mateEndEp } )
    {
        if( epPtr->isFanTip || epPtr->hasVia )
        {
            if( epPtr->boardParent )
                allowedStubUpdates.insert( epPtr->boardParent );
            for( BOARD_ITEM* si : epPtr->stubItems )
                allowedStubUpdates.insert( si );
        }
    }

    router.CommitRouting();
    lockGuard.restore();

    if( iface.refused || iface.addedCount == 0 )
    {
        std::fprintf( stderr, "PNS refused=%d added=%d updated=%d removed=%d\n",
                      (int) iface.refused, iface.addedCount, iface.updatedCount, iface.removedCount );
        emitPnsResult( false, 1, iface.refused ? "refused" : "no_added_copper" );
        return 1;
    }

    board->BuildConnectivity();
    auto connectivity = board->GetConnectivity();
    const std::pair<PAD*, PAD*> checks[2] = { { pads[0], pads[1] }, { mateStartPad, mateEndPad } };
    for( const auto& pr : checks )
    {
        const auto connected = connectivity->GetConnectedItems( pr.first );
        if( std::find( connected.begin(), connected.end(), pr.second ) == connected.end() )
        {
            std::fprintf( stderr, "PNS committed %d items (upd=%d rem=%d) without connecting %s to %s (layer=%d)\n",
                          iface.addedCount, iface.updatedCount, iface.removedCount,
                          padKey( pr.first ).c_str(), padKey( pr.second ).c_str(),
                          router.GetCurrentLayer() );
            emitPnsResult( false, 3, "disconnected" );
            return 3;
        }
    }

    // Confirm newly ADDED copper (or a collinearly-extended resolved stub that joins newly added copper
    // or reaches the opposite endpoint) BOTH belongs to each requested pad's actual KiCad electrical
    // connected component (`connectivity->GetConnectedItems(pad)`) AND makes 0 nm copper contact with
    // the pad or its verified live stub copper (never trusting cached coordinates alone — Astra D1-fix3 Critical #1).
    constexpr int commitContactTolNm = 0;
    std::unordered_set<BOARD_ITEM*> liveBoardTracks;
    for( PCB_TRACK* tr : board->Tracks() )
        liveBoardTracks.insert( tr );
    auto touchedByCommitted = [&]( PAD* pad, const DpEndpoint& ep, PAD* oppositePad, const DpEndpoint& oppositeEp ) -> bool {
        if( !pad ) return true;
        const int nc = pad->GetNetCode();
        const auto padCompVec = connectivity->GetConnectedItems( pad );
        std::unordered_set<BOARD_ITEM*> padComp( padCompVec.begin(), padCompVec.end() );
        auto itemsTouchOnNet = [&]( BOARD_ITEM* bi, BOARD_ITEM* si ) -> bool {
            if( !liveBoardTracks.count( si ) ) return false;
            if( bi->Type() == PCB_VIA_T )
            {
                auto* v = static_cast<PCB_VIA*>( bi );
                if( si->Type() == PCB_VIA_T )
                {
                    auto* sv = static_cast<PCB_VIA*>( si );
                    LSET common = v->GetLayerSet() & sv->GetLayerSet() & LSET::AllCuMask();
                    for( PCB_LAYER_ID lay : common.CuStack() )
                    {
                        if( ( v->GetPosition() - sv->GetPosition() ).EuclideanNorm()
                            <= (double) ( v->GetWidth( lay ) / 2 + sv->GetWidth( lay ) / 2 ) )
                            return true;
                    }
                    return false;
                }
                return viaTouchesTrack( v, static_cast<PCB_TRACK*>( si ), commitContactTolNm );
            }
            if( bi->Type() == PCB_TRACE_T || bi->Type() == PCB_ARC_T )
            {
                auto* tr = static_cast<PCB_TRACK*>( bi );
                if( si->Type() == PCB_VIA_T )
                    return viaTouchesTrack( static_cast<PCB_VIA*>( si ), tr, commitContactTolNm );
                return tracksTouch( tr, static_cast<PCB_TRACK*>( si ), commitContactTolNm );
            }
            return false;
        };
        auto checkBoardItem = [&]( BOARD_ITEM* bi, PAD* p, const DpEndpoint& e,
                                   const std::unordered_set<BOARD_ITEM*>& compSet ) -> bool {
            auto* bci = dynamic_cast<BOARD_CONNECTED_ITEM*>( bi );
            if( !bci || bci->GetNetCode() != nc ) return false;
            if( !compSet.count( bi ) ) return false;
            if( bi->Type() == PCB_VIA_T )
            {
                auto* v = static_cast<PCB_VIA*>( bi );
                if( padShapeTouchesVia( p, v, commitContactTolNm ) ) return true;
            }
            else if( bi->Type() == PCB_TRACE_T || bi->Type() == PCB_ARC_T )
            {
                auto* tr = static_cast<PCB_TRACK*>( bi );
                if( padShapeTouchesTrack( p, tr, commitContactTolNm ) ) return true;
            }
            if( e.isFanTip || e.hasVia )
            {
                for( BOARD_ITEM* si : e.stubItems )
                    if( si != bi && compSet.count( si ) && itemsTouchOnNet( bi, si ) )
                        return true;
            }
            return false;
        };
        for( BOARD_ITEM* bi : iface.addedItems )
            if( checkBoardItem( bi, pad, ep, padComp ) ) return true;
        for( BOARD_ITEM* bi : allowedStubUpdates )
        {
            if( !iface.touchedItems.count( bi ) || !liveBoardTracks.count( bi ) )
                continue;
            if( !checkBoardItem( bi, pad, ep, padComp ) )
                continue;
            bool joinedNewRoute = false;
            for( BOARD_ITEM* addBi : iface.addedItems )
            {
                auto* abci = dynamic_cast<BOARD_CONNECTED_ITEM*>( addBi );
                if( abci && abci->GetNetCode() == nc && padComp.count( addBi ) && itemsTouchOnNet( addBi, bi ) )
                {
                    joinedNewRoute = true;
                    break;
                }
            }
            if( !joinedNewRoute && oppositePad )
            {
                const auto oppVec = connectivity->GetConnectedItems( oppositePad );
                std::unordered_set<BOARD_ITEM*> oppComp( oppVec.begin(), oppVec.end() );
                if( checkBoardItem( bi, oppositePad, oppositeEp, oppComp ) )
                    joinedNewRoute = true;
            }
            if( joinedNewRoute )
                return true;
        }
        return false;
    };
    struct AnchorPairCheck { PAD* pad; const DpEndpoint* ep; PAD* oppPad; const DpEndpoint* oppEp; };
    const AnchorPairCheck anchorChecks[4] = {
        { pads[0], &startEp, pads[1], &endEp },
        { pads[1], &endEp, pads[0], &startEp },
        { mateStartPad, &mateStartEp, mateEndPad, &mateEndEp },
        { mateEndPad, &mateEndEp, mateStartPad, &mateStartEp },
    };
    for( const auto& ac : anchorChecks )
    {
        if( ac.pad && !touchedByCommitted( ac.pad, *ac.ep, ac.oppPad, *ac.oppEp ) )
        {
            std::fprintf( stderr, "PNS committed %d items without touching requested anchor %s\n",
                          iface.addedCount, padKey( ac.pad ).c_str() );
            emitPnsResult( false, 3, "anchor_unattached", padKey( ac.pad ) );
            return 3;
        }
    }

    if( !saveBoardSafe( output, board ) )
        return 5;

    nlohmann::json okResult = {
        { "committed", true },
        { "exit", 0 },
        { "added", iface.addedCount },
        { "updated", iface.updatedCount },
        { "removed", iface.removedCount },
        { "collateral", iface.collateralCount },
    };
    if( finalLandingJson.contains( "posture" ) ) okResult["posture"] = finalLandingJson["posture"];
    if( finalLandingJson.contains( "targetPad" ) ) okResult["targetPad"] = finalLandingJson["targetPad"];
    if( finalLandingJson.contains( "verifiedMatePad" ) ) okResult["verifiedMatePad"] = finalLandingJson["verifiedMatePad"];
    std::fprintf( stderr, "PNS_RESULT: %s\n", okResult.dump().c_str() );
    std::fprintf( stderr, "OK added=%d updated=%d removed=%d collateral=%d\n",
                  iface.addedCount, iface.updatedCount, iface.removedCount, iface.collateralCount );
    return 0;
}

static int headlessSingleRoute( BOARD* board, const char* netName, const char* output, const char* configFile )
{
    nlohmann::json plan;
    {
        std::ifstream input( configFile );
        input >> plan;
    }
    const auto padKey = []( const PAD* pad ) {
        return ( pad->GetParentFootprint()->GetReference() + "." + pad->GetNumber() ).ToStdString( wxConvUTF8 );
    };

    const wxString targetNetWx = wxString::FromUTF8( netName );
    NETINFO_ITEM* netInfo = board->FindNet( targetNetWx );
    if( !netInfo )
    {
        std::fprintf( stderr, "Single route unknown net %s\n", netName );
        return 4;
    }
    const int netCode = netInfo->GetNetCode();

    const bool hasStartAt = plan.contains( "startAt" ) && plan["startAt"].is_array() && plan["startAt"].size() >= 3;
    const bool hasEndAt = plan.contains( "endAt" ) && plan["endAt"].is_array() && plan["endAt"].size() >= 3;
    const std::string sKey = plan.value( "startPad", std::string() );
    const std::string eKey = plan.value( "endPad", std::string() );

    PAD *startPad = nullptr, *endPad = nullptr;
    for( FOOTPRINT* fp : board->Footprints() )
        for( PAD* pad : fp->Pads() )
        {
            if( pad->GetNetCode() != netCode )
                continue;
            const std::string k = padKey( pad );
            if( !sKey.empty() && k == sKey ) startPad = pad;
            if( !eKey.empty() && k == eKey ) endPad = pad;
        }
    if( ( !hasStartAt && !startPad ) || ( !hasEndAt && !endPad ) )
    {
        std::fprintf( stderr, "Single route missing endpoint (startPad=%s endPad=%s)\n", sKey.c_str(), eKey.c_str() );
        return 4;
    }

    const bool shove = plan.value( "shove", true );
    const bool followFanout = plan.value( "followFanout", true );
    std::unordered_set<std::string> lockedNets;
    if( plan.contains( "lockedNets" ) && plan["lockedNets"].is_array() )
        for( const auto& ln : plan["lockedNets"] )
            lockedNets.insert( ln.get<std::string>() );

    HEADLESS_PNS_IFACE iface;
    iface.targetBoard = board;
    iface.allowedNets = { netCode };
    iface.allowShove = shove;

    LockGuard lockGuard;
    lockGuard.lockOthers( board, iface.allowedNets, lockedNets, !shove );

    PNS::ROUTING_SETTINGS settings( nullptr, "" );
    settings.SetMode( shove ? PNS::RM_Shove : PNS::RM_Walkaround );
    settings.SetFixAllSegments( true );
    settings.SetAllowDRCViolations( false );
    settings.SetOptimizerEffort( PNS::OE_MEDIUM );

    PNS::ROUTER router;
    iface.SetBoard( board );
    router.SetInterface( &iface );
    router.LoadSettings( &settings );
    router.SetMode( PNS::PNS_MODE_ROUTE_SINGLE );
    router.SyncWorld();

    struct SingleEndpoint
    {
        PNS::ITEM* item = nullptr;
        BOARD_CONNECTED_ITEM* boardItem = nullptr;
        VECTOR2I pos{};
        PCB_LAYER_ID layer = UNDEFINED_LAYER;
        bool isFanTip = false;
        std::string label;
        std::string kind = "pad";
    };

    auto resolveCoordEndpoint = [&]( const nlohmann::json& arr, const char* which ) -> SingleEndpoint {
        SingleEndpoint ep;
        const double xMm = arr.at( 0 ).get<double>();
        const double yMm = arr.at( 1 ).get<double>();
        const std::string lName = arr.at( 2 ).get<std::string>();
        bool okL = false;
        PCB_LAYER_ID bl = parseCopperLayer( board, lName, okL );
        if( !okL )
        {
            std::fprintf( stderr, "Invalid %s layer: %s\n", which, lName.c_str() );
            return ep;
        }
        const VECTOR2I pt( KiROUND( xMm * 1e6 ), KiROUND( yMm * 1e6 ) );
        // Exact 0 nm physical copper contact on `bl` (Commit D1-fix5: NO 0.20 mm air-gap snap, NO off-layer blind via!)
        double bestDist = 1e18;
        BOARD_CONNECTED_ITEM* bestBoardItem = nullptr;
        VECTOR2I bestPos = pt;

        for( PCB_TRACK* tr : board->Tracks() )
        {
            if( tr->GetNetCode() != netCode ) continue;
            if( tr->Type() == PCB_VIA_T )
            {
                auto* v = static_cast<PCB_VIA*>( tr );
                if( !v->IsOnLayer( bl ) ) continue;
                const double d = ( v->GetPosition() - pt ).EuclideanNorm();
                if( d <= (double) ( v->GetWidth( bl ) / 2 ) && d < bestDist )
                {
                    bestDist = d;
                    bestBoardItem = v;
                    bestPos = v->GetPosition();
                }
            }
            else if( ( tr->Type() == PCB_TRACE_T || tr->Type() == PCB_ARC_T ) && tr->GetLayer() == bl )
            {
                if( !pointTouchesTrack( pt, bl, tr, 0 ) ) continue;
                VECTOR2I candPos = pt;
                double d = 0.0;
                if( tr->Type() == PCB_TRACE_T )
                {
                    SEG seg( tr->GetStart(), tr->GetEnd() );
                    candPos = seg.NearestPoint( pt );
                    d = ( candPos - pt ).EuclideanNorm();
                }
                if( d < bestDist )
                {
                    bestDist = d;
                    bestBoardItem = tr;
                    bestPos = candPos;
                }
            }
        }
        for( FOOTPRINT* fp : board->Footprints() )
        {
            for( PAD* pad : fp->Pads() )
            {
                if( pad->GetNetCode() != netCode || !padShapeTouchesPoint( pad, bl, pt, 0 ) ) continue;
                const double d = ( pad->GetPosition() - pt ).EuclideanNorm();
                if( !bestBoardItem || d < bestDist )
                {
                    bestDist = d;
                    bestBoardItem = pad;
                    bestPos = pad->GetPosition();
                }
            }
        }
        if( bestBoardItem )
        {
            ep.item = router.GetWorld()->FindItemByParent( bestBoardItem );
            ep.boardItem = bestBoardItem;
            ep.pos = bestPos;
            ep.layer = bl;
            ep.isFanTip = true;
            ep.kind = ( bestBoardItem->Type() == PCB_VIA_T )
                          ? "via"
                          : ( bestBoardItem->Type() == PCB_PAD_T ? "pad" : "stub-tip" );
            char buf[96];
            std::snprintf( buf, sizeof( buf ), "%.3f,%.3f,%s", xMm, yMm, lName.c_str() );
            ep.label = buf;
        }
        return ep;
    };

    auto resolvePadEndpoint = [&]( PAD* pad ) -> SingleEndpoint {
        SingleEndpoint out;
        out.item = router.GetWorld()->FindItemByParent( pad );
        out.boardItem = pad;
        out.pos = pad->GetPosition();
        out.layer = pad->IsOnLayer( F_Cu ) ? F_Cu : B_Cu;
        out.label = padKey( pad );
        out.kind = "pad";
        if( !followFanout ) return out;

        std::vector<PCB_TRACK*> netTracks;
        std::vector<PCB_VIA*> netVias;
        for( PCB_TRACK* tr : board->Tracks() )
        {
            if( tr->GetNetCode() != netCode ) continue;
            if( tr->Type() == PCB_VIA_T ) netVias.push_back( static_cast<PCB_VIA*>( tr ) );
            else if( tr->Type() == PCB_TRACE_T || tr->Type() == PCB_ARC_T ) netTracks.push_back( tr );
        }
        if( netTracks.empty() ) return out;

        constexpr int contactTolNm = 0;
        constexpr int nearTolNm = 15000;
        auto nearPt = [&]( const VECTOR2I& p1, const VECTOR2I& p2 ) {
            return ( p1 - p2 ).EuclideanNorm() <= (double) nearTolNm;
        };
        std::vector<PCB_VIA*> padVias;
        for( PCB_VIA* v : netVias )
            if( padShapeTouchesVia( pad, v, contactTolNm ) )
                padVias.push_back( v );

        std::vector<bool> vis( netTracks.size(), false );
        std::vector<size_t> q;
        std::vector<PCB_VIA*> qVias = padVias;
        auto recordVia = [&]( PCB_VIA* v ) {
            if( std::find( qVias.begin(), qVias.end(), v ) == qVias.end() )
                qVias.push_back( v );
        };

        for( size_t i = 0; i < netTracks.size(); i++ )
        {
            PCB_TRACK* tr = netTracks[i];
            bool hit = padShapeTouchesTrack( pad, tr, contactTolNm );
            if( !hit )
            {
                for( PCB_VIA* v : padVias )
                {
                    if( viaTouchesTrack( v, tr, contactTolNm ) )
                    {
                        hit = true;
                        break;
                    }
                }
            }
            if( hit )
            {
                vis[i] = true;
                q.push_back( i );
            }
        }
        for( size_t qi = 0; qi < q.size(); qi++ )
        {
            PCB_TRACK* cur = netTracks[q[qi]];
            std::vector<PCB_VIA*> curVias;
            for( PCB_VIA* v : netVias )
            {
                if( viaTouchesTrack( v, cur, contactTolNm ) )
                {
                    curVias.push_back( v );
                    recordVia( v );
                }
            }
            for( size_t j = 0; j < netTracks.size(); j++ )
            {
                if( vis[j] ) continue;
                PCB_TRACK* cand = netTracks[j];
                bool connected = tracksTouch( cur, cand, contactTolNm );
                if( !connected )
                {
                    for( PCB_VIA* v : curVias )
                        if( viaTouchesTrack( v, cand, contactTolNm ) ) { connected = true; break; }
                }
                if( connected )
                {
                    vis[j] = true;
                    q.push_back( j );
                }
            }
        }
        if( q.empty() ) return out;

        // Guard (Commit D1): only follow pure single-pad fanout stubs — check layer-specific
        // effective copper shapes on every other same-net pad (0 nm contact, never bypass via padHasVia).
        for( FOOTPRINT* fp : board->Footprints() )
        {
            for( PAD* other : fp->Pads() )
            {
                if( other == pad || other->GetNetCode() != netCode ) continue;
                for( size_t idx : q )
                    if( padShapeTouchesTrack( other, netTracks[idx], contactTolNm ) )
                        return out;
                for( PCB_VIA* v : qVias )
                    if( padShapeTouchesVia( other, v, contactTolNm ) )
                        return out;
            }
        }

        struct TipCand
        {
            VECTOR2I pos;
            PCB_LAYER_ID layer;
            PCB_TRACK* track;
            PCB_VIA* via;
        };
        std::vector<TipCand> tips;
        for( size_t idx : q )
        {
            PCB_TRACK* tr = netTracks[idx];
            VECTOR2I pts[2] = { tr->GetStart(), tr->GetEnd() };
            for( const VECTOR2I& ep : pts )
            {
                if( padShapeTouchesPoint( pad, tr->GetLayer(), ep, contactTolNm ) ) continue;
                bool onPadVia = false;
                for( PCB_VIA* pv : padVias )
                    if( nearPt( ep, pv->GetPosition() ) ) { onPadVia = true; break; }
                if( onPadVia ) continue;
                std::vector<PCB_VIA*> epVias;
                for( PCB_VIA* v : netVias )
                    if( v->IsOnLayer( tr->GetLayer() )
                        && ( ep - v->GetPosition() ).EuclideanNorm() <= (double) ( v->GetWidth( tr->GetLayer() ) / 2 ) )
                        epVias.push_back( v );
                int deg = 0;
                for( size_t j : q )
                {
                    if( j == idx ) continue;
                    PCB_TRACK* o = netTracks[j];
                    if( pointTouchesTrack( ep, tr->GetLayer(), o, contactTolNm ) )
                    {
                        deg++;
                        continue;
                    }
                    for( PCB_VIA* v : epVias )
                    {
                        if( viaTouchesTrack( v, o, contactTolNm ) )
                        {
                            deg++;
                            break;
                        }
                    }
                }
                if( deg == 0 )
                {
                    bool dup = false;
                    for( const TipCand& tc : tips )
                    {
                        if( !nearPt( ep, tc.pos ) ) continue;
                        if( tc.layer == tr->GetLayer() ) { dup = true; break; }
                        for( PCB_VIA* v : netVias )
                        {
                            if( v->IsOnLayer( tc.layer ) && v->IsOnLayer( tr->GetLayer() )
                                && ( ep - v->GetPosition() ).EuclideanNorm()
                                       <= (double) ( std::max( v->GetWidth( tc.layer ), v->GetWidth( tr->GetLayer() ) ) / 2 ) )
                            {
                                dup = true;
                                break;
                            }
                        }
                        if( dup ) break;
                    }
                    if( !dup )
                    {
                        PCB_VIA* tipVia = nullptr;
                        for( PCB_VIA* v : netVias )
                            if( v->IsOnLayer( tr->GetLayer() ) && nearPt( ep, v->GetPosition() ) ) { tipVia = v; break; }
                        tips.push_back( { ep, tr->GetLayer(), tr, tipVia } );
                    }
                }
            }
        }
        if( tips.size() == 1 )
        {
            const TipCand& tc = tips[0];
            if( PNS::ITEM* segItem = router.GetWorld()->FindItemByParent( tc.track ) )
            {
                out.item = segItem;
                // Keep `out.boardItem = pad` (immutable PAD*) — NEVER point at the mutable
                // fanout PCB_TRACK* `tr`, which KiCad PNS collinear-merge deletes when a new
                // track arrives collinearly!
                out.boardItem = pad;
                out.pos = tc.pos;
                out.layer = tc.layer;
                out.isFanTip = true;
                out.kind = tc.via ? "via" : "stub-tip";
            }
        }
        return out;
    };

    const SingleEndpoint startEp = hasStartAt ? resolveCoordEndpoint( plan["startAt"], "startAt" )
                                              : resolvePadEndpoint( startPad );
    const SingleEndpoint endEp = hasEndAt ? resolveCoordEndpoint( plan["endAt"], "endAt" )
                                          : resolvePadEndpoint( endPad );
    {
        nlohmann::json epLog = nlohmann::json::object();
        epLog["from"] = resolvedEndpointJson( board, startEp.label, startEp.kind, startEp.pos, startEp.layer );
        epLog["to"] = resolvedEndpointJson( board, endEp.label, endEp.kind, endEp.pos, endEp.layer );
        std::fprintf( stderr, "PNS_ENDPOINTS: %s\n", epLog.dump().c_str() );
    }
    if( !startEp.item || !endEp.item || !startEp.boardItem || !endEp.boardItem )
    {
        std::fprintf( stderr, "Single route could not resolve PNS items for endpoints\n" );
        emitPnsResult( false, 4, "invalid_endpoint",
                       !startEp.item ? ( hasStartAt ? "startAt" : sKey ) : ( hasEndAt ? "endAt" : eKey ) );
        lockGuard.restore();
        return 4;
    }

    PCB_LAYER_ID startLayer = startEp.layer;
    if( !hasStartAt && !startEp.isFanTip && plan.contains( "startLayer" ) )
    {
        bool okL = false;
        const std::string lName = plan.at( "startLayer" ).get<std::string>();
        startLayer = parseCopperLayer( board, lName, okL );
        if( !okL )
        {
            std::fprintf( stderr, "Invalid startLayer: %s\n", lName.c_str() );
            emitPnsResult( false, 4, "invalid_start_layer" );
            lockGuard.restore();
            return 4;
        }
    }
    const int layer = iface.GetPNSLayerFromBoardLayer( startLayer );
    PNS::SIZES_SETTINGS sizes( router.Sizes() );
    iface.SetStartLayerFromPNS( layer );
    if( !iface.ImportSizes( sizes, startEp.item, startEp.item->Net(), startEp.pos ) )
    {
        emitPnsResult( false, 4, "import_sizes_failed" );
        lockGuard.restore();
        return 4;
    }
    if( plan.contains( "width" ) )
    {
        sizes.SetTrackWidth( KiROUND( plan.at( "width" ).get<double>() * 1e6 ) );
        sizes.SetTrackWidthIsExplicit( true );
    }
    if( plan.contains( "viaDiameter" ) )
        sizes.SetViaDiameter( KiROUND( plan.at( "viaDiameter" ).get<double>() * 1e6 ) );
    if( plan.contains( "viaDrill" ) )
        sizes.SetViaDrill( KiROUND( plan.at( "viaDrill" ).get<double>() * 1e6 ) );
    router.UpdateSizes( sizes );

    if( !router.StartRouting( startEp.pos, startEp.item, layer ) )
    {
        emitPnsFailureJson( board, iface, router, "start", -1, startEp.pos, layer, iface.allowedNets, shove,
                            "Single start failed at " + startEp.label );
        std::fprintf( stderr, "Single start failed at %s\n", startEp.label.c_str() );
        emitPnsResult( false, 1, "start", startEp.label );
        lockGuard.restore();
        return 1;
    }

    const bool allowViaNudge = plan.value( "viaNudge", true );
    std::vector<VECTOR2I> placedVias;
    int i = 0;
    for( const auto& step : plan.value( "steps", nlohmann::json::array() ) )
    {
        const double x = step.at( "x" ), y = step.at( "y" );
        const VECTOR2I pt( KiROUND( x * 1e6 ), KiROUND( y * 1e6 ) );
        const int here = router.GetCurrentLayer();
        int next = here;
        bool change = step.value( "via", false );
        if( step.contains( "layer" ) )
        {
            bool okL = false;
            const std::string lName = step.at( "layer" ).get<std::string>();
            PCB_LAYER_ID targetL = parseCopperLayer( board, lName, okL );
            if( !okL )
            {
                std::fprintf( stderr, "Invalid step layer: %s at step %d\n", lName.c_str(), i );
                lockGuard.restore();
                return 4;
            }
            next = iface.GetPNSLayerFromBoardLayer( targetL );
            if( next != here ) change = true;
        }
        else if( change )
        {
            int back = iface.GetPNSLayerFromBoardLayer( B_Cu );
            next = ( here == back ) ? iface.GetPNSLayerFromBoardLayer( F_Cu ) : back;
        }
        if( change )
        {
            sizes.ClearLayerPairs();
            sizes.AddLayerPair( here, next );
            sizes.SetViaType( VIATYPE::THROUGH );
            router.UpdateSizes( sizes );
            static const double nudgeOffsets[][2] = {
                {0,0}, {0.25,0}, {-0.25,0}, {0,0.25}, {0,-0.25},
                {0.4,0}, {-0.4,0}, {0,0.4}, {0,-0.4}
            };
            const size_t nOff = allowViaNudge ? ( sizeof( nudgeOffsets ) / sizeof( nudgeOffsets[0] ) ) : 1;
            bool switched = false;
            for( size_t oi = 0; oi < nOff; oi++ )
            {
                if( !router.IsPlacingVia() )
                    router.ToggleViaPlacement();
                VECTOR2I cand( KiROUND( ( x + nudgeOffsets[oi][0] ) * 1e6 ),
                               KiROUND( ( y + nudgeOffsets[oi][1] ) * 1e6 ) );
                if( !router.Move( cand, nullptr ) )
                    continue;
                // Check whether KiCad's LINE_PLACER actually placed a valid via with >= 1 segment BEFORE
                // calling FixRoute: if SegmentCount() == 0 && EndsWithVia(), KiCad's LINE_PLACER::FixRoute
                // (pns_line_placer.cpp:1608-1638) sets m_currentNode = nullptr and m_idle = true, causing
                // any subsequent Move() to abort with allocNodes.find(this) != allocNodes.end()!
                auto* lp = dynamic_cast<PNS::LINE_PLACER*>( router.Placer() );
                if( !lp || !lp->CurrentNode() )
                    break;
                const PNS::LINE tr = lp->Trace();
                if( !tr.EndsWithVia() || tr.SegmentCount() < 1 )
                    continue;
                const VECTOR2I viaPos = tr.Via().Pos();
                // FixRoute() returns realEnd (false for ordinary intermediate vias!). Never use pointer
                // inequality on CurrentNode() (freed-node address reuse makes it nondeterministic) and
                // never call UndoLastSegment() inside a shove retry loop.
                const bool routeFinished = router.FixRoute( cand, nullptr, false, false );
                if( routeFinished )
                {
                    // LINE_PLACER set m_idle=true (and possibly m_currentNode=nullptr) on an intermediate
                    // via step — never continue the step loop on a finished/null placer!
                    break;
                }
                if( !lp->CurrentNode() )
                    break;
                if( router.SwitchLayer( next ) && router.GetCurrentLayer() == next )
                {
                    placedVias.push_back( viaPos );
                    switched = true;
                    break;
                }
                // If FixRoute consumed the via placement (clearing IsPlacingVia()), do NOT continue
                // nudging on a mutated shove state; StopRouting() below discards uncommitted nodes cleanly.
                if( !router.IsPlacingVia() )
                    break;
            }
            if( router.IsPlacingVia() )
                router.ToggleViaPlacement();
            if( !switched )
            {
                emitPnsFailureJson( board, iface, router, "switch_layer", i, pt, here, iface.allowedNets, shove,
                                    "Single switch layer failed" );
                std::fprintf( stderr, "Single switch layer failed at step %d\n", i );
                emitPnsResult( false, 1, "switch_layer" );
                router.StopRouting();
                lockGuard.restore();
                return 1;
            }
        }
        else
        {
            auto* lpStep = dynamic_cast<PNS::LINE_PLACER*>( router.Placer() );
            if( ( lpStep && !lpStep->CurrentNode() ) || !router.Move( pt, nullptr ) )
            {
                emitPnsFailureJson( board, iface, router, "step", i, pt, here, iface.allowedNets, shove,
                                    "Single move failed" );
                std::fprintf( stderr, "Single move failed at step %d\n", i );
                emitPnsResult( false, 1, "step" );
                router.StopRouting();
                lockGuard.restore();
                return 1;
            }
            if( router.FixRoute( pt, nullptr, false, false ) )
            {
                // Intermediate step prematurely finished placer; never continue with null node
                auto* lpPost = dynamic_cast<PNS::LINE_PLACER*>( router.Placer() );
                if( lpPost && !lpPost->CurrentNode() )
                    break;
            }
        }
        i++;
    }

    const int finalLayer = ( router.GetCurrentLayer() >= 0 ) ? router.GetCurrentLayer() : endEp.layer;
    VECTOR2I bestHeadPos = endEp.pos;
    double bestHeadDist = 1e18;
    auto reachedTarget = [&]( const VECTOR2I& head ) -> bool {
        const double d = ( head - endEp.pos ).EuclideanNorm();
        if( d < bestHeadDist )
        {
            bestHeadDist = d;
            bestHeadPos = head;
        }
        if( d <= 50000.0 )
            return true;
        if( endEp.boardItem && endEp.boardItem->Type() == PCB_PAD_T )
        {
            auto* endPad = static_cast<PAD*>( endEp.boardItem );
            if( padShapeTouchesPoint( endPad, static_cast<PCB_LAYER_ID>( finalLayer ), head, 50000 ) )
                return true;
        }
        return false;
    };
    // Try both KiCad native 45-degree postures (default + FlipPosture, matching KiCad's '/' key) before failing arrival!
    // Never silently FixRoute a partial stub that stopped short of the target (which masked the real obstacle as anchor_unattached).
    auto tryArrive = [&]() -> bool {
        if( router.Move( endEp.pos, endEp.item ) )
        {
            const VECTOR2I head = router.Placer() ? router.Placer()->CurrentEnd() : endEp.pos;
            if( reachedTarget( head ) && router.FixRoute( endEp.pos, endEp.item, true, false ) )
                return true;
        }
        router.FlipPosture();
        if( router.Move( endEp.pos, endEp.item ) )
        {
            const VECTOR2I head = router.Placer() ? router.Placer()->CurrentEnd() : endEp.pos;
            if( reachedTarget( head ) && router.FixRoute( endEp.pos, endEp.item, true, false ) )
                return true;
        }
        router.FlipPosture();
        return false;
    };
    if( !tryArrive() )
    {
        emitPnsFailureJson( board, iface, router, "arrive", i, bestHeadPos, finalLayer,
                            iface.allowedNets, shove, "Single arrival blocked before " + endEp.label );
        std::fprintf( stderr, "Single arrival blocked before %s (head at %.3f,%.3f, %.3f mm short)\n",
                      endEp.label.c_str(), bestHeadPos.x / 1e6, bestHeadPos.y / 1e6, bestHeadDist / 1e6 );
        emitPnsResult( false, 1, "arrive", endEp.label );
        router.StopRouting();
        lockGuard.restore();
        return 1;
    }
    router.CommitRouting();
    lockGuard.restore();

    if( iface.refused )
    {
        emitPnsFailureJson( board, iface, router, "refused", i, endEp.pos, finalLayer,
                            iface.allowedNets, shove, "Mutation refused by lock policy" );
        emitPnsResult( false, 1, "refused" );
        return 1;
    }

    board->BuildConnectivity();
    // Re-resolve live BOARD_CONNECTED_ITEM* for coordinate endpoints using exact 0 nm physical copper contact
    // on `ep.layer` (Commit D1-fix5: NO 30 um air-gap tolerance, NO off-layer blind via match!). Pads are immutable.
    auto findLiveAnchor = [&]( const SingleEndpoint& ep, bool isCoord ) -> BOARD_CONNECTED_ITEM* {
        if( !isCoord ) return ep.boardItem;
        for( FOOTPRINT* fp : board->Footprints() )
            for( PAD* p : fp->Pads() )
                if( p->GetNetCode() == netCode && padShapeTouchesPoint( p, ep.layer, ep.pos, 0 ) )
                    return p;
        for( PCB_TRACK* tr : board->Tracks() )
        {
            if( tr->GetNetCode() != netCode ) continue;
            if( tr->Type() == PCB_VIA_T )
            {
                auto* v = static_cast<PCB_VIA*>( tr );
                if( v->IsOnLayer( ep.layer )
                    && ( v->GetPosition() - ep.pos ).EuclideanNorm() <= (double) ( v->GetWidth( ep.layer ) / 2 ) )
                    return v;
            }
            else if( ( tr->Type() == PCB_TRACE_T || tr->Type() == PCB_ARC_T ) && tr->GetLayer() == ep.layer )
            {
                if( pointTouchesTrack( ep.pos, ep.layer, tr, 0 ) ) return tr;
            }
        }
        return nullptr;
    };
    BOARD_CONNECTED_ITEM* liveStart = findLiveAnchor( startEp, hasStartAt );
    BOARD_CONNECTED_ITEM* liveEnd = findLiveAnchor( endEp, hasEndAt );
    const auto connected = liveStart ? board->GetConnectivity()->GetConnectedItems( liveStart )
                                     : std::vector<BOARD_CONNECTED_ITEM*>{};
    if( !liveStart || !liveEnd || std::find( connected.begin(), connected.end(), liveEnd ) == connected.end() )
    {
        const std::string badAnchor = !liveStart ? startEp.label : endEp.label;
        emitPnsFailureJson( board, iface, router, "connect", i, endEp.pos, finalLayer,
                            iface.allowedNets, shove,
                            "Single route did not connect " + startEp.label + " to " + endEp.label );
        std::fprintf( stderr, "Single route did not connect %s to %s\n", startEp.label.c_str(), endEp.label.c_str() );
        emitPnsResult( false, 3, "anchor_unattached", badAnchor );
        return 3;
    }

    if( !saveBoardSafe( output, board ) )
        return 5;

    nlohmann::json okResult = {
        { "committed", true },
        { "exit", 0 },
        { "added", iface.addedCount },
        { "updated", iface.updatedCount },
        { "removed", iface.removedCount },
        { "collateral", iface.collateralCount },
    };
    std::fprintf( stderr, "PNS_RESULT: %s\n", okResult.dump().c_str() );
    std::string viaInfo;
    if( !placedVias.empty() )
    {
        viaInfo = " vias=[";
        for( size_t vi = 0; vi < placedVias.size(); vi++ )
        {
            char buf[48];
            std::snprintf( buf, sizeof( buf ), "%s%.3f,%.3f", vi ? ";" : "",
                           (double) placedVias[vi].x / 1e6, (double) placedVias[vi].y / 1e6 );
            viaInfo += buf;
        }
        viaInfo += "]";
    }
    std::fprintf( stderr, "OK added=%d updated=%d removed=%d collateral=%d%s\n",
                  iface.addedCount, iface.updatedCount, iface.removedCount, iface.collateralCount,
                  viaInfo.c_str() );
    return 0;
}

static int headlessDragItem( BOARD* board, const char* netName, const char* output, const char* configFile )
{
    nlohmann::json plan;
    {
        std::ifstream input( configFile );
        input >> plan;
    }
    const wxString targetNetWx = wxString::FromUTF8( netName );
    NETINFO_ITEM* netInfo = board->FindNet( targetNetWx );
    if( !netInfo )
    {
        std::fprintf( stderr, "Drag unknown net %s\n", netName );
        return 4;
    }
    const int netCode = netInfo->GetNetCode();

    const double atX = plan.at( "at" ).at( 0 ).get<double>();
    const double atY = plan.at( "at" ).at( 1 ).get<double>();
    const double toX = plan.at( "to" ).at( 0 ).get<double>();
    const double toY = plan.at( "to" ).at( 1 ).get<double>();
    const std::string layerName = plan.at( "layer" ).get<std::string>();
    bool okL = false;
    const PCB_LAYER_ID bl = parseCopperLayer( board, layerName, okL );
    if( !okL )
    {
        std::fprintf( stderr, "Drag invalid layer %s\n", layerName.c_str() );
        return 4;
    }
    const bool shove = plan.value( "shove", true );
    const std::string kindWant = plan.value( "kind", std::string( "any" ) ); // "track" | "via" | "any"

    std::unordered_set<std::string> lockedNets;
    if( plan.contains( "lockedNets" ) && plan["lockedNets"].is_array() )
        for( const auto& ln : plan["lockedNets"] )
            lockedNets.insert( ln.get<std::string>() );

    const VECTOR2I startPt( KiROUND( atX * 1e6 ), KiROUND( atY * 1e6 ) );
    const VECTOR2I targetPt( KiROUND( toX * 1e6 ), KiROUND( toY * 1e6 ) );

    // Locate the nearest track segment or via on this net & layer within 0.40 mm of startPt
    BOARD_CONNECTED_ITEM* picked = nullptr;
    VECTOR2I grabPt = startPt;
    double bestDist = 400000.0; // 0.40 mm
    bool pickedIsVia = false;
    for( PCB_TRACK* tr : board->Tracks() )
    {
        if( tr->GetNetCode() != netCode || tr->IsLocked() ) continue;
        if( tr->Type() == PCB_VIA_T && ( kindWant == "any" || kindWant == "via" ) )
        {
            double d = ( tr->GetPosition() - startPt ).EuclideanNorm();
            if( d < bestDist )
            {
                bestDist = d;
                picked = tr;
                grabPt = tr->GetPosition();
                pickedIsVia = true;
            }
        }
        else if( tr->Type() == PCB_TRACE_T && tr->GetLayer() == bl && ( kindWant == "any" || kindWant == "track" ) )
        {
            SEG seg( tr->GetStart(), tr->GetEnd() );
            VECTOR2I np = seg.NearestPoint( startPt );
            double d = ( np - startPt ).EuclideanNorm();
            if( d < bestDist )
            {
                bestDist = d;
                picked = tr;
                grabPt = np;
                pickedIsVia = false;
            }
        }
    }
    if( !picked )
    {
        std::fprintf( stderr, "Drag no movable %s on %s/%s near (%.3f,%.3f)\n",
                      kindWant.c_str(), netName, layerName.c_str(), atX, atY );
        return 4;
    }

    HEADLESS_PNS_IFACE iface;
    iface.targetBoard = board;
    iface.allowedNets = { netCode };
    iface.allowShove = shove;

    LockGuard lockGuard;
    lockGuard.lockOthers( board, iface.allowedNets, lockedNets, !shove );

    PNS::ROUTING_SETTINGS settings( nullptr, "" );
    settings.SetMode( shove ? PNS::RM_Shove : PNS::RM_Walkaround );
    settings.SetAllowDRCViolations( false );
    settings.SetOptimizerEffort( PNS::OE_MEDIUM );
    settings.SetFreeAngleMode( false );

    PNS::ROUTER router;
    iface.SetBoard( board );
    router.SetInterface( &iface );
    router.LoadSettings( &settings );
    router.SetMode( PNS::PNS_MODE_ROUTE_SINGLE );
    router.SyncWorld();

    PNS::ITEM* pnsItem = router.GetWorld()->FindItemByParent( picked );
    if( !pnsItem )
    {
        std::fprintf( stderr, "Drag could not map picked item into PNS world\n" );
        lockGuard.restore();
        return 4;
    }

    const int pnsLayer = iface.GetPNSLayerFromBoardLayer( bl );
    const int dragMode = pickedIsVia ? PNS::DM_VIA : PNS::DM_SEGMENT;
    if( !router.StartDragging( grabPt, pnsItem, dragMode ) )
    {
        emitPnsFailureJson( board, iface, router, "drag_start", -1, grabPt, pnsLayer, iface.allowedNets, shove,
                            "StartDragging refused" );
        lockGuard.restore();
        return 1;
    }

    // Step incrementally (~0.4 mm per step) so KiCad's shover pushes adjacent traces smoothly
    const VECTOR2I delta = targetPt - grabPt;
    const double totalDist = delta.EuclideanNorm();
    const int nSteps = std::max( 1, std::min( 30, (int) std::ceil( totalDist / 400000.0 ) ) );
    bool reachedAll = true;
    int failedStep = -1;
    VECTOR2I lastFailedPt = targetPt;
    for( int s = 1; s <= nSteps; ++s )
    {
        const double t = (double) s / (double) nSteps;
        VECTOR2I cur( grabPt.x + KiROUND( delta.x * t ), grabPt.y + KiROUND( delta.y * t ) );
        if( !router.Move( cur, nullptr ) )
        {
            reachedAll = false;
            failedStep = s;
            lastFailedPt = cur;
            break;
        }
    }

    if( !reachedAll )
    {
        emitPnsFailureJson( board, iface, router, "drag_move", failedStep, lastFailedPt, pnsLayer,
                            iface.allowedNets, shove, "Drag blocked before reaching target" );
        router.StopRouting();
        lockGuard.restore();
        return 1;
    }

    if( !router.FixRoute( targetPt, nullptr, false, false ) )
    {
        emitPnsFailureJson( board, iface, router, "drag_fix", nSteps, targetPt, pnsLayer,
                            iface.allowedNets, shove, "Drag FixRoute failed" );
        router.StopRouting();
        lockGuard.restore();
        return 1;
    }

    router.CommitRouting();
    lockGuard.restore();

    if( iface.refused || ( iface.addedCount + iface.updatedCount + iface.removedCount ) == 0 )
    {
        emitPnsFailureJson( board, iface, router, iface.refused ? "refused" : "drag_noop", nSteps, targetPt,
                            pnsLayer, iface.allowedNets, shove,
                            iface.refused ? "Drag refused by lock policy" : "Drag produced no geometry change" );
        return 1;
    }

    std::fprintf( stderr, "DRAG_OK added=%d updated=%d removed=%d collateral=%d\n",
                  iface.addedCount, iface.updatedCount, iface.removedCount, iface.collateralCount );
    PCB_IO_MGR::Save( PCB_IO_MGR::KICAD_SEXP, wxString::FromUTF8( output ), board );
    return 0;
}

static int headlessOptimizeBoard( BOARD* board, const char* output, const char* configFile )
{
    std::unordered_set<std::string> targetNets;
    if( configFile )
    {
        nlohmann::json cfg;
        std::ifstream input( configFile );
        input >> cfg;
        if( cfg.contains( "nets" ) && cfg["nets"].is_array() )
            for( const auto& n : cfg["nets"] )
                targetNets.insert( n.get<std::string>() );
    }

    std::vector<int> netCodes;
    std::unordered_set<int> seenCodes;
    for( PCB_TRACK* tr : board->Tracks() )
    {
        if( tr->Type() != PCB_TRACE_T || tr->IsLocked() ) continue;
        int code = tr->GetNetCode();
        if( code <= 0 ) continue;
        std::string nm = tr->GetNetname().ToStdString( wxConvUTF8 );
        if( !targetNets.empty() && !targetNets.count( nm ) ) continue;
        if( seenCodes.insert( code ).second )
            netCodes.push_back( code );
    }

    int optimizedLines = 0;
    int segsBefore = (int) board->Tracks().size();

    for( int code : netCodes )
    {
        HEADLESS_PNS_IFACE iface;
        iface.targetBoard = board;
        iface.allowedNets = { code };
        iface.allowShove = false;

        LockGuard lockGuard;
        lockGuard.lockOthers( board, iface.allowedNets, {}, true );

        PNS::ROUTING_SETTINGS settings( nullptr, "" );
        settings.SetMode( PNS::RM_Walkaround );
        settings.SetAllowDRCViolations( false );

        PNS::ROUTER router;
        iface.SetBoard( board );
        router.SetInterface( &iface );
        router.LoadSettings( &settings );
        router.SyncWorld();

        PNS::NODE* world = router.GetWorld();
        PNS::TOPOLOGY topo( world );
        std::vector<PNS::SEGMENT*> segs;
        for( PCB_TRACK* tr : board->Tracks() )
        {
            if( tr->Type() != PCB_TRACE_T || tr->GetNetCode() != code || tr->IsLocked() ) continue;
            if( auto* it = world->FindItemByParent( tr ) )
                if( it->OfKind( PNS::ITEM::SEGMENT_T ) )
                    segs.push_back( static_cast<PNS::SEGMENT*>( it ) );
        }

        // Collect pad (with full pad radius!) and via anchors on this net so optimizer never detaches pads, vias, or T-junctions
        struct Anchor { VECTOR2I pos; int64_t r; };
        std::vector<Anchor> netAnchors;
        for( PAD* pad : board->GetPads() )
            if( pad->GetNetCode() == code )
            {
                const BOX2I bb = pad->GetBoundingBox();
                int64_t halfMax = std::max<int64_t>( bb.GetWidth(), bb.GetHeight() ) / 2 + 400000;
                netAnchors.push_back( { pad->GetPosition(), halfMax } );
            }
        for( PCB_TRACK* tr : board->Tracks() )
            if( tr->Type() == PCB_VIA_T && tr->GetNetCode() == code )
                netAnchors.push_back( { tr->GetPosition(), tr->GetWidth() / 2 + 400000 } );

        // Track endpoint counts per layer+point so any T-junction (degree >= 3) or midpoint T-tap is preserved
        std::vector<std::pair<int, VECTOR2I>> segEndpoints;
        for( PCB_TRACK* tr : board->Tracks() )
        {
            if( tr->Type() != PCB_TRACE_T || tr->GetNetCode() != code ) continue;
            int pl = iface.GetPNSLayerFromBoardLayer( tr->GetLayer() );
            segEndpoints.push_back( { pl, tr->GetStart() } );
            segEndpoints.push_back( { pl, tr->GetEnd() } );
        }

        std::unordered_set<PNS::SEGMENT*> visited;
        PNS::NODE* branch = world->Branch();
        bool changed = false;
        for( PNS::SEGMENT* seg : segs )
        {
            if( visited.count( seg ) ) continue;
            PNS::LINE line = branch->AssembleLine( seg );
            if( line.SegmentCount() < 2 ) continue;
            for( auto* ls : line.Links() )
                if( ls && ls->OfKind( PNS::ITEM::SEGMENT_T ) )
                    visited.insert( static_cast<PNS::SEGMENT*>( ls ) );
            // Safety: skip lines whose interior touches any pad, via, T-junction (joint degree > 2), or midpoint T-tap
            bool touchesInteriorAnchor = false;
            const auto& cl = line.CLine();
            const int64_t guardR = std::max<int64_t>( line.Width(), 400000 ); // >= 0.4mm
            const int lineLayer = line.Layer();
            for( int k = 1; k + 1 < cl.PointCount() && !touchesInteriorAnchor; ++k )
            {
                const VECTOR2I& v = cl.CPoint( k );
                const PNS::JOINT* jt = branch->FindJoint( v, lineLayer, line.Net() );
                if( !jt || jt->LinkCount() != 2 )
                {
                    touchesInteriorAnchor = true;
                    break;
                }
                for( const Anchor& a : netAnchors )
                {
                    if( ( v - a.pos ).EuclideanNorm() <= std::max<int64_t>( guardR, a.r ) )
                    {
                        touchesInteriorAnchor = true;
                        break;
                    }
                }
            }
            // Also guard against interior segments crossing a pad/via (e.g. oblong pads) or midpoint T-taps
            for( int s = 0; s < cl.SegmentCount() && !touchesInteriorAnchor; ++s )
            {
                const SEG segS = cl.CSegment( s );
                for( const Anchor& a : netAnchors )
                {
                    if( ( a.pos - cl.CPoint( 0 ) ).EuclideanNorm() <= a.r
                        || ( a.pos - cl.CLastPoint() ).EuclideanNorm() <= a.r )
                        continue;
                    if( segS.Distance( a.pos ) <= a.r )
                    {
                        touchesInteriorAnchor = true;
                        break;
                    }
                }
                for( const auto& ep : segEndpoints )
                {
                    if( ep.first != lineLayer ) continue;
                    const VECTOR2I& p = ep.second;
                    if( p == cl.CPoint( 0 ) || p == cl.CLastPoint() ) continue;
                    bool ownVertex = false;
                    for( int k = 1; k + 1 < cl.PointCount(); ++k )
                        if( cl.CPoint( k ) == p ) { ownVertex = true; break; }
                    if( ownVertex ) continue;
                    if( segS.Distance( p ) <= guardR )
                    {
                        touchesInteriorAnchor = true;
                        break;
                    }
                }
            }
            if( touchesInteriorAnchor ) continue;

            PNS::LINE opt( line );
            int effort = PNS::OPTIMIZER::MERGE_SEGMENTS | PNS::OPTIMIZER::MERGE_OBTUSE
                         | PNS::OPTIMIZER::MERGE_COLINEAR | PNS::OPTIMIZER::KEEP_TOPOLOGY;
            if( PNS::OPTIMIZER::Optimize( &opt, effort, branch )
                && opt.CLine().PointCount() >= 2
                && opt.CLine().CPoint( 0 ) == cl.CPoint( 0 )
                && opt.CLine().CLastPoint() == cl.CLastPoint()
                && ( opt.SegmentCount() < line.SegmentCount()
                     || opt.CLine().Length() + 1000 < cl.Length() ) )
            {
                branch->Remove( &line );
                branch->Add( opt );
                changed = true;
                optimizedLines++;
            }
        }
        if( changed && !iface.refused )
            router.CommitRouting( branch );
        else
            delete branch;
        lockGuard.restore();
    }

    int segsAfter = (int) board->Tracks().size();
    std::fprintf( stderr, "OPTIMIZE nets=%zu lines=%d tracksBefore=%d tracksAfter=%d\n",
                  netCodes.size(), optimizedLines, segsBefore, segsAfter );
    PCB_IO_MGR::Save( PCB_IO_MGR::KICAD_SEXP, wxString::FromUTF8( output ), board );
    return 0;
}

static int headlessTuneNet( BOARD* board, const char* netName, const char* output, const char* configFile )
{
    nlohmann::json cfg = nlohmann::json::object();
    if( configFile )
    {
        std::ifstream input( configFile );
        input >> cfg;
    }
    const std::string mode = cfg.value( "mode", "skew" ); // "single" | "diff_pair" | "skew"
    const bool hasAt = cfg.contains( "atXMm" ) && cfg.contains( "atYMm" );
    const VECTOR2I atPt( hasAt ? KiROUND( cfg.at( "atXMm" ).get<double>() * 1e6 ) : 0,
                         hasAt ? KiROUND( cfg.at( "atYMm" ).get<double>() * 1e6 ) : 0 );
    const long long targetNm = ( mode == "skew" )
        ? (long long) KiROUND( cfg.value( "targetSkewMm", 0.0 ) * 1e6 )
        : ( cfg.contains( "targetLengthMm" )
            ? (long long) KiROUND( cfg.at( "targetLengthMm" ).get<double>() * 1e6 )
            : 0LL );

    int targetCode = -1;
    PCB_TRACK* firstTrack = nullptr;
    for( PCB_TRACK* tr : board->Tracks() )
    {
        if( tr->Type() != PCB_TRACE_T ) continue;
        if( tr->GetNetname() == wxString::FromUTF8( netName ) )
        {
            targetCode = tr->GetNetCode();
            firstTrack = tr;
            break;
        }
    }
    if( targetCode <= 0 || !firstTrack )
        return 4;

    std::unordered_set<int> allowed = { targetCode };
    if( mode == "diff_pair" || mode == "skew" )
    {
        int np = 0, nn = 0;
        if( DRC_ENGINE::IsNetADiffPair( board, firstTrack->GetNet(), np, nn ) )
        {
            allowed.insert( np );
            allowed.insert( nn );
        }
    }

    HEADLESS_PNS_IFACE iface;
    iface.targetBoard = board;
    iface.allowedNets = allowed;
    iface.allowShove = false;

    LockGuard lockGuard;
    lockGuard.lockOthers( board, iface.allowedNets, {}, true );

    PNS::ROUTING_SETTINGS settings( nullptr, "" );
    settings.SetMode( PNS::RM_Walkaround );
    settings.SetAllowDRCViolations( false );

    PNS::ROUTER router;
    iface.SetBoard( board );
    router.SetInterface( &iface );
    router.LoadSettings( &settings );
    if( mode == "single" )
        router.SetMode( PNS::PNS_MODE_TUNE_SINGLE );
    else if( mode == "diff_pair" )
        router.SetMode( PNS::PNS_MODE_TUNE_DIFF_PAIR );
    else
        router.SetMode( PNS::PNS_MODE_TUNE_DIFF_PAIR_SKEW );
    router.SyncWorld();

    auto segKey = []( PCB_TRACK* tr ) -> std::string {
        const VECTOR2I a = tr->GetStart();
        const VECTOR2I b = tr->GetEnd();
        const bool flip = ( b.x < a.x ) || ( b.x == a.x && b.y < a.y );
        const VECTOR2I p0 = flip ? b : a;
        const VECTOR2I p1 = flip ? a : b;
        return std::to_string( (int) tr->GetLayer() ) + ":" + std::to_string( p0.x / 1000 ) + ","
               + std::to_string( p0.y / 1000 ) + "-" + std::to_string( p1.x / 1000 ) + ","
               + std::to_string( p1.y / 1000 );
    };

    auto applySettings = [&]( PNS::MEANDER_PLACER_BASE* mp, bool singleSided, PNS::MEANDER_SIDE initSide ) {
        PNS::MEANDER_SETTINGS ms = mp->MeanderSettings();
        if( cfg.contains( "targetLengthMm" ) )
            ms.SetTargetLength( (long long) KiROUND( cfg.at( "targetLengthMm" ).get<double>() * 1e6 ) );
        if( cfg.contains( "targetSkewMm" ) )
            ms.SetTargetSkew( KiROUND( cfg.at( "targetSkewMm" ).get<double>() * 1e6 ) );
        if( cfg.contains( "minAmpMm" ) )
            ms.m_minAmplitude = KiROUND( cfg.at( "minAmpMm" ).get<double>() * 1e6 );
        if( cfg.contains( "maxAmpMm" ) )
            ms.m_maxAmplitude = KiROUND( cfg.at( "maxAmpMm" ).get<double>() * 1e6 );
        if( cfg.contains( "spacingMm" ) )
            ms.m_spacing = KiROUND( cfg.at( "spacingMm" ).get<double>() * 1e6 );
        ms.m_singleSided = singleSided;
        ms.m_initialSide = initSide;
        mp->UpdateSettings( ms );
    };

    struct Combo { bool singleSided; PNS::MEANDER_SIDE side; };
    const std::vector<Combo> combos = ( mode == "skew" )
        ? std::vector<Combo>{
              { true,  PNS::MEANDER_SIDE_LEFT  },
              { true,  PNS::MEANDER_SIDE_RIGHT },
              { false, PNS::MEANDER_SIDE_LEFT  },
              { false, PNS::MEANDER_SIDE_RIGHT } }
        : std::vector<Combo>{
              { false, PNS::MEANDER_SIDE_LEFT  },
              { false, PNS::MEANDER_SIDE_RIGHT },
              { true,  PNS::MEANDER_SIDE_LEFT  },
              { true,  PNS::MEANDER_SIDE_RIGHT } };

    std::unordered_set<std::string> exhaustedSegs;
    int passesCommitted = 0;
    int triedSegs = 0;
    bool reachedTarget = false;
    bool hasBaseMeasure = false;
    long long initialResultNm = 0;
    long long lastResultNm = 0;
    PNS::MEANDER_PLACER_BASE::TUNING_STATUS lastStatus = PNS::MEANDER_PLACER_BASE::TOO_SHORT;
    constexpr long long minGainNm = 5000;    // 0.005 mm
    constexpr long long tunedTolNm = 15000;  // 0.015 mm

    for( int pass = 0; pass < 16 && !reachedTarget; ++pass )
    {
        std::vector<PCB_TRACK*> netSegs;
        for( PCB_TRACK* tr : board->Tracks() )
        {
            if( tr->Type() != PCB_TRACE_T ) continue;
            if( tr->GetNetCode() != targetCode ) continue;
            if( exhaustedSegs.count( segKey( tr ) ) ) continue;
            netSegs.push_back( tr );
        }
        if( netSegs.empty() )
            break;

        if( hasAt )
        {
            // Strict weak ordering (transitive, cycle-free): 0.25 mm quantized distance bin asc,
            // then segment length desc, then exact distance asc, then deterministic segment key.
            std::sort( netSegs.begin(), netSegs.end(), [&]( PCB_TRACK* a, PCB_TRACK* b ) {
                const double da = ( SEG( a->GetStart(), a->GetEnd() ).NearestPoint( atPt ) - atPt ).EuclideanNorm();
                const double db = ( SEG( b->GetStart(), b->GetEnd() ).NearestPoint( atPt ) - atPt ).EuclideanNorm();
                const long long binA = static_cast<long long>( std::floor( da / 250000.0 ) );
                const long long binB = static_cast<long long>( std::floor( db / 250000.0 ) );
                if( binA != binB )
                    return binA < binB;
                const double la = a->GetLength();
                const double lb = b->GetLength();
                if( la != lb )
                    return la > lb;
                if( da != db )
                    return da < db;
                return segKey( a ) < segKey( b );
            } );
        }
        else
        {
            // Longest straight segment first with deterministic tie-break
            std::sort( netSegs.begin(), netSegs.end(), [&]( PCB_TRACK* a, PCB_TRACK* b ) {
                const double la = a->GetLength();
                const double lb = b->GetLength();
                if( la != lb )
                    return la > lb;
                return segKey( a ) < segKey( b );
            } );
        }

        bool committedThisPass = false;
        for( PCB_TRACK* tr : netSegs )
        {
            const std::string key = segKey( tr );
            if( tr->GetLength() < 400000.0 && netSegs.size() > 1 )
            {
                exhaustedSegs.insert( key );
                continue;
            }
            auto* item = router.GetWorld()->FindItemByParent( tr );
            if( !item )
            {
                exhaustedSegs.insert( key );
                continue;
            }
            const int layer = iface.GetPNSLayerFromBoardLayer( tr->GetLayer() );
            const VECTOR2I p0 = tr->GetStart();
            const VECTOR2I p1 = tr->GetEnd();
            const VECTOR2I d = p1 - p0;
            const double dlen = std::hypot( (double) d.x, (double) d.y );
            if( dlen < 1000.0 )
            {
                exhaustedSegs.insert( key );
                continue;
            }
            const VECTOR2I perp( KiROUND( -d.y / dlen * 1.5e6 ), KiROUND( d.x / dlen * 1.5e6 ) );

            ++triedSegs;
            if( !router.StartRouting( p0, item, layer ) )
            {
                exhaustedSegs.insert( key );
                continue;
            }
            auto* mp = dynamic_cast<PNS::MEANDER_PLACER_BASE*>( router.Placer() );
            if( !mp )
            {
                router.StopRouting();
                exhaustedSegs.insert( key );
                continue;
            }

            applySettings( mp, combos[0].singleSided, combos[0].side );
            const long long baseRes = mp->TuningLengthResult();
            const long long baseErr = std::llabs( baseRes - targetNm );
            if( !hasBaseMeasure )
            {
                initialResultNm = baseRes;
                lastResultNm = baseRes;
                hasBaseMeasure = true;
            }
            if( mp->TuningStatus() == PNS::MEANDER_PLACER_BASE::TUNED || baseErr <= tunedTolNm )
            {
                lastResultNm = baseRes;
                lastStatus = PNS::MEANDER_PLACER_BASE::TUNED;
                reachedTarget = true;
                router.StopRouting();
                break;
            }

            // Evaluate BOTH sides and single/double-sided meander configurations across the FULL
            // segment (p0 -> p1) before committing; never commit a zero-gain straight sweep!
            bool foundBetter = false;
            Combo bestCombo = combos[0];
            VECTOR2I bestSweepPt = p1;
            long long bestErr = baseErr;
            long long bestRes = baseRes;
            PNS::MEANDER_PLACER_BASE::TUNING_STATUS bestStatus = mp->TuningStatus();

            for( const Combo& c : combos )
            {
                applySettings( mp, c.singleSided, c.side );
                const VECTOR2I sweepPt = ( c.side == PNS::MEANDER_SIDE_LEFT ) ? ( p1 + perp ) : ( p1 - perp );
                router.Move( sweepPt, nullptr );
                const long long candRes = mp->TuningLengthResult();
                const long long candErr = std::llabs( candRes - targetNm );
                const auto candStatus = mp->TuningStatus();
                const bool strictlyCloser = ( candErr + minGainNm < baseErr );
                const bool beatsBest = strictlyCloser && (
                    !foundBetter
                    || ( candStatus == PNS::MEANDER_PLACER_BASE::TUNED && bestStatus != PNS::MEANDER_PLACER_BASE::TUNED )
                    || ( ( candStatus == bestStatus ) && candErr < bestErr )
                );
                if( beatsBest )
                {
                    foundBetter = true;
                    bestCombo = c;
                    bestSweepPt = sweepPt;
                    bestErr = candErr;
                    bestRes = candRes;
                    bestStatus = candStatus;
                    if( bestStatus == PNS::MEANDER_PLACER_BASE::TUNED && bestErr <= tunedTolNm )
                        break;
                }
            }

            exhaustedSegs.insert( key );
            if( foundBetter )
            {
                applySettings( mp, bestCombo.singleSided, bestCombo.side );
                router.Move( bestSweepPt, nullptr );
                const int addedBefore = iface.addedCount;
                if( router.FixRoute( bestSweepPt, nullptr, true, false ) )
                {
                    router.CommitRouting();
                    if( !iface.refused && iface.addedCount > addedBefore )
                    {
                        ++passesCommitted;
                        lastResultNm = bestRes;
                        lastStatus = bestStatus;
                        committedThisPass = true;
                        router.SyncWorld();
                        if( bestStatus == PNS::MEANDER_PLACER_BASE::TUNED || bestErr <= tunedTolNm )
                            reachedTarget = true;
                        break; // Re-collect remaining straight segments on updated board
                    }
                }
            }
            router.StopRouting();
        }
        if( !committedThisPass )
            break;
    }

    lockGuard.restore();
    const char* statusStr = ( lastStatus == PNS::MEANDER_PLACER_BASE::TUNED ) ? "TUNED"
        : ( lastStatus == PNS::MEANDER_PLACER_BASE::TOO_LONG ? "TOO_LONG" : "TOO_SHORT" );
    if( passesCommitted == 0 )
    {
        std::fprintf( stderr, "TUNE failed for %s (mode=%s baseResultMm=%.3f targetMm=%.3f triedSegs=%d status=%s)\n",
                      netName, mode.c_str(), (double) initialResultNm / 1e6, (double) targetNm / 1e6,
                      triedSegs, statusStr );
        return 1;
    }
    std::fprintf( stderr, "TUNE OK %s mode=%s passes=%d resultMm=%.3f->%.3f targetMm=%.3f status=%s added=%d removed=%d\n",
                  netName, mode.c_str(), passesCommitted,
                  (double) initialResultNm / 1e6, (double) lastResultNm / 1e6,
                  (double) targetNm / 1e6, statusStr, iface.addedCount, iface.removedCount );
    PCB_IO_MGR::Save( PCB_IO_MGR::KICAD_SEXP, wxString::FromUTF8( output ), board );
    return 0;
}
