/*
 * kicad_tools --sim-inputs <file.kicad_sch> <out-dir>   (ai-chat 0031, step 1)
 *
 * What the simulation netlist step (@pcbjam/shared, sim-library) needs from a
 * schematic, without an open editor: the two answers the editor gives the page
 * as Module.kicadSimSymbols() and Module.kicadSimNetlist(), written as
 *
 *   <out-dir>/symbols.json   every symbol of the hierarchy, its fields and its
 *                            pins' SPICE node names (bindings/sim_symbols.h)
 *   <out-dir>/netlist.json   KiCad's SPICE netlist, one entry per statement,
 *                            each marked with its symbol (bindings/sim_netlist.h)
 *
 * The bodies are the editor's own: the two headers take a SCHEMATIC, the
 * editor passes its frame's, this file passes one loaded from the files. So a
 * tool on the backend and Play in the editor read the same circuit.
 *
 * Exit: 0 written; 2 usage; 4 the schematic did not load or a file could not
 * be written. A netlist the exporter could not finish is still exit 0: its
 * JSON says so ({"error"} or "ok":false with the messages), as in the editor.
 */

#include <cstdio>
#include <fstream>
#include <memory>
#include <string>

#include <wx/filename.h>
#include <wx/string.h>

#include <schematic.h>

#define PCBJAM_SIM_HEADLESS
#include "../bindings/sim_symbols.h"
#include "../bindings/sim_netlist.h"

// sym_convert_main.cpp: load + the post-load fixups + the connection graph.
std::unique_ptr<SCHEMATIC> pcbjamLoadSchematicHeadless( const char* aInPath );

namespace
{
bool writeText( const wxString& aPath, const std::string& aText )
{
    std::ofstream out( std::string( aPath.utf8_str() ), std::ios::binary | std::ios::trunc );

    if( !out )
        return false;

    out << aText;
    return out.good();
}
} // namespace


int runSimInputs( const char* aInPath, const char* aOutDir )
{
    std::unique_ptr<SCHEMATIC> schematic = pcbjamLoadSchematicHeadless( aInPath );

    if( !schematic )
        return 4;

    wxFileName dir = wxFileName::DirName( wxString::FromUTF8( aOutDir ) );
    dir.MakeAbsolute();

    if( !dir.DirExists() && !dir.Mkdir( wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL ) )
    {
        std::fprintf( stderr, "%s: error: cannot make %s\n", aInPath, aOutDir );
        return 4;
    }

    const wxString symbolsPath = wxFileName( dir.GetPath(), wxS( "symbols.json" ) ).GetFullPath();
    const wxString netlistPath = wxFileName( dir.GetPath(), wxS( "netlist.json" ) ).GetFullPath();

    // The symbols first: the SPICE export after it reads the same graph and changes nothing.
    if( !writeText( symbolsPath, pcbjam_sim::symbols( *schematic ) )
        || !writeText( netlistPath, pcbjam_sim::netlist( *schematic ) ) )
    {
        std::fprintf( stderr, "%s: error: cannot write into %s\n", aInPath, aOutDir );
        return 4;
    }

    std::fprintf( stderr, "%s: OK -> %s\n", aInPath, (const char*) dir.GetPath().ToUTF8() );
    return 0;
}
