import { Button } from "@pcbjam/ui";
import { gatewayFenceReason } from "@/wasm/collab/gateway";
/**
 * Generation fence (git-integration 0004 §E): the working copy this tab was
 * booted on was updated underneath it (its base changed), so the gateway
 * refused this session's generation. Nothing this tab does can reach the
 * server any more — saves are refused locally, rooms are dead, no reconnect —
 * and the only way on is a reload, which boots the new generation. The wasm
 * editor keeps running below so unsent work stays visible (and copyable /
 * exportable) until the user decides.
 *
 * Non-dismissable on purpose: dismissing would only hide the fact that the
 * next Ctrl+S silently goes nowhere.
 */
export const FENCE_TITLE = "This working copy was updated.";
export const FENCE_BODY = "Reload to continue; unsent edits stay in this tab.";
/** A document's history was replaced (pcbjam-private ysync 0015). */
export const FENCE_HISTORY_TITLE = "This file was cleaned up on the server.";
export const FENCE_HISTORY_BODY =
  "Reload to continue. Edits this tab has not sent are lost on reload; copy them out first.";
/** The save-flow status line while fenced (also the not-committed outcome). */
export const FENCE_SAVE_MESSAGE =
  "Save skipped: this working copy was updated - reload to continue";

export function FenceOverlay() {
  const history = gatewayFenceReason() === "history";
  return (
    <div
      data-testid="fence-overlay"
      role="alertdialog"
      aria-labelledby="fence-title"
      className="absolute inset-x-0 top-0 z-[36] flex justify-center px-4 pt-4"
    >
      <div className="dark pointer-events-auto flex max-w-xl flex-col gap-2 rounded-lg border border-amber-400/60 bg-[#1a1a2e]/95 px-4 py-3 text-white shadow-lg">
        <p id="fence-title" className="font-mono text-sm font-semibold text-amber-200">
          {history ? FENCE_HISTORY_TITLE : FENCE_TITLE}
        </p>
        <p className="font-mono text-xs text-white/80">{history ? FENCE_HISTORY_BODY : FENCE_BODY}</p>
        <div className="flex gap-2">
          <Button
            data-testid="fence-reload"
            variant="outline"
            size="xs"
            onClick={() => window.location.reload()}
          >
            Reload
          </Button>
        </div>
      </div>
    </div>
  );
}
