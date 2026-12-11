/*
 * The page's bridge into the symbol editor (ai-chat 0034 G3, symbol side): an assistant
 * reads the symbol on screen and applies a changed one as a single undo step. Nothing is
 * saved; Save stays the person's.
 *
 *  - kicadSymbolPartRead():  the symbol in the editor as a standalone kicad_symbol_lib,
 *    its library and name, whether it has unsaved changes, whether its library can be
 *    written, the selected pins, and `rev`, a hash of the body.
 *  - kicadSymbolPartApply( json ): {body, label, rev}. Replaces the symbol on screen with
 *    `body` (same name) when the editor still shows what `rev` was read from. The symbol
 *    editor's own undo keeps a copy of the whole symbol per step (SaveCopyInUndoList), so
 *    this is one such step, labelled `label`. Runs on the apply queue; the answer is an
 *    operation id, and its result is polled with kicadPluginEditStatus (plugin_edits.h).
 *  - kicadSymbolPartOpen( lib, name ): loads a library symbol into the editor, unless the
 *    one on screen has unsaved changes. Polled like the apply.
 *  - kicadSymbolPartCheck(): KiCad's own symbol check (Inspect > Check Symbol) on the symbol
 *    on screen, as text rows, without its dialog. A read.
 *  - kicadSymbolPartShow( json ): {pins: ["1", "7"]}. Selects those pins (switching to the
 *    first one's unit) and zooms to them. Changes nothing of the symbol. Polled like the apply.
 *
 * A derived symbol (ai-chat 0034, item 9): its pins and drawing are its parent's, so an apply
 * takes only the fields, keywords and footprint filters of `body`, and is refused (DERIVED)
 * when `body` differs from the symbol in anything else.
 *
 * Works for the standalone symbol editor and for one opened from the schematic editor:
 * the frame is found through the Kiway (pcbjam_part_copy::symbolEditor).
 *
 * Included by eeschema_embind.cpp only (the footprint side has its own header, as
 * part_copy_common.h explains for the copy flow). No KiCad file is touched.
 */

#pragma once

#ifdef __EMSCRIPTEN__

#include <cstdint>
#include <cstdlib>
#include <memory>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include <algorithm>
#include <base_units.h>
#include <lib_id.h>
#include <lib_symbol.h>
#include <sch_field.h>
#include <pcbjam_read_only.h>
#include <richio.h>
#include <sch_io/kicad_sexpr/sch_io_kicad_sexpr.h>
#include <sch_pin.h>
#include <symbol_edit_frame.h>
#include <lib_symbol_library_manager.h>
#include <tool/actions.h>
#include <tool/tool_manager.h>
#include <tools/sch_selection_tool.h>

#include "collab_common.h"
#include "open_gate.h"
#include "part_copy_common.h"
#include "part_copy_symbol.h"
#include "plugin_edits.h"

// eeschema/symbol_checker.cpp: the check behind Inspect > Check Symbol. It has no header
// (sch_inspection_tool.cpp declares it the same way).
extern void CheckLibSymbol( LIB_SYMBOL* aSymbol, std::vector<wxString>& aMessages,
                            int aGridForPins, UNITS_PROVIDER* aUnitsProvider );

namespace pcbjam_part_agent {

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

inline std::string symbolRead()
{
    using namespace pcbjam_part_copy;
    using nlohmann::json;

    SYMBOL_EDIT_FRAME* fr = symbolEditor();

    if( !fr )
        return refusal( "NO_EDITOR" ).dump();

    LIB_SYMBOL* cur = fr->GetCurSymbol();

    if( !cur )
        return json{ { "ok", true }, { "open", false } }.dump();

    const wxString lib = libOf( cur );
    const wxString name = cur->GetName();
    const bool     fromSchematic = fr->IsSymbolFromSchematic();
    std::string    body;

    try
    {
        body = flattenedSymbolBody( *cur );
    }
    catch( ... )
    {
        return refusal( "FAILED" ).dump();
    }

    json out = { { "ok", true },
                 { "open", true },
                 { "kind", "symbol" },
                 { "lib", utf8( lib ) },
                 { "name", utf8( name ) },
                 { "fromSchematic", fromSchematic },
                 { "unit", fr->GetUnit() },
                 { "units", cur->GetUnitCount() },
                 { "body", body },
                 { "rev", revOf( body ) } };

    if( cur->IsDerived() )
    {
        if( std::shared_ptr<LIB_SYMBOL> parent = cur->GetParent().lock() )
            out["extends"] = utf8( parent->GetName() );
    }

    if( !fromSchematic )
    {
        LIB_SYMBOL_LIBRARY_MANAGER& mgr = fr->GetLibManager();
        out["modified"] = mgr.IsSymbolModified( name, lib );
        out["readOnly"] = mgr.IsLibraryReadOnly( lib );
    }
    else
    {
        out["modified"] = fr->IsContentModified();
        out["readOnly"] = false;
    }

    json pins = json::array();

    if( TOOL_MANAGER* tools = fr->GetToolManager() )
    {
        if( SCH_SELECTION_TOOL* sel = tools->GetTool<SCH_SELECTION_TOOL>() )
        {
            for( EDA_ITEM* item : sel->GetSelection() )
            {
                if( item && item->Type() == SCH_PIN_T )
                    pins.push_back( utf8( static_cast<SCH_PIN*>( item )->GetNumber() ) );
            }
        }
    }

    out["selectedPins"] = pins;
    return out.dump();
}

/**
 * The `(symbol …)` forms directly inside a `(kicad_symbol_lib …)` text, and its version
 * (0 when the text is not such a library). A scan for balanced parentheses outside quoted
 * strings: the parser itself reads bare symbol forms (SCH_IO_KICAD_SEXPR::ParseLibSymbols).
 */
inline int librarySymbols( const std::string& aBody, std::string& aSymbols, int& aCount )
{
    int    depth = 0;
    int    version = 0;
    bool   quoted = false;
    size_t childStart = std::string::npos;

    aSymbols.clear();
    aCount = 0;

    for( size_t i = 0; i < aBody.size(); ++i )
    {
        const char c = aBody[i];

        if( quoted )
        {
            if( c == '\\' )
                ++i;
            else if( c == '"' )
                quoted = false;

            continue;
        }

        if( c == '"' )
        {
            quoted = true;
        }
        else if( c == '(' )
        {
            if( depth == 0 && aBody.compare( i, 17, "(kicad_symbol_lib" ) != 0 )
                return 0;

            if( depth == 1 )
                childStart = i;

            ++depth;
        }
        else if( c == ')' )
        {
            --depth;

            if( depth < 0 )
                return 0;

            if( depth == 1 && childStart != std::string::npos )
            {
                const std::string child = aBody.substr( childStart, i - childStart + 1 );

                if( child.compare( 0, 9, "(version " ) == 0 )
                {
                    version = atoi( child.c_str() + 9 );
                }
                else if( child.compare( 0, 8, "(symbol " ) == 0 || child.compare( 0, 8, "(symbol\n" ) == 0 )
                {
                    aSymbols += child;
                    aSymbols += '\n';
                    ++aCount;
                }

                childStart = std::string::npos;
            }
        }
    }

    return depth == 0 && !quoted ? version : 0;
}

/** The one root symbol of a kicad_symbol_lib text named aName, or null. */
inline std::unique_ptr<LIB_SYMBOL> parseOne( const std::string& aBody, const wxString& aName )
{
    std::string symbols;
    int         count = 0;
    const int   version = librarySymbols( aBody, symbols, count );

    // Exactly one symbol, standalone (a derived one would need its parent on screen too).
    if( version <= 0 || count != 1 )
        return nullptr;

    std::vector<LIB_SYMBOL*>    parsed;
    std::unique_ptr<LIB_SYMBOL> found;

    try
    {
        parsed = SCH_IO_KICAD_SEXPR::ParseLibSymbols( symbols, "part-agent", version );
    }
    catch( ... )
    {
        return nullptr;
    }

    if( parsed.size() == 1 && parsed[0] && parsed[0]->GetName() == aName && parsed[0]->IsRoot() )
        found = std::make_unique<LIB_SYMBOL>( *parsed[0] );

    for( LIB_SYMBOL* symbol : parsed )
        delete symbol;

    return found;
}

/** A pin as what it connects and where: for telling whether two symbols have the same pins. */
inline std::vector<std::string> pinKeys( LIB_SYMBOL& aSymbol )
{
    std::vector<std::string> keys;

    for( SCH_PIN* pin : aSymbol.GetGraphicalPins( 0, 0 ) )
    {
        const VECTOR2I at = pin->GetPosition();
        keys.push_back( std::to_string( pin->GetUnit() ) + "|" + std::to_string( pin->GetBodyStyle() ) + "|"
                        + pcbjam_part_copy::utf8( pin->GetNumber() ) + "|" + pcbjam_part_copy::utf8( pin->GetName() )
                        + "|" + std::to_string( (int) pin->GetType() ) + "|" + std::to_string( at.x ) + ","
                        + std::to_string( at.y ) );
    }

    std::sort( keys.begin(), keys.end() );
    return keys;
}

/**
 * A derived symbol takes the fields of aBody (the symbol as the read gave it, flattened, with
 * its fields changed). Its pins and drawing are its parent's: a body that changes them is
 * refused. One undo step, as the symbol properties dialog makes it.
 */
inline nlohmann::json applyDerivedFields( SYMBOL_EDIT_FRAME* aFrame, LIB_SYMBOL* aCur,
                                          const std::string& aBody, const wxString& aLabel,
                                          const wxString& aName )
{
    using namespace pcbjam_part_copy;
    using pcbjam_plugin_edit::error;

    std::unique_ptr<LIB_SYMBOL> next = parseOne( aBody, aName );

    if( !next )
        return error( "INVALID" );

    std::unique_ptr<LIB_SYMBOL> flat = aCur->Flatten();

    if( !flat || pinKeys( *flat ) != pinKeys( *next )
            || flat->GetDrawItems().size() != next->GetDrawItems().size()
            || flat->GetUnitCount() != next->GetUnitCount() )
    {
        return error( "DERIVED" );
    }

    aFrame->SaveCopyInUndoList( aLabel, aCur );

    std::vector<SCH_FIELD> fields;
    next->CopyFields( fields );
    aCur->SetFields( fields );
    aCur->SetKeyWords( next->GetKeyWords() );
    aCur->SetFPFilters( next->GetFPFilters() );

    aFrame->UpdateTitle();
    aFrame->RebuildView();
    aFrame->OnModify();

    return nlohmann::json{ { "status", "applied" },
                           { "added", 0 },
                           { "changed", 1 },
                           { "removed", 0 },
                           { "rev", revOf( flattenedSymbolBody( *aCur ) ) } };
}

inline nlohmann::json doSymbolApply( const std::string& aBody, const wxString& aLabel,
                                     const std::string& aRev, const wxString& aLib,
                                     const wxString& aName )
{
    using namespace pcbjam_part_copy;
    using pcbjam_plugin_edit::error;

    SYMBOL_EDIT_FRAME* fr = symbolEditor();
    LIB_SYMBOL*        cur = fr ? fr->GetCurSymbol() : nullptr;

    if( !cur )
        return error( "NO_EDITOR" );

    // The person may have opened another symbol, or edited this one, since the read.
    if( libOf( cur ) != aLib || cur->GetName() != aName )
        return error( "STALE" );

    if( revOf( flattenedSymbolBody( *cur ) ) != aRev )
        return error( "STALE" );

    if( cur->IsDerived() )
        return applyDerivedFields( fr, cur, aBody, aLabel, aName );

    std::unique_ptr<LIB_SYMBOL> next = parseOne( aBody, aName );

    if( !next )
        return error( "INVALID" );

    next->SetLibId( cur->GetLibId() );

    // One undo step, as the editor's own edits make it: a copy of the whole symbol.
    fr->SaveCopyInUndoList( aLabel, cur );

    const int units = next->GetUnitCount();

    // SetCurSymbol deletes the symbol it replaces; the undo list holds its copy.
    fr->SetCurSymbol( next.release(), false );

    if( fr->GetUnit() > units )
        fr->SetUnit( 1 );

    fr->RebuildSymbolUnitAndBodyStyleLists();
    fr->UpdateTitle();
    fr->RebuildView();
    fr->OnModify();

    LIB_SYMBOL* now = fr->GetCurSymbol();

    return nlohmann::json{ { "status", "applied" },
                           { "added", 0 },
                           { "changed", 1 },
                           { "removed", 0 },
                           { "rev", now ? revOf( flattenedSymbolBody( *now ) ) : std::string() } };
}

inline std::string symbolApply( std::string aJson )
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

    SYMBOL_EDIT_FRAME* fr = symbolEditor();
    LIB_SYMBOL*        cur = fr ? fr->GetCurSymbol() : nullptr;

    if( !cur )
        return refusal( "NO_EDITOR" ).dump();

    const int operation = pcbjam_plugin_edit::begin();

    if( !operation )
        return refusal( "EDIT_PENDING" ).dump();

    // Named now: the queued body must not act on whatever is on screen when it runs.
    const wxString lib = libOf( cur );
    const wxString name = cur->GetName();

    pcbjam_collab::runOnCoroutine( fr,
            [body, label, rev, lib, name, operation]()
            {
                if( !pcbjam_plugin_edit::start( operation ) )
                    return;

                json result;

                try
                {
                    result = doSymbolApply( body, wxString::FromUTF8( label ), rev, lib, name );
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
 * Open a library symbol in the editor. Refused while the symbol on screen has unsaved
 * changes: opening another would not lose them (the editor keeps them in its buffer), but
 * the person should not find a different symbol under their hands mid-edit.
 */
inline std::string symbolOpen( std::string aLib, std::string aName )
{
    using namespace pcbjam_part_copy;
    using nlohmann::json;

    if( aLib.empty() || aName.empty() || aLib.size() > 400 || aName.size() > 400 )
        return refusal( "INVALID" ).dump();

    if( pcbjam_open::busy() )
        return refusal( "BUSY" ).dump();

    SYMBOL_EDIT_FRAME* fr = symbolEditor();

    if( !fr )
        return refusal( "NO_EDITOR" ).dump();

    if( LIB_SYMBOL* cur = fr->GetCurSymbol() )
    {
        if( fr->IsSymbolFromSchematic()
                || fr->GetLibManager().IsSymbolModified( cur->GetName(), libOf( cur ) ) )
        {
            return refusal( "MODIFIED" ).dump();
        }
    }

    const int operation = pcbjam_plugin_edit::begin();

    if( !operation )
        return refusal( "EDIT_PENDING" ).dump();

    const wxString lib = wxString::FromUTF8( aLib );
    const wxString name = wxString::FromUTF8( aName );

    pcbjam_collab::runOnCoroutine( fr,
            [lib, name, operation]()
            {
                if( !pcbjam_plugin_edit::start( operation ) )
                    return;

                json result = pcbjam_plugin_edit::error( "NOT_FOUND" );

                try
                {
                    SYMBOL_EDIT_FRAME* frame = symbolEditor();

                    if( frame && frame->LoadSymbol( LIB_ID( lib, name ), 1, 1 ) )
                    {
                        result = json{ { "status", "applied" }, { "added", 0 }, { "changed", 0 },
                                       { "removed", 0 } };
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
    return pcbjam_part_copy::utf8( out );
}

/** KiCad's own check of the symbol on screen (Inspect > Check Symbol), on a 50 mil pin grid. */
inline std::string symbolCheck()
{
    using namespace pcbjam_part_copy;
    using nlohmann::json;

    SYMBOL_EDIT_FRAME* fr = symbolEditor();

    if( !fr )
        return refusal( "NO_EDITOR" ).dump();

    LIB_SYMBOL* cur = fr->GetCurSymbol();

    if( !cur )
        return json{ { "ok", true }, { "open", false } }.dump();

    json rows = json::array();

    try
    {
        std::vector<wxString> messages;
        CheckLibSymbol( cur, messages, schIUScale.MilsToIU( 50 ), fr );

        for( const wxString& message : messages )
        {
            const std::string text = plainText( message );

            if( !text.empty() )
                rows.push_back( text );
        }

        return json{ { "ok", true },
                     { "open", true },
                     { "kind", "symbol" },
                     { "lib", utf8( libOf( cur ) ) },
                     { "name", utf8( cur->GetName() ) },
                     { "rev", revOf( flattenedSymbolBody( *cur ) ) },
                     { "messages", rows } }
                .dump();
    }
    catch( ... )
    {
        return refusal( "FAILED" ).dump();
    }
}

/** Select the pins named and zoom to them: for pointing at what a message is about. */
inline std::string symbolShow( std::string aJson )
{
    using namespace pcbjam_part_copy;
    using nlohmann::json;

    const json req = json::parse( aJson, nullptr, /*allow_exceptions*/ false );

    if( req.is_discarded() || !req.is_object() || !req.value( "pins", json() ).is_array()
            || req["pins"].empty() || req["pins"].size() > 400 )
    {
        return refusal( "INVALID" ).dump();
    }

    std::vector<wxString> numbers;

    for( const json& pin : req["pins"] )
    {
        if( !pin.is_string() || pin.get<std::string>().size() > 64 )
            return refusal( "INVALID" ).dump();

        numbers.push_back( wxString::FromUTF8( pin.get<std::string>() ) );
    }

    if( pcbjam_open::busy() )
        return refusal( "BUSY" ).dump();

    SYMBOL_EDIT_FRAME* fr = symbolEditor();

    if( !fr || !fr->GetCurSymbol() )
        return refusal( "NO_EDITOR" ).dump();

    const int operation = pcbjam_plugin_edit::begin();

    if( !operation )
        return refusal( "EDIT_PENDING" ).dump();

    pcbjam_collab::runOnCoroutine( fr,
            [numbers, operation]()
            {
                if( !pcbjam_plugin_edit::start( operation ) )
                    return;

                json result = pcbjam_plugin_edit::error( "NOT_FOUND" );

                try
                {
                    SYMBOL_EDIT_FRAME*  frame = symbolEditor();
                    LIB_SYMBOL*         cur = frame ? frame->GetCurSymbol() : nullptr;
                    TOOL_MANAGER*       tools = frame ? frame->GetToolManager() : nullptr;
                    SCH_SELECTION_TOOL* sel = tools ? tools->GetTool<SCH_SELECTION_TOOL>() : nullptr;
                    std::vector<SCH_PIN*> hits;

                    if( cur && sel )
                    {
                        for( SCH_PIN* pin : cur->GetGraphicalPins( 0, 0 ) )
                        {
                            if( std::find( numbers.begin(), numbers.end(), pin->GetNumber() ) != numbers.end() )
                                hits.push_back( pin );
                        }
                    }

                    if( !hits.empty() )
                    {
                        const int unit = hits[0]->GetUnit();

                        if( unit > 0 && unit != frame->GetUnit() )
                        {
                            frame->SetUnit( unit );
                            frame->RebuildView();
                        }

                        tools->RunAction( ACTIONS::selectionClear );
                        int shown = 0;

                        for( SCH_PIN* pin : hits )
                        {
                            if( pin->GetUnit() == 0 || pin->GetUnit() == frame->GetUnit() )
                            {
                                sel->AddItemToSel( pin );
                                shown++;
                            }
                        }

                        // Brought into view at the zoom the person has: a pin zoomed to fills the
                        // screen with one letter, and the selection's highlight already says which.
                        if( shown > 0 )
                            frame->FocusOnLocation( sel->GetSelection().GetBoundingBox().Centre() );

                        result = json{ { "status", "applied" }, { "added", 0 }, { "changed", 0 },
                                       { "removed", 0 }, { "shown", shown } };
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
inline std::string symbolSave()
{
    using namespace pcbjam_part_copy;
    using nlohmann::json;

    if( PCBJAM_READ_ONLY::IsReadOnly() )
        return refusal( "READ_ONLY" ).dump();

    if( pcbjam_open::busy() )
        return refusal( "BUSY" ).dump();

    auto* fr = symbolEditor();

    if( !fr || !( fr->GetCurSymbol() ) )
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
                    auto* frame = symbolEditor();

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

} // namespace pcbjam_part_agent

#endif // __EMSCRIPTEN__
