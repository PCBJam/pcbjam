/*
 * This program source code file is part of PCBJam, a KiCad port to WebAssembly.
 *
 * This program is free software: you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by the
 * Free Software Foundation, either version 3 of the License, or (at your
 * option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU General
 * Public License for more details.
 *
 * You should have received a copy of the GNU General Public License along
 * with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

#pragma once

/**
 * KiCad's toolbar overflow arrow (overlay-system 0009, part B).
 *
 * A KiCad toolbar that is shorter than its tools shows an arrow at its end, and a click on
 * it opens a menu with the tools that are cut off. In this port the arrow went missing:
 *
 * - KiCad switches the arrow on and off from a size handler,
 *   `SetOverflowVisible( !GetToolBarFits() )` (common/tool/action_toolbar.cpp), but wx makes
 *   the arrow's slot only in `Realize()` and only if the arrow is on at that moment
 *   (src/aui/auibar.cpp, RealizeHelper). A toolbar realized while it fits (every rebuild
 *   first sizes a toolbar to all its tools) and made shorter later has no slot: no arrow is
 *   drawn and no click is taken, while the last 16 px stay empty.
 * - A selector (a control) is a page element in this port, drawn above the toolbar. One that
 *   is cut lies over the arrow, which then can be neither seen nor clicked.
 * - The menu wx and KiCad show for the arrow sends the pick without toggling a tool that
 *   stays pressed, which a click does first. KiCad reads "not toggled" as "was active,
 *   cancel it" (ACTION_TOOLBAR::onToolEvent), so such a tool never started from the menu.
 *   That menu also showed disabled tools as enabled, and a dismissed menu sent id 0.
 *
 * All are fixed here, with no KiCad or wxWidgets change:
 *
 * - **When the arrow shows.** Each frame's idle pass checks its shown toolbars. The arrow is
 *   on when a tool does not fit in the toolbar as it is, without an arrow (wx's paint rule
 *   for a toolbar whose arrow is off). The arrow's own 16 px are not counted: an arrow that
 *   is on only because of the room it takes itself would put a tool that fits into the menu.
 *   Once it is on, wx keeps its 16 px free, and a tool that reaches into them is in the menu
 *   too. KiCad also shows the arrow when only a selector is cut, with a menu that lists
 *   nothing (selectors are not in it); then we leave it off and the selector stays as it is,
 *   partly shown and usable.
 *   Idle, not a size handler: wx calls the newest size handler first, and KiCad's own
 *   (deferred) check has to run first. An idle pass also catches a selector that changed its
 *   width without a size event.
 * - **The slot.** If the arrow is on and its slot is missing, the toolbar is realized again
 *   and the frame laid out (the layout gives the toolbar back the width the window leaves
 *   it). At most three tries per toolbar between two rebuilds of its frame, and never while
 *   the mouse is held by a window (a layout ends the pane manager's drag of a pane's edge):
 *   the idle pass after the mouse is let go does it.
 * - **Cut selectors.** wx draws a tool only if it fits whole. A selector gets the same rule
 *   while the arrow shows: hidden while it is cut, shown again once it fits. Its place in the
 *   toolbar is kept (wxRESERVE_SPACE_EVEN_IF_HIDDEN on its sizer item, taken off again when
 *   the selector is shown), so nothing moves.
 *   (wx gives the item that crosses the toolbar's end only the room left, and the items
 *   after it none: a selector lies over the arrow when it is that item and a tool after it
 *   is cut.)
 *   Only KiCad's rebuilds realize these toolbars, and they make new selectors.
 * - **The menu.** wx asks first (wxEVT_AUITOOLBAR_OVERFLOW_CLICK) and shows its own menu
 *   only if nobody answers. We answer for every ACTION_TOOLBAR: the tools that do not fit,
 *   with KiCad's labels and shortcuts, disabled ones greyed, pressed ones checked. A pick is
 *   sent the way a click is (wxAuiToolBar::OnLeftUp): a tool that stays pressed is toggled
 *   first, then the event goes to the toolbar. A dismissed menu sends nothing. Selectors
 *   are not in the menu (as in KiCad's own).
 *   The menu lives only while its click is handled; the wx port forgets it when it has
 *   closed (wxWindowWasm::DoPopupMenu, checked by `popupHeld` in the test entry). The page
 *   keeps running while the menu is open: a toolbar that is gone when the menu closes gets
 *   no pick.
 *
 * `watch( frame )` is called from pcbjam_toolbars_recreated() (every frame, every session);
 * `describe()` is the test entry kicadToolbarOverflowState().
 */

#include <algorithm>
#include <map>
#include <string>
#include <vector>

#include <wx/aui/auibar.h>
#include <wx/aui/framemanager.h>
#include <wx/frame.h>
#include <wx/menu.h>
#include <wx/sizer.h>
#include <wx/toplevel.h>
#include <wx/weakref.h>

#include <nlohmann/json.hpp>
#include <tool/action_toolbar.h>

/// wx's "the popup menu that is open" (wxwidgets/src/common/wincmn.cpp). wxWindowBase's
/// destructor reads through it, so it must not name a menu that has closed: the wx port
/// clears it (wxWindowWasm::DoPopupMenu). Only read here, for the test entry.
extern wxMenu* wxCurrentPopupMenu;

namespace pcbjam_toolbar_overflow
{

/// wx keeps the arrow's slot and the toolbar's direction in protected members and the
/// arrow's rectangle behind a protected method; pointers to them, taken through a derived
/// type (plain C++, no wx change). Only read, never written.
struct SLOT_PEEK : public wxAuiToolBar
{
    static wxSizerItem* wxAuiToolBar::*slot() { return &SLOT_PEEK::m_overflowSizerItem; }
    static wxOrientation wxAuiToolBar::*orientation() { return &SLOT_PEEK::m_orientation; }
    static wxRect ( wxAuiToolBar::*rect() )() const { return &SLOT_PEEK::GetOverflowRect; }
};

inline bool hasSlot( wxAuiToolBar* aToolbar )
{
    return aToolbar->*SLOT_PEEK::slot() != nullptr;
}

/// The arrow's rectangle in the toolbar's client px. Only with a slot (wx reads the slot).
inline wxRect arrowRect( wxAuiToolBar* aToolbar )
{
    return ( aToolbar->*SLOT_PEEK::rect() )();
}

/// At most this many realizes per toolbar between two rebuilds of its frame.
constexpr int MAX_TRIES = 3;

/// A frame whose idle pass checks its toolbars.
struct WATCHED
{
    wxWeakRef<wxFrame> frame;
    /// Realizes per toolbar since this frame's last rebuild. The keys are only compared,
    /// never followed.
    std::map<const wxAuiToolBar*, int> tries;
};

/// A cut selector we hid.
struct HIDDEN
{
    wxWeakRef<wxWindow> window;
    bool                reserved; ///< we set wxRESERVE_SPACE_EVEN_IF_HIDDEN on its sizer item
};

struct STATE
{
    std::vector<WATCHED>                   frames;
    std::vector<wxWeakRef<ACTION_TOOLBAR>> answered; ///< toolbars whose arrow we answer
    std::vector<HIDDEN>                    hidden;
    int                      switchedOn = 0; ///< arrows switched on by the idle pass
    int                      switchedOff = 0; ///< arrows switched off (only selectors cut)
    int                      controlsHidden = 0; ///< selectors hidden because they were cut
    int                      realized = 0;   ///< slots made by a realize
    int                      failed = 0;     ///< realizes that failed or made no slot
    int                      deferred = 0;   ///< idle passes that put a realize off (mouse held)
    int                      menus = 0;      ///< menus shown
    int                      picks = 0;      ///< picks sent as a click
    std::vector<std::string> lastMenu;       ///< the last menu's rows ("-" = separator)
    std::string              lastPick;       ///< the last pick's label
};

inline STATE& state()
{
    static STATE s;
    return s;
}

/// A tool's menu label, as KiCad's own overflow menu writes it: the first line of its short
/// help, its shortcut after a tab without the brackets.
inline wxString labelOf( const wxAuiToolBarItem& aItem )
{
    wxString text = aItem.GetShortHelp();

    if( text.empty() )
        text = aItem.GetLabel();

    wxString accel;
    wxString label = text.BeforeFirst( '\n' ).BeforeFirst( '\t', &accel );

    if( label.empty() )
        label = wxT( " " );

    if( !accel.empty() )
    {
        if( accel.starts_with( "(" ) && accel.ends_with( ")" ) )
            accel = accel.Mid( 1, accel.size() - 2 );

        label << "\t" << accel;
    }

    return label;
}

inline bool isTool( const wxAuiToolBarItem& aItem )
{
    const int kind = aItem.GetKind();
    return kind == wxITEM_NORMAL || kind == wxITEM_CHECK || kind == wxITEM_RADIO;
}

/// The direction wx lays the toolbar out in (what its own fit test, paint and arrow use).
inline bool isHorizontal( wxAuiToolBar* aToolbar )
{
    return aToolbar->*SLOT_PEEK::orientation() != wxVERTICAL;
}

/// Whether the toolbar needs its arrow: a tool does not fit in the toolbar as it is, with
/// no room kept for an arrow (wx's test, GetToolFitsByIndex, as if the arrow were off). A
/// tool's place does not depend on the arrow, so neither does the answer.
inline bool toolCut( wxAuiToolBar* aToolbar )
{
    const wxSize client = aToolbar->GetClientSize();
    const bool   horizontal = isHorizontal( aToolbar );
    const int    room = horizontal ? client.x : client.y;

    for( int i = 0; i < (int) aToolbar->GetToolCount(); ++i )
    {
        wxAuiToolBarItem* item = aToolbar->FindToolByIndex( i );
        wxSizerItem*      sizerItem = item ? item->GetSizerItem() : nullptr;

        if( !sizerItem || !isTool( *item ) )
            continue;

        const wxRect r = sizerItem->GetRect();

        if( ( horizontal ? r.x + r.width : r.y + r.height ) >= room )
            return true;
    }

    return false;
}

inline auto findHidden( wxWindow* aWindow )
{
    STATE& s = state();
    return std::find_if( s.hidden.begin(), s.hidden.end(),
                         [&]( const HIDDEN& h ) { return h.window.get() == aWindow; } );
}

/// A selector's item in the small sizer wx puts it in (to centre it). The flag that keeps a
/// hidden selector's place goes there: on the toolbar's own item for it the selector drops
/// out of the layout and comes back 0 px wide.
inline wxSizerItem* ownSizerItem( wxWindow* aWindow )
{
    wxSizer* own = aWindow->GetContainingSizer();
    return own ? own->GetItem( aWindow ) : nullptr;
}

/// Show the selectors of `aToolbar` that we hid; all of them, or (`aOnlyFitting`) those that
/// fit now.
inline void showControls( wxAuiToolBar* aToolbar, bool aOnlyFitting )
{
    STATE& s = state();

    for( int i = 0; i < (int) aToolbar->GetToolCount(); ++i )
    {
        wxAuiToolBarItem* item = aToolbar->FindToolByIndex( i );
        wxWindow*         window = item ? item->GetWindow() : nullptr;

        if( !window ) // a selector: the only kind of item with a window
            continue;

        auto it = findHidden( window );

        if( it == s.hidden.end() || ( aOnlyFitting && !aToolbar->GetToolFitsByIndex( i ) ) )
            continue;

        const bool reserved = it->reserved;
        s.hidden.erase( it );
        window->Show();

        // The flag was ours: a selector that its owner hides later gives its place up again.
        if( wxSizerItem* ownItem = reserved ? ownSizerItem( window ) : nullptr )
            ownItem->SetFlag( ownItem->GetFlag() & ~wxRESERVE_SPACE_EVEN_IF_HIDDEN );
    }
}

/// The arrow shows: hide the selectors that are cut (they would lie over it), keeping their
/// place, and show again those that fit now.
inline void hideCutControls( wxAuiToolBar* aToolbar )
{
    STATE& s = state();

    std::erase_if( s.hidden, []( const HIDDEN& h ) { return !h.window.get(); } );
    showControls( aToolbar, true );

    for( int i = 0; i < (int) aToolbar->GetToolCount(); ++i )
    {
        wxAuiToolBarItem* item = aToolbar->FindToolByIndex( i );
        wxWindow*         window = item ? item->GetWindow() : nullptr;

        if( !window || !window->IsShown() || aToolbar->GetToolFitsByIndex( i ) )
            continue;

        wxSizerItem* ownItem = ownSizerItem( window );

        if( !ownItem )
            continue;

        const bool reserved = !( ownItem->GetFlag() & wxRESERVE_SPACE_EVEN_IF_HIDDEN );

        if( reserved )
            ownItem->SetFlag( ownItem->GetFlag() | wxRESERVE_SPACE_EVEN_IF_HIDDEN );

        window->Hide();
        s.hidden.push_back( HIDDEN{ wxWeakRef<wxWindow>( window ), reserved } );
        ++s.controlsHidden;
    }
}

inline int hiddenIn( wxAuiToolBar* aToolbar )
{
    int count = 0;

    for( int i = 0; i < (int) aToolbar->GetToolCount(); ++i )
    {
        wxAuiToolBarItem* item = aToolbar->FindToolByIndex( i );

        if( item && item->GetWindow() && findHidden( item->GetWindow() ) != state().hidden.end() )
            ++count;
    }

    return count;
}

/// A row's text as the page shows it: the label without mnemonics and shortcut.
inline std::string plainLabel( const wxAuiToolBarItem& aItem )
{
    return wxMenuItem::GetLabelText( labelOf( aItem ) ).ToStdString();
}

/// The cut tools in toolbar order, as the menu lists them (tests compare the two).
inline nlohmann::json cutTools( wxAuiToolBar* aToolbar )
{
    nlohmann::json out = nlohmann::json::array();

    for( int i = 0; i < (int) aToolbar->GetToolCount(); ++i )
    {
        wxAuiToolBarItem* item = aToolbar->FindToolByIndex( i );

        if( !item || !isTool( *item ) || aToolbar->GetToolFitsByIndex( i ) )
            continue;

        out.push_back( { { "label", plainLabel( *item ) },
                         { "toggle", item->GetKind() != wxITEM_NORMAL },
                         { "enabled", !( item->GetState() & wxAUI_BUTTON_STATE_DISABLED ) },
                         { "checked", bool( item->GetState() & wxAUI_BUTTON_STATE_CHECKED ) } } );
    }

    return out;
}

/// Every tool in toolbar order, cut or not, with the id the element registry lists a
/// painted tool under: tests take the painted ones away and compare the rest with the menu.
inline nlohmann::json allTools( wxAuiToolBar* aToolbar )
{
    nlohmann::json out = nlohmann::json::array();

    for( int i = 0; i < (int) aToolbar->GetToolCount(); ++i )
    {
        wxAuiToolBarItem* item = aToolbar->FindToolByIndex( i );

        if( item && isTool( *item ) )
            out.push_back( { { "id", item->GetId() }, { "label", plainLabel( *item ) } } );
    }

    return out;
}

/// Send `aItem` the way a click on it is sent (wxAuiToolBar::OnLeftUp).
inline void sendClick( ACTION_TOOLBAR* aToolbar, wxAuiToolBarItem* aItem )
{
    const int      id = aItem->GetId();
    wxCommandEvent event( wxEVT_MENU, id );
    event.SetEventObject( aToolbar );

    if( aItem->GetKind() == wxITEM_CHECK || aItem->GetKind() == wxITEM_RADIO )
    {
        const bool toggle = !( aItem->GetState() & wxAUI_BUTTON_STATE_CHECKED );
        aToolbar->ToggleTool( id, toggle );
        aToolbar->Refresh( false );
        event.SetInt( toggle );
    }

    aToolbar->GetEventHandler()->ProcessEvent( event );
}

/// wx asks before it shows its own menu for the arrow: we answer for every ACTION_TOOLBAR.
inline void onOverflowClick( wxAuiToolBarEvent& aEvent )
{
    ACTION_TOOLBAR* toolbar = dynamic_cast<ACTION_TOOLBAR*>( aEvent.GetEventObject() );

    if( !toolbar )
    {
        aEvent.Skip();
        return;
    }

    STATE& s = state();
    wxMenu menu;

    std::vector<std::string> rows;
    bool                     separator = false;

    for( int i = 0; i < (int) toolbar->GetToolCount(); ++i )
    {
        wxAuiToolBarItem* item = toolbar->FindToolByIndex( i );

        if( !item || toolbar->GetToolFitsByIndex( i ) )
            continue;

        if( item->GetKind() == wxITEM_SEPARATOR )
        {
            separator = menu.GetMenuItemCount() > 0;
            continue;
        }

        if( !isTool( *item ) )
            continue;

        if( separator )
        {
            menu.AppendSeparator();
            rows.push_back( "-" );
            separator = false;
        }

        const bool checked = item->GetState() & wxAUI_BUTTON_STATE_CHECKED;
        const bool enabled = !( item->GetState() & wxAUI_BUTTON_STATE_DISABLED );
        wxString   label = labelOf( *item );

        // As in KiCad's menu: a pressed tool shows a check mark, any other its icon.
        wxMenuItem* row = new wxMenuItem( &menu, item->GetId(), label, item->GetShortHelp(),
                                          checked ? wxITEM_CHECK : wxITEM_NORMAL );

        if( !checked )
            row->SetBitmap( item->GetBitmapBundle() );

        menu.Append( row );

        if( checked )
            row->Check( true );

        if( !enabled )
            row->Enable( false );

        rows.push_back( plainLabel( *item ) );
    }

    s.lastMenu = rows;

    // Answered even when nothing is listed: wx's own menu would list the same nothing.
    if( menu.GetMenuItemCount() == 0 )
        return;

    // Below a horizontal toolbar, beside a vertical one, at the arrow (the page keeps the menu
    // inside the window).
    const wxRect  arrow = arrowRect( toolbar );
    const wxSize  client = toolbar->GetClientSize();
    const wxPoint at = isHorizontal( toolbar ) ? wxPoint( arrow.x, client.y )
                                               : wxPoint( client.x, arrow.y );

    // The page keeps running while the menu is open, and may close the toolbar's frame.
    const wxWeakRef<ACTION_TOOLBAR> alive( toolbar );

    ++s.menus;
    const int id = toolbar->GetPopupMenuSelectionFromUser( menu, at );

    if( !alive.get() || id == wxID_NONE )
        return;

    wxAuiToolBarItem* item = toolbar->FindTool( id );

    if( !item || ( item->GetState() & wxAUI_BUTTON_STATE_DISABLED ) )
        return;

    ++s.picks;
    s.lastPick = plainLabel( *item );
    sendClick( toolbar, item );
}

/// Answer the arrow of `aToolbar` from now on (once per toolbar; KiCad's rebuilds keep the
/// toolbar windows).
inline void answer( ACTION_TOOLBAR* aToolbar )
{
    STATE& s = state();

    for( const wxWeakRef<ACTION_TOOLBAR>& known : s.answered )
    {
        if( known.get() == aToolbar )
            return;
    }

    std::erase_if( s.answered, []( const wxWeakRef<ACTION_TOOLBAR>& r ) { return !r.get(); } );
    s.answered.emplace_back( aToolbar );
    aToolbar->Bind( wxEVT_AUITOOLBAR_OVERFLOW_CLICK, &onOverflowClick );
}

inline WATCHED* findWatched( const wxFrame* aFrame )
{
    for( WATCHED& watched : state().frames )
    {
        if( watched.frame.get() == aFrame )
            return &watched;
    }

    return nullptr;
}

/// One idle pass over `aFrame`'s shown toolbars. Lays the frame out once if a slot was made.
inline void check( wxFrame* aFrame )
{
    wxAuiManager* mgr = wxAuiManager::GetManager( aFrame );

    if( !mgr )
        return;

    STATE& s = state();
    bool   layOut = false;

    wxAuiPaneInfoArray& panes = mgr->GetAllPanes();

    for( size_t i = 0; i < panes.GetCount(); ++i )
    {
        wxAuiPaneInfo&  pane = panes.Item( i );
        ACTION_TOOLBAR* toolbar = dynamic_cast<ACTION_TOOLBAR*>( pane.window );

        if( !toolbar )
            continue;

        answer( toolbar );

        if( !pane.IsShown() || !toolbar->IsShown() || toolbar->GetToolCount() == 0 )
            continue;

        wxAuiToolBarArt* art = toolbar->GetArtProvider();
        const int        arrowSize = art ? art->GetElementSize( wxAUI_TBART_OVERFLOW_SIZE ) : 0;

        if( arrowSize <= 0 )
            continue;

        const bool want = toolCut( toolbar );

        if( want != toolbar->GetOverflowVisible() )
        {
            toolbar->SetOverflowVisible( want );
            ++( want ? s.switchedOn : s.switchedOff );
        }

        if( !want )
        {
            showControls( toolbar, false );
            continue;
        }

        if( hasSlot( toolbar ) )
        {
            hideCutControls( toolbar );
            continue;
        }

        // A layout takes a drag in progress (the edge of a pane) away from the pane manager.
        // The idle pass after the mouse is let go makes the slot.
        if( wxWindow::GetCapture() )
        {
            ++s.deferred;
            continue;
        }

        // Looked up here: nothing below holds on to the entry (a realize runs KiCad's code).
        WATCHED* watched = findWatched( aFrame );

        if( !watched || watched->tries[toolbar] >= MAX_TRIES )
            continue;

        ++watched->tries[toolbar];
        showControls( toolbar, false ); // a realize lays out only shown windows

        if( toolbar->KiRealize() && hasSlot( toolbar ) )
            ++s.realized;
        else
            ++s.failed;

        // The realize sized the toolbar to all its tools; the layout sizes it to the window.
        // The next idle pass hides what is cut then.
        layOut = true;
    }

    if( layOut )
        mgr->Update();
}

inline void onIdle( wxIdleEvent& aEvent )
{
    aEvent.Skip();

    if( wxFrame* frame = dynamic_cast<wxFrame*>( aEvent.GetEventObject() ) )
        check( frame );
}

/// KiCad rebuilt `aFrame`'s toolbars: check its toolbars from now on, with fresh tries for
/// this frame (another frame's count is its own).
inline void watch( wxFrame* aFrame )
{
    if( !aFrame )
        return;

    if( WATCHED* known = findWatched( aFrame ) )
    {
        known->tries.clear();
        return;
    }

    STATE& s = state();

    std::erase_if( s.frames, []( const WATCHED& w ) { return !w.frame.get(); } );
    s.frames.push_back( WATCHED{ wxWeakRef<wxFrame>( aFrame ), {} } );
    aFrame->Bind( wxEVT_IDLE, &onIdle );
}

/// Test entry: every watched frame's toolbars and the counters, as JSON. Rectangles are px
/// from the main frame's corner (the element registry's coordinates).
inline std::string describe()
{
    STATE&         s = state();
    nlohmann::json toolbars = nlohmann::json::array();

    for( const WATCHED& watched : s.frames )
    {
        wxFrame*      frame = watched.frame.get();
        wxAuiManager* mgr = frame ? wxAuiManager::GetManager( frame ) : nullptr;

        if( !mgr )
            continue;

        wxAuiPaneInfoArray& panes = mgr->GetAllPanes();

        for( size_t i = 0; i < panes.GetCount(); ++i )
        {
            wxAuiPaneInfo&  pane = panes.Item( i );
            ACTION_TOOLBAR* toolbar = dynamic_cast<ACTION_TOOLBAR*>( pane.window );

            if( !toolbar )
                continue;

            const bool     shown = pane.IsShown() && toolbar->IsShown();
            const bool     slot = hasSlot( toolbar );
            const bool     on = toolbar->GetOverflowVisible();
            const wxSize   client = toolbar->GetClientSize();
            const wxPoint  origin = toolbar->GetScreenPosition();
            nlohmann::json arrow = nullptr;

            if( shown && slot && on )
            {
                const wxRect r = arrowRect( toolbar );
                arrow = { { "x", origin.x + r.x },
                          { "y", origin.y + r.y },
                          { "width", r.width },
                          { "height", r.height } };
            }

            toolbars.push_back( { { "frame", frame->GetTitle().ToStdString() },
                                  { "name", pane.name.ToStdString() },
                                  { "shown", shown },
                                  { "x", origin.x },
                                  { "y", origin.y },
                                  { "width", client.x },
                                  { "height", client.y },
                                  { "fits", toolbar->GetToolBarFits() },
                                  { "arrowOn", on },
                                  { "slot", slot },
                                  { "hiddenControls", hiddenIn( toolbar ) },
                                  { "arrow", arrow },
                                  { "tools", allTools( toolbar ) },
                                  { "cut", cutTools( toolbar ) } } );
        }
    }

    return nlohmann::json( { { "toolbars", toolbars },
                             { "switchedOn", s.switchedOn },
                             { "switchedOff", s.switchedOff },
                             { "controlsHidden", s.controlsHidden },
                             { "realized", s.realized },
                             { "failed", s.failed },
                             { "deferred", s.deferred },
                             { "menus", s.menus },
                             { "picks", s.picks },
                             { "lastMenu", s.lastMenu },
                             { "lastPick", s.lastPick },
                             // wx still names a popup menu as the one that is open: after
                             // ours has closed it must not (ours no longer exists)
                             { "popupHeld", wxCurrentPopupMenu != nullptr } } )
            .dump();
}

} // namespace pcbjam_toolbar_overflow
