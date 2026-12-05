import { useEffect, useRef } from "react";

/**
 * Bars that sit above the editor and push it down instead of covering KiCad's
 * menu bar (issue #70). Each publishes its height as a CSS variable on the
 * page; the next bar starts below the ones before it, and WasmTool's box
 * starts below all of them ({@link EDITOR_TOP}).
 */
/** The maintenance bar (SiteStatusGate). */
export const SITE_STATUS_TOP_VAR = "--site-status-top";
/** The device preflight warning (PreflightGate). */
export const PREFLIGHT_TOP_VAR = "--preflight-top";
/** The editor's persistent banners: save blocked, sync too large, file gone (NoticeStack). */
export const NOTICE_TOP_VAR = "--editor-notice-top";

/** Where the preflight bar starts. */
export const PREFLIGHT_TOP = `var(${SITE_STATUS_TOP_VAR}, 0px)`;
/** Where the editor's banners start. */
export const NOTICE_TOP = `calc(var(${SITE_STATUS_TOP_VAR}, 0px) + var(${PREFLIGHT_TOP_VAR}, 0px))`;
/** Where the editor's box starts: below every bar. */
export const EDITOR_TOP = `calc(var(${SITE_STATUS_TOP_VAR}, 0px) + var(${PREFLIGHT_TOP_VAR}, 0px) + var(${NOTICE_TOP_VAR}, 0px))`;

/**
 * Publishes the height of the element behind the returned ref as `varName`
 * (0px while it is not rendered), and sends a window 'resize' when it changes,
 * so wx sizes its main window to the editor's box again (as a docked panel
 * does, overlay/DockSides). Pass `shown` so the hook re-attaches when the bar
 * mounts or unmounts.
 */
export function useTopRoom<T extends HTMLElement = HTMLDivElement>(varName: string, shown: boolean) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    const root = document.documentElement;
    let last = root.style.getPropertyValue(varName) || "0px";
    let raf = 0;
    const set = (px: number) => {
      const next = `${px}px`;
      if (next === last) return;
      last = next;
      root.style.setProperty(varName, next);
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
    };
    if (!el) {
      set(0);
      return () => cancelAnimationFrame(raf);
    }
    const measure = () => set(el.offsetHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [varName, shown]);
  return ref;
}
