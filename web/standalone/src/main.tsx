import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";
import { DialogEventsProvider, Toaster, TooltipProvider } from "@pcbjam/ui";
import App from "./App";
import { openTrustedPrompt } from "./overlay/trusted-prompts";
import { initAnalytics } from "./lib/analytics";
import { initErrorReporting } from "./lib/error-reporting";
import { initTheme } from "./lib/theme";
import { installFatalScreenListeners } from "./wasm/fatal-screen";
import { installConsoleBuffer } from "./lib/diagnostics/console-buffer";
import { startSiteStatus } from "./lib/site-status";
import { HAS_BACKEND } from "./lib/config";
import "./index.css";

// Console + uncaught-error capture for "Report a problem" (problem-reports
// 0001). The one thing ahead of error tracking: it only wraps console.* and
// adds listeners, and boot output must be in it too.
installConsoleBuffer();

// Error tracking (Better Stack), only when VITE_ERRORS_DSN is set. FIRST and
// synchronous, so its window handlers are live before anything else runs —
// including the fatal-screen floor below and WasmTool's 175–338 MB boot, where
// the crashes worth catching happen.
initErrorReporting();

// The React-independent blue-screen floor: installed before React mounts so a
// wasm trap can never end in a white page, even if React unmounts itself
// (which it did, three prod releases in a row — see async/16).
installFatalScreenListeners();

// pcbjam-private admin 0009: stamp every API request and sync socket with this
// build, and follow the maintenance window / minimum build. Before anything
// fetches (the wasm boot does). A build with no backend has no status to
// follow: its view stays "ok" and nothing is asked.
if (HAS_BACKEND) startSiteStatus();

// Privacy-friendly analytics (Plausible), only when VITE_PLAUSIBLE_SRC is set.
initAnalytics();

// Re-assert the resolved theme (index.html applied it pre-paint; this keeps
// SPA state consistent if that inline script is ever bypassed, e.g. tests
// mounting the app directly).
initTheme();

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

// NOTE: deliberately NOT wrapped in <React.StrictMode>. StrictMode double-mounts
// components in dev, which would re-run WasmTool's boot effect and try to
// instantiate a 175–338 MB KiCad wasm twice — enough to OOM the tab (and the
// runtime is process-global anyway; see src/wasm/boot.ts). The tool view must
// instantiate exactly once per navigation.
// An open Dialog counts as a trusted prompt, which pauses the guide overlay. One TooltipProvider
// for every Tip, so moving between toolbar buttons shows the next tooltip without the delay. One
// Toaster for every toast (the editor's notices), top-center where the notice column used to be.
ReactDOM.createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <DialogEventsProvider onContentMount={openTrustedPrompt}>
      <TooltipProvider delayDuration={400}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
        <Toaster position="top-center" offset={12} />
      </TooltipProvider>
    </DialogEventsProvider>
  </QueryClientProvider>,
);
