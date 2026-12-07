/*
 * Room for the page's docked panels inside an editor frame.
 *
 * The page can dock a panel of its own (a plugin, the layers list) to the left or the right
 * edge of the window. Shrinking the whole frame to make room also shrinks KiCad's top
 * toolbars, which then lose the buttons that no longer fit. So the frame keeps the whole
 * window, and for each docked side an empty placeholder pane goes into KiCad's pane manager
 * (wxAuiManager), as wide as the docked side. The pane manager lays the frame out as it does
 * for KiCad's own side panes: the top toolbars and the message panel span the window, the
 * drawing area and everything else end up beside the placeholder. The page draws its panel
 * over the placeholder's rectangle.
 *
 *   Module.kicadSetDockRoom( left, right ) -> JSON string
 *     left, right: the width of each docked side in px; 0 takes the placeholder away.
 *     { ok: true, left, right }: each side's rectangle { x, y, width, height } after the
 *       layout, in the coordinates of the element registry (px from the frame's top left
 *       corner), or null for a side that was asked for with width 0.
 *     { ok: false }: this frame has no placeholders (the caller narrows the frame instead).
 *       Also when a side that was asked for did not get its placeholder: the ones that did
 *       are taken away again first.
 *   Module.kicadDockRoomState() -> JSON string   the same, plus every pane's place (tests)
 *   Module.kicadDockRoomTestOuterPane( name, width ) -> JSON string   (tests) puts a pane of
 *     KiCad's where a person can drag it: docked left, outside everything, `width` px wide
 *   window event "pcbjam:dock-rects", detail { left, right }: the rectangles changed without
 *     a call (the window was resized, a toolbar changed its height, a pane was moved).
 *
 * Where a placeholder sits. wxAuiManager builds the frame layer by layer, from the drawing
 * area outwards. Within one layer the top dock spans the left and the right docks. So a
 * placeholder in the layer of the innermost top toolbar ends up under every toolbar row,
 * above the message panel, and outside every pane of a lower layer.
 *
 * The PCB editor keeps two side panes of its own in that very layer (Properties, Design
 * Blocks). A placeholder next to them in the same layer would sit between them and the
 * drawing area or share their column. In that case the layer is split in two: its top and
 * bottom panes and every pane of a higher layer move one layer out, its side panes stay,
 * and the placeholder takes the layer that became free on the sides. The order of KiCad's
 * panes on screen does not change. In KiCad's own layouts the panes that move are toolbars
 * and the message panel, whose docks have a fixed size that wxAuiManager computes anew on
 * every layout. A side pane that a person dragged to an outer layer and made wider or
 * narrower moves too: wxAuiManager remembers a dock's size by its layer, so the remembered
 * docks move out with their panes and keep their sizes (DOCKS_PEEK). This changes pane data
 * at run time, not KiCad's source.
 *
 * A pane that a person drags to the window's outer edge gets a layer above the toolbars
 * from wxAuiManager. That is left alone: the page draws on the placeholder's measured
 * rectangle, wherever it is.
 */

#pragma once

#include <algorithm>
#include <string>

#include <emscripten.h>
#include <nlohmann/json.hpp>
#include <wx/app.h>
#include <wx/aui/framemanager.h>
#include <wx/frame.h>
#include <wx/weakref.h>
#include <wx/window.h>

namespace pcbjam_dock_room
{

/// The empty window a placeholder pane holds. It has a type of its own, so that the rest
/// of the bindings can tell a placeholder from a KiCad pane (isPlaceholder) without going
/// by a name that a KiCad pane could carry too.
class PCBJAM_DOCK_SPACER : public wxWindow
{
public:
    explicit PCBJAM_DOCK_SPACER( wxWindow* aParent ) :
            wxWindow( aParent, wxID_ANY, wxDefaultPosition, wxSize( 1, 1 ), wxBORDER_NONE )
    {
    }

    // The page's panel lies over it: it must never hold the keyboard focus.
    bool AcceptsFocus() const override { return false; }
    bool AcceptsFocusFromKeyboard() const override { return false; }
};


inline bool isPlaceholder( const wxAuiPaneInfo& aPane )
{
    return dynamic_cast<const PCBJAM_DOCK_SPACER*>( aPane.window ) != nullptr;
}


struct SIDE
{
    int                           direction;
    const char*                   paneName;
    int                           width = 0; ///< asked for; 0: no placeholder on this side
    wxWeakRef<PCBJAM_DOCK_SPACER> window;
};


struct STATE
{
    wxWeakRef<wxFrame> frame;
    SIDE               left{ wxAUI_DOCK_LEFT, "PcbjamDockLeft" };
    SIDE               right{ wxAUI_DOCK_RIGHT, "PcbjamDockRight" };
    bool               inCall = false;       ///< kicadSetDockRoom is running: its answer carries the rectangles
    bool               notifyQueued = false;
    std::string        published;            ///< the rectangles the page was told last
    int                updates = 0;          ///< layouts this file asked for (tests)
    int                splits = 0;           ///< times a layer had to be split (tests)
    int                refused = 0;          ///< calls answered { ok: false } for a missing placeholder (tests)
    int                notified = 0;         ///< "pcbjam:dock-rects" events sent (tests)
};


inline STATE& state()
{
    static STATE s;
    return s;
}


inline void queueNotify();


/// wxAuiManager remembers each dock's size (what a person dragged it to) in a protected
/// list, by direction, layer and row. A pointer to it, taken through a derived type (plain
/// C++, no wx change). Only the layer of an entry is written, together with the layer of the
/// panes in it: what loading a saved layout does to both.
struct DOCKS_PEEK : public wxAuiManager
{
    static wxAuiDockInfoArray wxAuiManager::*docks() { return &DOCKS_PEEK::m_docks; }
};


/// The layer the placeholders belong to. Splits a layer of KiCad's panes when that is the
/// only way to get there (see the top of the file); `aChanged` tells that pane data changed.
inline int placeholderLayer( wxAuiManager& aMgr, bool& aChanged )
{
    wxAuiPaneInfoArray& panes = aMgr.GetAllPanes();
    int                 topToolbarLayer = -1; // the innermost top toolbar
    int                 maxLayer = 0;

    for( size_t i = 0; i < panes.GetCount(); ++i )
    {
        const wxAuiPaneInfo& pane = panes.Item( i );

        if( isPlaceholder( pane ) )
            continue;

        maxLayer = std::max( maxLayer, pane.dock_layer );

        if( pane.dock_direction == wxAUI_DOCK_TOP && pane.IsToolbar()
            && ( topToolbarLayer < 0 || pane.dock_layer < topToolbarLayer ) )
        {
            topToolbarLayer = pane.dock_layer;
        }
    }

    // A frame without a top toolbar: outside everything it has.
    if( topToolbarLayer < 0 )
        return maxLayer + 1;

    // Does KiCad keep a side pane in the toolbar's own layer? Hidden and floating panes
    // count: they come back to the place their data names.
    bool shared = false;

    for( size_t i = 0; i < panes.GetCount(); ++i )
    {
        const wxAuiPaneInfo& pane = panes.Item( i );

        if( !isPlaceholder( pane ) && pane.dock_layer == topToolbarLayer
            && ( pane.dock_direction == wxAUI_DOCK_LEFT || pane.dock_direction == wxAUI_DOCK_RIGHT ) )
        {
            shared = true;
            break;
        }
    }

    if( !shared )
        return topToolbarLayer;

    // What moves one layer out: everything above the toolbar's layer, and of that layer
    // itself what spans the window.
    auto movesOut = [&]( int aDirection, int aLayer )
                    {
                        const bool acrossTheWindow =
                                aDirection == wxAUI_DOCK_TOP || aDirection == wxAUI_DOCK_BOTTOM;

                        return aLayer > topToolbarLayer || ( aLayer == topToolbarLayer && acrossTheWindow );
                    };

    for( size_t i = 0; i < panes.GetCount(); ++i )
    {
        wxAuiPaneInfo& pane = panes.Item( i );

        if( !isPlaceholder( pane ) && movesOut( pane.dock_direction, pane.dock_layer ) )
            ++pane.dock_layer;
    }

    // The remembered docks move with their panes, or a pane in a layer that is new to
    // wxAuiManager would get a dock of its default size. No two end up in one place: within
    // a direction either every layer from the toolbar's on moves, or every layer above it.
    // The layer that became free on the sides has no remembered dock (a placeholder's own is
    // fixed: its size is computed anew on every layout).
    wxAuiDockInfoArray& docks = aMgr.*DOCKS_PEEK::docks();

    for( size_t i = 0; i < docks.GetCount(); ++i )
    {
        wxAuiDockInfo& dock = docks.Item( i );

        if( movesOut( dock.dock_direction, dock.dock_layer ) )
            ++dock.dock_layer;
    }

    ++state().splits;
    aChanged = true;
    return topToolbarLayer + 1;
}


/// Bring one side's pane in line with what was asked: there or not, its place, its width.
/// Answers whether the pane was put somewhere new (as opposed to only made wider or
/// narrower where it was).
inline bool placeSide( wxFrame* aFrame, wxAuiManager& aMgr, SIDE& aSide, int aLayer, bool& aChanged )
{
    if( aSide.width <= 0 )
    {
        if( aSide.window.get() )
        {
            wxAuiPaneInfo& pane = aMgr.GetPane( aSide.window.get() );

            if( pane.IsOk() && pane.IsShown() )
            {
                pane.Hide();
                aChanged = true;
            }
        }

        return false;
    }

    bool moved = false;

    if( !aSide.window.get() )
    {
        // Created the first time the side gets a width: a session that never docks a panel
        // has no pane of ours.
        PCBJAM_DOCK_SPACER* spacer = new PCBJAM_DOCK_SPACER( aFrame );

        spacer->Hide();
        spacer->Bind( wxEVT_SIZE,
                      []( wxSizeEvent& aEvent )
                      {
                          aEvent.Skip();
                          queueNotify();
                      } );

        // The flags KiCad gives its side toolbars (EDA_PANE::VToolbar: a dock of a fixed
        // size, which the pane fills over its whole length), without the toolbar flag
        // and without anything a person could grab.
        wxAuiPaneInfo info;

        info.Name( aSide.paneName )
                .CaptionVisible( false )
                .PaneBorder( false )
                .Gripper( false )
                .CloseButton( false )
                .Floatable( false )
                .Movable( false )
                .TopDockable( false )
                .BottomDockable( false )
                .DockFixed( true )
                .Resizable( true )
                .Direction( aSide.direction )
                .Layer( aLayer )
                .Row( 0 )
                .Position( 0 )
                .Hide();

        if( !aMgr.AddPane( spacer, info ) )
        {
            spacer->Destroy();
            return false;
        }

        aSide.window = spacer;
        moved = true;
    }

    wxAuiPaneInfo& pane = aMgr.GetPane( aSide.window.get() );

    if( !pane.IsOk() )
        return false;

    if( pane.dock_direction != aSide.direction || pane.dock_layer != aLayer || pane.dock_row != 0
        || pane.IsFloating() )
    {
        pane.Dock().Direction( aSide.direction ).Layer( aLayer ).Row( 0 ).Position( 0 );
        moved = true;
    }

    // wxAuiManager computes the thickness of a fixed dock from the best size on every
    // layout; the minimum size lifts its cap on a new dock (a share of the window).
    const wxSize size( aSide.width, -1 );

    if( pane.best_size != size || pane.min_size != size )
    {
        pane.BestSize( size ).MinSize( size );
        aChanged = true;
    }

    if( !pane.IsShown() )
    {
        pane.Show();
        moved = true;
    }

    aChanged = aChanged || moved;
    return moved;
}


/// Pane data only, no layout. Answers whether a placeholder was put somewhere new.
inline bool place( wxFrame* aFrame, wxAuiManager& aMgr, bool& aChanged )
{
    STATE& s = state();

    // With no side asked for there is nothing to place, only panes to hide: KiCad's
    // layers are not touched for a placeholder nobody sees.
    const bool wanted = s.left.width > 0 || s.right.width > 0;

    if( !wanted && !s.left.window.get() && !s.right.window.get() )
        return false;

    const int layer = wanted ? placeholderLayer( aMgr, aChanged ) : 0;
    bool      moved = placeSide( aFrame, aMgr, s.left, layer, aChanged );

    moved = placeSide( aFrame, aMgr, s.right, layer, aChanged ) || moved;
    return moved;
}


inline nlohmann::json rectOf( const SIDE& aSide )
{
    const PCBJAM_DOCK_SPACER* window = aSide.window.get();

    if( aSide.width <= 0 || !window || !window->IsShown() )
        return nullptr;

    // What the element registry reports for a window (the port's UpdateElementRegistry).
    const wxPoint pos = window->GetScreenPosition();
    const wxSize  size = window->GetSize();

    return { { "x", pos.x }, { "y", pos.y }, { "width", size.x }, { "height", size.y } };
}


inline nlohmann::json rects()
{
    return { { "left", rectOf( state().left ) }, { "right", rectOf( state().right ) } };
}


/// Tell the page where the placeholders are now, if that differs from what it knows.
inline void publish()
{
    STATE&            s = state();
    const std::string now = rects().dump();

    if( now == s.published )
        return;

    s.published = now;
    ++s.notified;

    EM_ASM( {
        try
        {
            window.dispatchEvent( new CustomEvent( 'pcbjam:dock-rects',
                    { detail: JSON.parse( UTF8ToString( $0 ) ) } ) );
        }
        catch( e ) { console.error( '[pcbjam] dock-rects listener threw', e ); }
    }, now.c_str() );
}


/// A placeholder was moved or resized (the port sends a size event for both). The frame
/// may be in the middle of its layout, so the rectangles are read once it is done.
inline void queueNotify()
{
    STATE& s = state();

    if( s.inCall || s.notifyQueued || !wxTheApp )
        return;

    s.notifyQueued = true;

    wxTheApp->CallAfter(
            []()
            {
                state().notifyQueued = false;
                publish();
            } );
}


/// The placement, checked again by code that is about to lay the frame out anyway (it calls
/// wxAuiManager::Update() itself right after). Does nothing for a frame without placeholders.
inline void recheck( wxFrame* aFrame, wxAuiManager* aMgr )
{
    STATE& s = state();

    if( !aMgr || !aFrame || s.frame.get() != aFrame )
        return;

    bool changed = false;
    place( aFrame, *aMgr, changed );
}


/// The same for code that does not lay the frame out itself.
inline void recheckAndLayOut( wxFrame* aFrame )
{
    STATE&        s = state();
    wxAuiManager* mgr = aFrame ? wxAuiManager::GetManager( aFrame ) : nullptr;

    if( !mgr || s.frame.get() != aFrame )
        return;

    bool changed = false;
    place( aFrame, *mgr, changed );

    if( changed )
    {
        ++s.updates;
        mgr->Update();
    }
}


/// kicadSetDockRoom() for the frame that gets placeholders (nullptr: this one does not).
inline std::string set( wxFrame* aFrame, int aLeft, int aRight )
{
    wxAuiManager* mgr = aFrame ? wxAuiManager::GetManager( aFrame ) : nullptr;

    if( !mgr )
        return R"({"ok":false})";

    STATE& s = state();

    if( s.frame.get() != aFrame )
    {
        // one editor frame per page load; a new frame starts without placeholders
        s.frame = aFrame;
        s.left.window.Release();
        s.right.window.Release();
        s.published.clear();
    }

    s.left.width = std::max( 0, aLeft );
    s.right.width = std::max( 0, aRight );
    s.inCall = true;

    // The pane data brought in line with the widths, and the frame laid out if that
    // changed anything.
    auto apply = [&]()
                 {
                     bool       changed = false;
                     const bool moved = place( aFrame, *mgr, changed );

                     if( !changed )
                         return;

                     ++s.updates;
                     mgr->Update();

                     // A placeholder that was put into a dock wxAuiManager still remembers
                     // from the layout before (a pane a person had dragged there) inherits
                     // that dock's old thickness once: the dock only counts as fixed from
                     // this layout on.
                     auto isOff = []( const SIDE& aSide )
                                  {
                                      const PCBJAM_DOCK_SPACER* window = aSide.window.get();

                                      return aSide.width > 0 && window && window->IsShown()
                                             && window->GetSize().x != aSide.width;
                                  };

                     if( moved && ( isOff( s.left ) || isOff( s.right ) ) )
                     {
                         ++s.updates;
                         mgr->Update();
                     }
                 };

    apply();

    nlohmann::json out = rects();

    // A side that was asked for and has no placeholder (its pane could not be added): the
    // page must not draw a panel where no room was made for it. This frame goes without
    // placeholders, also the side that did get one, and the page narrows the frame instead.
    const bool missing = ( s.left.width > 0 && out["left"].is_null() )
                         || ( s.right.width > 0 && out["right"].is_null() );

    if( missing )
    {
        ++s.refused;
        s.left.width = 0;
        s.right.width = 0;
        apply();
        out = rects();
    }

    s.inCall = false;
    s.published = out.dump();

    if( missing )
        return R"({"ok":false})";

    out["ok"] = true;
    return out.dump();
}


/// kicadDockRoomState(): the rectangles and where every pane of the frame is (tests).
inline std::string describe( wxFrame* aFrame )
{
    wxAuiManager* mgr = aFrame ? wxAuiManager::GetManager( aFrame ) : nullptr;

    if( !mgr )
        return R"({"ok":false})";

    STATE&         s = state();
    nlohmann::json out = rects();

    out["ok"] = true;
    out["updates"] = s.updates;
    out["splits"] = s.splits;
    out["refused"] = s.refused;
    out["notified"] = s.notified;
    out["panes"] = nlohmann::json::array();

    wxAuiPaneInfoArray& panes = mgr->GetAllPanes();

    for( size_t i = 0; i < panes.GetCount(); ++i )
    {
        const wxAuiPaneInfo& pane = panes.Item( i );
        const wxWindow*      window = pane.window;
        nlohmann::json       rect = nullptr;

        if( window && pane.IsShown() && pane.IsDocked() )
        {
            const wxPoint pos = window->GetScreenPosition();
            const wxSize  size = window->GetSize();

            rect = { { "x", pos.x }, { "y", pos.y }, { "width", size.x }, { "height", size.y } };
        }

        out["panes"].push_back( { { "name", pane.name.ToStdString() },
                                  { "placeholder", isPlaceholder( pane ) },
                                  { "direction", pane.dock_direction },
                                  { "layer", pane.dock_layer },
                                  { "row", pane.dock_row },
                                  { "shown", pane.IsShown() },
                                  { "floating", pane.IsFloating() },
                                  { "toolbar", pane.IsToolbar() },
                                  { "rect", rect } } );
    }

    return out.dump();
}


/// kicadDockRoomTestOuterPane() (tests): what a person does who drags a pane of KiCad's to
/// the frame's left edge and then drags the pane's edge: the pane gets a layer outside
/// everything the frame has, in a dock `aWidth` px wide. Answers describe().
inline std::string testOuterPane( wxFrame* aFrame, const std::string& aName, int aWidth )
{
    wxAuiManager* mgr = aFrame ? wxAuiManager::GetManager( aFrame ) : nullptr;

    if( !mgr || aWidth <= 0 )
        return R"({"ok":false})";

    wxAuiPaneInfo& pane = mgr->GetPane( wxString::FromUTF8( aName ) );

    if( !pane.IsOk() || isPlaceholder( pane ) )
        return R"({"ok":false})";

    wxAuiPaneInfoArray& panes = mgr->GetAllPanes();
    int                 layer = 0;

    for( size_t i = 0; i < panes.GetCount(); ++i )
        layer = std::max( layer, panes.Item( i ).dock_layer );

    ++layer;
    pane.Dock().Left().Layer( layer ).Row( 0 ).Position( 0 ).Show();
    mgr->Update(); // makes the pane's dock

    wxAuiDockInfoArray& docks = mgr->*DOCKS_PEEK::docks();

    for( size_t i = 0; i < docks.GetCount(); ++i )
    {
        wxAuiDockInfo& dock = docks.Item( i );

        if( dock.dock_direction == wxAUI_DOCK_LEFT && dock.dock_layer == layer )
            dock.size = aWidth; // what dragging the dock's edge writes
    }

    mgr->Update();
    return describe( aFrame );
}

} // namespace pcbjam_dock_room
