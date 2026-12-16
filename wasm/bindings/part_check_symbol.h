/*
 * KiCad's Check Symbol on one library symbol, as rows of plain text (ai-chat 0034 G7, 0037 step 6):
 * eeschema/symbol_checker.cpp on a 50 mil pin grid. Needs only the symbol and something that formats
 * lengths, so the symbol editor's bridge (part_agent_symbol.h) and the headless tools
 * (cli/sym_convert_main.cpp, --check-part) answer the same rows. No KiCad file is touched.
 */

#pragma once

#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include <base_units.h>
#include <lib_symbol.h>
#include <units_provider.h>

// eeschema/symbol_checker.cpp: the check behind Inspect > Check Symbol. It has no header
// (sch_inspection_tool.cpp declares it the same way).
extern void CheckLibSymbol( LIB_SYMBOL* aSymbol, std::vector<wxString>& aMessages,
                            int aGridForPins, UNITS_PROVIDER* aUnitsProvider );

namespace pcbjam_part_check {

/** A checker message as plain text: its tags dropped, its few entities read. */
inline std::string plainText( const wxString& aHtml )
{
    wxString out;
    bool     tag = false;

    for( wxUniChar c : aHtml )
    {
        if( c == '<' )
            tag = true;
        else if( c == '>' )
            tag = false;
        else if( !tag )
            out += c;
    }

    out.Replace( wxS( "&nbsp;" ), wxS( " " ) );
    out.Replace( wxS( "&lt;" ), wxS( "<" ) );
    out.Replace( wxS( "&gt;" ), wxS( ">" ) );
    out.Replace( wxS( "&amp;" ), wxS( "&" ) );
    out.Trim( true ).Trim( false );
    return std::string( out.utf8_str() );
}

inline nlohmann::json symbolRows( LIB_SYMBOL* aSymbol, UNITS_PROVIDER* aUnits )
{
    nlohmann::json        rows = nlohmann::json::array();
    std::vector<wxString> messages;

    CheckLibSymbol( aSymbol, messages, schIUScale.MilsToIU( 50 ), aUnits );

    for( const wxString& message : messages )
    {
        const std::string text = plainText( message );

        if( !text.empty() )
            rows.push_back( text );
    }

    return rows;
}

} // namespace pcbjam_part_check
