// Context-menu (DoPopupMenu) Test - right-click popup menus in the WASM DOM
// port. KiCad pops these from its tool framework (frame->PopupMenu) on a
// right-click in the canvas; this exercises the same synchronous PopupMenu.
//
// It also reports what wx still holds of a popup menu: during a picked command,
// when PopupMenu() has returned, and when a second popup was opened while the
// first call was still parked. wx's common code points wxCurrentPopupMenu at the
// menu and sets the menu's invoking window for the time the menu is open; a
// window's destructor reads through that pointer, so it must not outlive the
// popup (KiCad's menus are stack objects or clones deleted right after).

#include "wx/wxprec.h"

#ifndef WX_PRECOMP
    #include "wx/wx.h"
#endif

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#endif

// The popup menu wx's common code (wincmn.cpp) takes to be open now.
extern wxMenu *wxCurrentPopupMenu;

enum {
    ID_CTX_CUT = wxID_HIGHEST + 1,
    ID_CTX_PASTE,
    ID_CTX_SNAP,
    ID_CTX_SUB_A,
    ID_CTX_SUB_B,
    ID_CTX_FIRST,
    ID_CTX_SECOND,
    ID_BTN_TWO_MENUS,
    ID_BTN_SAME_MENU
};

class CtxApp : public wxApp
{
public:
    virtual bool OnInit() override;
};

class CtxFrame : public wxFrame
{
public:
    CtxFrame();

private:
    wxStaticText* m_status = nullptr;
    bool m_snap = false;

    // Kept for the frame's life and popped up again and again, as KiCad does
    // with some of its menus (mpWindow::m_popmenu).
    wxMenu m_first;
    wxMenu m_second;

    void Log(const wxString& msg);
    void PopContextMenu();

    // What wx holds of `menu` right now: "current=this|other|null" (the open
    // popup, by wx's books) and "invoking=frame|other|null" (its window).
    wxString Held(const wxMenu& menu) const;
    wxString During(const wxCommandEvent& evt) const;

    // Pops `first`, and `second` from an entry of its own while the first
    // call is still parked.
    void PopTwo(wxMenu& first, wxMenu& second);
    void OnTwoMenus(wxCommandEvent& evt);
    void OnSameMenu(wxCommandEvent& evt);
    void OnFirst(wxCommandEvent& evt);
    void OnSecond(wxCommandEvent& evt);

    void OnRightUp(wxMouseEvent& evt);
    void OnContextMenu(wxContextMenuEvent& evt);

    void OnCut(wxCommandEvent& evt);
    void OnPaste(wxCommandEvent& evt);
    void OnSnap(wxCommandEvent& evt);
    void OnSubA(wxCommandEvent& evt);
    void OnSubB(wxCommandEvent& evt);
};

wxIMPLEMENT_APP(CtxApp);

bool CtxApp::OnInit()
{
    if (!wxApp::OnInit())
        return false;

    (new CtxFrame())->Show(true);
    return true;
}

CtxFrame::CtxFrame()
    : wxFrame(nullptr, wxID_ANY, "Context Menu WASM Test",
              wxDefaultPosition, wxSize(640, 480))
{
    wxPanel* panel = new wxPanel(this, wxID_ANY);
    panel->SetBackgroundColour(wxColour(250, 250, 245));

    wxBoxSizer* sizer = new wxBoxSizer(wxVERTICAL);
    m_status = new wxStaticText(panel, wxID_ANY, "Right-click anywhere");
    sizer->Add(m_status, 0, wxALL, 12);
    wxStaticText* hint = new wxStaticText(panel, wxID_ANY,
        "Right-click this panel to open the context menu.");
    sizer->Add(hint, 0, wxLEFT | wxRIGHT | wxBOTTOM, 12);
    sizer->Add(new wxButton(panel, ID_BTN_TWO_MENUS, "Two menus"),
               0, wxLEFT | wxRIGHT | wxBOTTOM, 12);
    sizer->Add(new wxButton(panel, ID_BTN_SAME_MENU, "Same menu twice"),
               0, wxLEFT | wxRIGHT | wxBOTTOM, 12);
    panel->SetSizer(sizer);

    m_first.Append(ID_CTX_FIRST, "First item");
    m_second.Append(ID_CTX_SECOND, "Second item");

    // Right-click anywhere on the panel pops the menu (both the concrete
    // mouse event and the higher-level context-menu event are bound; only
    // one fires per click in practice).
    panel->Bind(wxEVT_RIGHT_UP, &CtxFrame::OnRightUp, this);
    panel->Bind(wxEVT_CONTEXT_MENU, &CtxFrame::OnContextMenu, this);

    Bind(wxEVT_MENU, &CtxFrame::OnCut, this, ID_CTX_CUT);
    Bind(wxEVT_MENU, &CtxFrame::OnPaste, this, ID_CTX_PASTE);
    Bind(wxEVT_MENU, &CtxFrame::OnSnap, this, ID_CTX_SNAP);
    Bind(wxEVT_MENU, &CtxFrame::OnSubA, this, ID_CTX_SUB_A);
    Bind(wxEVT_MENU, &CtxFrame::OnSubB, this, ID_CTX_SUB_B);
    Bind(wxEVT_MENU, &CtxFrame::OnFirst, this, ID_CTX_FIRST);
    Bind(wxEVT_MENU, &CtxFrame::OnSecond, this, ID_CTX_SECOND);
    Bind(wxEVT_BUTTON, &CtxFrame::OnTwoMenus, this, ID_BTN_TWO_MENUS);
    Bind(wxEVT_BUTTON, &CtxFrame::OnSameMenu, this, ID_BTN_SAME_MENU);

    Log("app started");
}

void CtxFrame::Log(const wxString& msg)
{
    if (m_status)
        m_status->SetLabel(msg);

#ifdef __EMSCRIPTEN__
    EM_ASM({
        console.log('[CTXMENU_EVENT] ' + UTF8ToString($0));
    }, (const char*)msg.utf8_str());
#endif
}

void CtxFrame::PopContextMenu()
{
    wxMenu menu;
    menu.Append(ID_CTX_CUT, "Cut");
    menu.AppendSeparator();
    wxMenuItem* snap = menu.AppendCheckItem(ID_CTX_SNAP, "Snap to grid");
    snap->Check(m_snap);
    wxMenuItem* paste = menu.Append(ID_CTX_PASTE, "Paste");
    paste->Enable(false); // disabled item

    wxMenu* sub = new wxMenu;
    sub->Append(ID_CTX_SUB_A, "Sub A");
    sub->Append(ID_CTX_SUB_B, "Sub B");
    menu.AppendSubMenu(sub, "More");

    // No coords: pop at the mouse (the DOM port uses the last pointer pos).
    PopupMenu(&menu);

    // The menu is still alive here, so its own fields can be read.
    Log("popup returned: " + Held(menu));
}

wxString CtxFrame::Held(const wxMenu& menu) const
{
    const wxMenu* top = &menu;
    while (top->GetParent())
        top = top->GetParent();

    const wxWindow* const win = top->GetInvokingWindow();

    return wxString::Format("current=%s invoking=%s",
        !wxCurrentPopupMenu ? "null" : wxCurrentPopupMenu == top ? "this" : "other",
        !win ? "null" : win == this ? "frame" : "other");
}

wxString CtxFrame::During(const wxCommandEvent& evt) const
{
    const wxMenu* const menu = wxDynamicCast(evt.GetEventObject(), wxMenu);

    return menu ? " (" + Held(*menu) + ")" : wxString(" (no menu)");
}

void CtxFrame::PopTwo(wxMenu& first, wxMenu& second)
{
    // The page keeps dispatching while the call below is parked, so this runs
    // with the first menu open. Opening the second menu dismisses the first on
    // the page, and the first call resumes while the second menu is open.
    CallAfter([this, &second] {
        PopupMenu(&second);
        Log("second returned: " + Held(second));
    });

    PopupMenu(&first);
    Log("first returned: " + Held(first) + ", second: " + Held(second));
}

void CtxFrame::OnTwoMenus(wxCommandEvent& WXUNUSED(evt))
{
    PopTwo(m_first, m_second);
}

void CtxFrame::OnSameMenu(wxCommandEvent& WXUNUSED(evt))
{
    PopTwo(m_first, m_first);
}

void CtxFrame::OnRightUp(wxMouseEvent& WXUNUSED(evt))
{
    PopContextMenu();
}

void CtxFrame::OnContextMenu(wxContextMenuEvent& WXUNUSED(evt))
{
    PopContextMenu();
}

void CtxFrame::OnCut(wxCommandEvent& evt)    { Log("Cut chosen" + During(evt)); }
void CtxFrame::OnPaste(wxCommandEvent& WXUNUSED(evt))  { Log("Paste chosen"); }
void CtxFrame::OnSnap(wxCommandEvent& evt)
{
    m_snap = evt.IsChecked();
    Log(m_snap ? "Snap to grid ON" : "Snap to grid OFF");
}
void CtxFrame::OnSubA(wxCommandEvent& evt)   { Log("Sub A chosen" + During(evt)); }
void CtxFrame::OnSubB(wxCommandEvent& WXUNUSED(evt))   { Log("Sub B chosen"); }
void CtxFrame::OnFirst(wxCommandEvent& evt)  { Log("First item chosen" + During(evt)); }
void CtxFrame::OnSecond(wxCommandEvent& evt) { Log("Second item chosen" + During(evt)); }
