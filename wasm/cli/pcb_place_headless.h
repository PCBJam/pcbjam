// Headless counterpart of moving a footprint in pcbnew. The caller writes to a
// candidate, then applies the room's normal revision check.
#pragma once
#include <cmath>
#include <fstream>
#include <map>
#include <set>
#include <string>
#include <vector>
#include <nlohmann/json.hpp>
#include <board.h>
#include <footprint.h>
#include <pcb_io/pcb_io_mgr.h>

static int PlaceHeadlessFootprints( BOARD& aBoard, const char* aMovesPath, const char* aOutput )
{
    try
    {
        std::ifstream input( aMovesPath );
        const auto moves = nlohmann::json::parse( input );

        if( !moves.is_array() || moves.empty() || moves.size() > 64 )
            throw std::runtime_error( "Expected 1 to 64 footprint moves" );

        std::map<std::string, std::vector<FOOTPRINT*>> parts;
        for( FOOTPRINT* fp : aBoard.Footprints() )
            parts[fp->GetReference().ToStdString( wxConvUTF8 )].push_back( fp );

        std::set<std::string> seen;
        for( const auto& move : moves )
        {
            const std::string ref = move.at( "ref" ).get<std::string>();
            const double x = move.at( "x" ).get<double>(), y = move.at( "y" ).get<double>();
            const double rot = move.at( "rot" ).get<double>();
            const std::string side = move.value( "side", std::string{} );
            const auto it = parts.find( ref );

            if( ref.empty() || it == parts.end() || it->second.size() != 1 || !seen.insert( ref ).second )
                throw std::runtime_error( "Missing, ambiguous or repeated footprint " + ref );

            FOOTPRINT* fp = it->second.front();
            if( fp->IsLocked() )
                throw std::runtime_error( "Locked footprint " + ref );

            if( !std::isfinite( x ) || !std::isfinite( y ) || std::abs( x ) > 2000 ||
                std::abs( y ) > 2000 || !std::isfinite( rot ) || std::abs( rot ) > 360 ||
                ( !side.empty() && side != "F" && side != "B" ) )
                throw std::runtime_error( "Invalid footprint pose for " + ref );

            if( !side.empty() && ( side == "B" ) != ( fp->GetLayer() == B_Cu ) )
                fp->Flip( fp->GetPosition(), FLIP_DIRECTION::LEFT_RIGHT );

            fp->SetOrientationDegrees( rot );
            fp->SetPosition( VECTOR2I( pcbIUScale.mmToIU( x ), pcbIUScale.mmToIU( y ) ) );
        }

        PCB_IO_MGR::Save( PCB_IO_MGR::KICAD_SEXP, wxString::FromUTF8( aOutput ), &aBoard );
        return 0;
    }
    catch( const IO_ERROR& e )
    {
        std::fprintf( stderr, "Footprint placement failed: %s\n", (const char*) e.Problem().ToUTF8() );
    }
    catch( const std::exception& e )
    {
        std::fprintf( stderr, "Footprint placement failed: %s\n", e.what() );
    }
    return 4;
}
