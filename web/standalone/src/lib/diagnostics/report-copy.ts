import { HAS_BACKEND, REPO_URL } from "@/lib/config";
import { collectLogs, jsonBytes, type ReportProjectInfo } from "./collect";

/**
 * The words "Report a problem" shows, shared by the React dialog
 * (components/ReportProblemDialog.tsx) and the DOM crash floor's form
 * (floor-report.ts), so the two always promise the same thing.
 */

/**
 * A build with no backend (the demo) has nowhere to send a report. Its form
 * saves the same report as a file and names the two public places a bug report
 * goes (CONTRIBUTING.md): the words below follow that.
 */
export const REPORT_CAN_SEND = HAS_BACKEND;

export const REPORT_INTRO = REPORT_CAN_SEND
  ? "Tell us what went wrong in your own words. We attach logs and system details so we can reproduce it."
  : "Tell us what went wrong in your own words. This demo has no server to send a report to, so the report " +
    "is saved as a file, with logs and system details, for you to pass on.";

export const DETAILS_LABEL = REPORT_CAN_SEND ? "What we send" : "What the file holds";
export const SEND_LABEL = REPORT_CAN_SEND ? "Send report" : "Download report";
export const SENDING_LABEL = REPORT_CAN_SEND ? "Sending..." : "Preparing the report...";

/**
 * The line under a crash screen's message (the React overlay and the DOM crash
 * floor, wasm/fatal-screen.ts, which keeps its own copy to stay free of imports).
 */
export const CRASH_REPORT_HINT = REPORT_CAN_SEND
  ? '"Report this problem" sends it to us with a screenshot.'
  : '"Report this problem" saves it as a file, with a screenshot, for you to pass on.';

// The page only starts the download: it cannot see whether the file was kept.
export const SAVED_MESSAGE = "Your browser is downloading the report as a .json file.";
export const SAVED_NEXT =
  "Attach it to a GitHub issue or post it in #bug-reports on our Discord. Both are public: " +
  "the file names your project's files and can hold a screenshot, so check it first. " +
  "A security problem does not belong in either: email hello@pcbjam.com.";
export const REPORT_CHANNELS: readonly { label: string; url: string }[] = [
  { label: "Open a GitHub issue", url: `${REPO_URL}/issues/new` },
  { label: "PCBJam on Discord", url: "https://discord.gg/ybhqJxjR3E" },
];

export const DESCRIPTION_LABEL = "What went wrong?";
export const DESCRIPTION_PLACEHOLDER = "What were you doing, what did you expect, and what happened instead?";
export const CONSENT_LABEL =
  "OK for the pcbjam team to open and edit this project to reproduce the problem " +
  "(until we close the report, at most 14 days)";
export const CONSENT_IGNORED = "Project access was not turned on: only members of the project's team can allow it.";

export const sentMessage = (shortId: string) => `Report #${shortId} sent. Thank you!`;

export const accessMessage = (until: string) =>
  `The pcbjam team can open this project until ${new Date(until).toLocaleDateString(undefined, { dateStyle: "medium" })}.`;

const kb = (bytes: number) =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** The "What we send" lines, from a snapshot of the logs taken now. */
export function reportSummaryLines(project: ReportProjectInfo | null): string[] {
  const logs = collectLogs();
  const lines = [
    "What you write above",
    "Browser, operating system, graphics and memory details",
    "App and editor versions",
    `Console and editor logs (${logs.console.length} + ${logs.editor.length} lines, about ${kb(jsonBytes(logs))})`,
    `${logs.errors.length} uncaught error(s) and ${logs.network.length} failed request(s)`,
  ];
  if (project) {
    lines.push(
      `Which project and file were open (${project.slug}${project.file ? `, ${project.file}` : ""}; ` +
        `${project.files?.length ?? 0} file names and sizes, not their contents)`,
    );
  }
  return lines;
}

export const screenshotLine = (bytes: number) => `Screenshot (about ${kb(bytes)})`;
