import * as React from "react";
import { AlertTriangle, ChevronLeft, ChevronRight, Users, type LucideIcon } from "lucide-react";
import { useDraggablePanel } from "@/components/useDraggablePanel";
import { Badge, Button, Tip } from "@pcbjam/ui";
import { cn } from "@/lib/utils";
import { SUB_W, placeOverlayMenu, type OverlayMenuPlace } from "./overlay-menu-place";

/**
 * Unified overlay menu (collab-presence 0010): the single circular icon that
 * replaces the old top-right overlay row. The FAB is draggable anywhere over
 * the canvas (pointer capture, 4px click-vs-drag threshold — the comment-pin
 * pattern), its position persists per browser, and its badge shows how many
 * OTHER users are in the session. Clicking opens a panel that stacks the
 * sections WasmTool composes as children (roster, source chip, view-only
 * pill, follow row, comments, chrome toggle, …) — adding a future section is
 * one more child. Renders above everything (z-50, including wx dialogs and
 * toasts) by decision: it is trivially dismissed (click-away, Esc, the FAB)
 * and can be dragged out of the way. Stays up in chrome-hidden mode — it is
 * the canvas-only survivor the chrome toggle used to be.
 *
 * VISUAL SYSTEM. The panel previously stacked whatever its children happened to
 * look like — free-floating pills of different heights, radii and surfaces, all
 * left-aligned with a gap. It read as debris rather than a menu. The primitives
 * below are the fix and the contract:
 *
 *   OverlayMenuSection — a labelled group, separated from its neighbours.
 *   OverlayMenuSub     — a row that opens a child menu: beside the panel, or
 *                        over it when there is no room beside (a phone).
 *   overlayRowClass    — the shared row shape for anything interactive
 *                        (a toggle row is @pcbjam/ui's Toggle, variant="ghost"
 *                        size="row", plus overlayPressedClass if it shows a
 *                        pressed look).
 *   overlayIconClass   — a header's icon button (Button variant="plain"
 *                        size="icon-xs").
 *   overlayFieldClass  — a text field (Input / Textarea) on the glass.
 *   overlayKbdClass    — a shortcut hint (Kbd) at the end of a row.
 *
 * Children compose these instead of inventing their own chrome. Two deliberate
 * exceptions stay self-styled because they are shared with light-background
 * pages (SourceChip) or own a nontrivial internal layout (PresenceRoster) —
 * those are wrapped in a section rather than restyled.
 */

/** Row shape for any interactive item in the panel. Full-width so the panel
 *  reads as a list; the hover/active states are the only affordance needed. */
export const overlayRowClass =
  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs " +
  "text-neutral-800 transition-colors hover:bg-black/5 " +
  "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-black/30 " +
  "dark:text-white/90 dark:hover:bg-white/10 dark:focus-visible:ring-white/40";

/** A panel header's icon button (collapse, close, put back), for @pcbjam/ui's Button
 *  variant="plain" size="icon-xs" or Toggle size="icon-xs". */
export const overlayIconClass =
  "text-neutral-500 hover:bg-black/5 hover:text-neutral-900 " +
  "dark:text-white/60 dark:hover:bg-white/10 dark:hover:text-white";

/**
 * A shortcut hint on the glass, for @pcbjam/ui's Kbd (⌘\ beside "Hide UI", Esc while placing).
 * 16px tall, the row's line height, so a row with a hint is as tall as one without.
 */
export const overlayKbdClass =
  "h-4 rounded bg-black/10 px-1.5 font-mono text-[10px] text-neutral-500 dark:bg-white/10 dark:text-white/50";

/** A row toggle's pressed look (Toggle sets data-state="on" while pressed). */
export const overlayPressedClass = "data-[state=on]:bg-black/10 dark:data-[state=on]:bg-white/10";

/**
 * A text field on the glass, for @pcbjam/ui's Input and Textarea: no border,
 * shadow or focus ring of their own (the caret shows focus), and a bare
 * field's inline box. The call site adds the tint, padding, height and
 * placeholder colour. (The ring colours go transparent too: a zero-width
 * white ring offset still tints Firefox's rounded corners.)
 */
export const overlayFieldClass =
  "inline-block h-auto min-h-0 rounded border-0 shadow-none " +
  "focus-visible:ring-0 focus-visible:ring-transparent focus-visible:ring-offset-transparent";

/** A labelled group. `label` is omitted for the first/unnamed group. */
export function OverlayMenuSection({
  label,
  children,
}: {
  label?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex w-full flex-col gap-1 border-t border-black/10 pt-2 first:border-t-0 first:pt-0 dark:border-white/10">
      {label && (
        <div className="px-2 text-[10px] font-semibold uppercase tracking-wide text-neutral-400 dark:text-white/40">
          {label}
        </div>
      )}
      {children}
    </div>
  );
}

const POS_KEY = "pcbjam:overlay-menu-pos";
const FAB_SIZE = 36;
const CloseOverlayMenu = React.createContext<() => void>(() => {});
export const useCloseOverlayMenu = () => React.useContext(CloseOverlayMenu);

interface SubMenuState {
  open: string | null;
  setOpen(id: string | null): void;
  /** Where a child menu opens: beside the panel, or over it (see overlay-menu-place.ts). */
  place: "left" | "right" | "over";
  /** The panel opens downward from the button: a child menu lines up with its row's top. */
  down: boolean;
}
const SubMenu = React.createContext<SubMenuState>({ open: null, setOpen: () => {}, place: "right", down: true });

/**
 * A row that opens a child menu (`children`): a click, or a mouse resting on it. One is open at
 * a time; another row of the panel or the menu closing closes it. Over the panel (no room
 * beside) it has a Back row.
 */
export function OverlayMenuSub({
  id,
  label,
  icon: Icon,
  children,
}: {
  id: string;
  label: string;
  icon: LucideIcon;
  children: React.ReactNode;
}) {
  const sub = React.useContext(SubMenu);
  const open = sub.open === id;
  const over = sub.place === "over";
  return (
    // Over the panel, the child menu is placed against the panel (the nearest positioned box).
    <div data-overlay-sub={id} className={over ? undefined : "relative"}>
      <Button
        type="button"
        variant="plain"
        size="row"
        data-testid={`overlay-menu-sub-${id}`}
        aria-haspopup="menu"
        aria-expanded={open}
        className={cn(overlayRowClass, open && "bg-black/5 dark:bg-white/10")}
        // Opens, never toggles: a mouse resting on the row already opened it, and the click
        // that follows would close it again.
        onClick={() => sub.setOpen(id)}
        onPointerEnter={(e) => {
          if (e.pointerType === "mouse" && !over) sub.setOpen(id);
        }}
      >
        <Icon size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
        <span className="flex-1">{label}</span>
        <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-neutral-400 dark:text-white/40" />
      </Button>
      {open && (
        <div
          role="menu"
          aria-label={label}
          data-testid={`overlay-menu-sub-${id}-panel`}
          className={cn(
            "absolute z-10 flex flex-col gap-1 overflow-y-auto rounded-xl p-2",
            over
              ? "inset-0 bg-white dark:bg-neutral-950"
              : cn(
                  "max-h-[70vh] bg-white/95 shadow-2xl ring-1 ring-inset ring-black/10 backdrop-blur-sm dark:bg-neutral-950/90 dark:ring-white/15",
                  // The row sits 8 px inside the panel: 16 px clears the panel's edge by 8.
                  sub.place === "right" ? "left-[calc(100%+16px)]" : "right-[calc(100%+16px)]",
                  sub.down ? "-top-2" : "-bottom-2",
                ),
          )}
          style={over ? undefined : { width: SUB_W }}
        >
          {over && (
            <Button type="button" variant="plain" size="row" className={overlayRowClass} onClick={() => sub.setOpen(null)}>
              <ChevronLeft size={14} className="shrink-0 text-neutral-400 dark:text-white/50" />
              <span className="font-semibold">{label}</span>
            </Button>
          )}
          {children}
        </div>
      )}
    </div>
  );
}

export function OverlayMenu({
  badge,
  unread = 0,
  unreadMention = false,
  alert = false,
  fresh = false,
  children,
}: {
  /** Peer count shown on the FAB (0 hides the badge). */
  badge: number;
  /** Something in the menu is new (a release's notes, a feature it announced): a small dot
   *  on the FAB, top-left, until the person has opened what it marks. */
  fresh?: boolean;
  /** Something in this session is behind the latest state (libs 0017 §2b —
   *  e.g. placed library items updated by a peer): amber warning triangle on
   *  the FAB, persisting until the session-menu row resolves it. */
  alert?: boolean;
  /** Unread comment threads (comments-ux 0001 C) — amber FAB badge, bottom
   *  corner; rose when one of them mentions the current user. 0 hides it. */
  unread?: number;
  unreadMention?: boolean;
  /** Panel sections, rendered top-to-bottom. Falsy children collapse. */
  children: React.ReactNode;
}) {
  const [open, setOpen] = React.useState(false);
  const [sub, setSub] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!open) setSub(null);
  }, [open]);
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  // Drag/clamp/persist behavior shared with the comments panel (0001 B) —
  // including the always-onscreen restore guarantee.
  const drag = useDraggablePanel({
    storageKey: POS_KEY,
    handleWidth: FAB_SIZE,
    handleHeight: FAB_SIZE,
    arrange: false,
  });
  const pos = drag.pos;

  // Esc closes (bubble phase, same etiquette as the comment layer — wx also
  // sees the key, matching how every other overlay treats Escape).
  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // Click-away: any pointerdown outside the menu closes it (canvas included —
  // wx pointer handlers bind to #canvas, so this listener still fires).
  React.useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [open]);

  const onFabPointerDown = (e: React.PointerEvent) => {
    drag.onPointerDown(e, rootRef.current!.getBoundingClientRect());
  };

  const onFabPointerMove = (e: React.PointerEvent) => {
    // Dragging repositions; the click that follows reopens.
    if (drag.onPointerMove(e)) setOpen(false);
  };

  const onFabPointerUp = () => {
    if (!drag.onPointerUp()) setOpen((o) => !o);
  };

  // Default anchor: the drawing area's top right corner, so the button covers neither a
  // toolbar button nor a pane of KiCad's (WasmTool measures it; 0 with the drawing area
  // alone, which is the window's corner). The plugin manager's sidebar lies over the editor
  // without moving the drawing area: the button stays clear of that too. After a drag,
  // explicit px.
  const style: React.CSSProperties = pos
    ? { left: pos.x, top: pos.y }
    : {
        right: "calc(12px + max(var(--drawing-right, 0px), var(--plugin-sidebar-offset, 0px)))",
        top: "calc(12px + var(--drawing-top, 0px))",
      };
  // The panel opens toward the middle from wherever the button sits, as far as it fits there.
  // Measured when the menu opens and when the window changes, before the menu is painted: the
  // default anchor is the drawing area's corner, which a docked panel and KiCad's own panes
  // can put anywhere across the window.
  const [place, setPlace] = React.useState<OverlayMenuPlace>({ grow: "left", down: true, sub: "left" });
  React.useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const fab = rootRef.current;
      if (!fab) return;
      // The menu is clipped by the box it is placed in (the editor's root).
      const bounds = (fab.offsetParent ?? document.documentElement).getBoundingClientRect();
      const next = placeOverlayMenu(fab.getBoundingClientRect(), bounds);
      setPlace((was) => (was.grow === next.grow && was.down === next.down && was.sub === next.sub ? was : next));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open, pos]);
  const subMenu: SubMenuState = {
    open: sub,
    setOpen: setSub,
    place: place.sub,
    down: place.down,
  };

  return (
    <div ref={rootRef} data-snap-panel={drag.snapId} className="absolute z-50" style={style}>
      <Tip content="Session menu - drag to move">
        <Button
          type="button"
          data-testid="overlay-menu-fab"
          aria-expanded={open}
          onPointerDown={onFabPointerDown}
          onPointerMove={onFabPointerMove}
          onPointerUp={onFabPointerUp}
          variant={open ? "default" : "outline"}
          size="icon"
          className="relative rounded-full shadow-lg"
          style={{ touchAction: "none" }}
        >
          <Users size={16} />
          {badge > 0 && (
            <Badge
              data-testid="overlay-menu-badge"
              size="count"
              variant="solid"
              className="absolute -right-1 -top-1 bg-sky-500 text-white"
            >
              {badge}
            </Badge>
          )}
          {fresh && (
            <span
              data-testid="overlay-menu-new"
              className="absolute -left-0.5 -top-0.5 size-2.5 rounded-full bg-sky-500 ring-2 ring-white dark:ring-neutral-950"
            >
              <span className="sr-only">Something is new</span>
            </span>
          )}
          {alert && (
            <Tip content="Some of what you see is behind the latest library state - open the session menu">
              <span
                data-testid="overlay-menu-alert"
                className="absolute -bottom-1 -left-1 flex h-4 w-4 items-center justify-center rounded-full bg-amber-400 text-neutral-900 ring-1 ring-white/70 dark:ring-neutral-950"
              >
                <AlertTriangle size={10} strokeWidth={2.5} />
              </span>
            </Tip>
          )}
          {unread > 0 && (
            <Tip content={unreadMention ? "Unread comments - you were mentioned" : "Unread comments"}>
              <Badge
                data-testid="overlay-menu-unread-badge"
                size="count"
                variant="solid"
                className={cn("absolute -bottom-1 -right-1 text-white", unreadMention ? "bg-rose-500" : "bg-amber-500")}
              >
                {unread}
              </Badge>
            </Tip>
          )}
        </Button>
      </Tip>

      {open && (
        <div
          data-testid="overlay-menu-panel"
          // A mouse on another row of the panel closes an open child menu (as in a menu bar). A
          // move, not an over: rows that shift under a still mouse (the plugin list arriving)
          // fire pointerover and closed the menu the person had just opened.
          onPointerMove={(e) => {
            if (!sub || e.pointerType !== "mouse") return;
            const t = e.target as Element;
            if (t.closest("button, a, [role=button]") && !t.closest("[data-overlay-sub]")) setSub(null);
          }}
          className={`absolute flex w-72 flex-col gap-2 rounded-xl bg-white/95 p-2 shadow-2xl ring-1 ring-inset ring-black/10 backdrop-blur-sm dark:bg-neutral-950/90 dark:ring-white/15 ${
            place.grow === "right" ? "left-0" : "right-0"
          } ${place.down ? "top-11" : "bottom-11"}`}
        >
          <div className="flex items-center justify-between px-2 pt-0.5">
            <span className="text-[11px] font-semibold tracking-wide text-neutral-600 dark:text-white/70">
              Session
            </span>
            {badge > 0 && (
              <span className="text-[10px] text-neutral-400 dark:text-white/40">
                {badge} {badge === 1 ? "other" : "others"} here
              </span>
            )}
          </div>
          <CloseOverlayMenu.Provider value={() => setOpen(false)}>
            <SubMenu.Provider value={subMenu}>{children}</SubMenu.Provider>
          </CloseOverlayMenu.Provider>
        </div>
      )}
    </div>
  );
}
