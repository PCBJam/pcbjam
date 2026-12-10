import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { brandHtml } from "./brand-html";
import { pageHead } from "./page-head";

// The editor's real index.html.
const INDEX = readFileSync(path.resolve(__dirname, "../../index.html"), "utf8");

const DEMO = {
  title: "PCBJam demo - KiCad in your browser",
  description: 'KiCad in your browser, no account needed. "Open" & edit.',
  url: "https://demo.pcbjam.com/",
};

describe("pageHead", () => {
  it("leaves the page untouched when the build names nothing", () => {
    expect(pageHead(INDEX, {})).toBe(INDEX);
    expect(pageHead(INDEX, { title: " ", description: "", url: undefined })).toBe(INDEX);
  });

  it("the neutral page names no host and no stage of the product", () => {
    expect(INDEX).toContain("<title>PCBJam</title>");
    expect(INDEX).not.toMatch(/rel="canonical"|og:url/);
    expect(INDEX).not.toMatch(/alpha|demo<\/title>/i);
  });

  it("sets the title in the tab and in both previews", () => {
    const html = pageHead(INDEX, DEMO);
    expect(html).toContain(`<title>${DEMO.title}</title>`);
    expect(html).toContain(`<meta property="og:title" content="${DEMO.title}" />`);
    expect(html).toContain(`<meta name="twitter:title" content="${DEMO.title}" />`);
  });

  it("sets all three descriptions, escaped for an attribute", () => {
    const html = pageHead(INDEX, DEMO);
    const escaped = "KiCad in your browser, no account needed. &quot;Open&quot; &amp; edit.";
    expect(html.split(`content="${escaped}"`).length - 1).toBe(3);
    expect(html).not.toContain("PCBJam - KiCad in your browser.");
  });

  it("adds the page's address once, as canonical and og:url, inside the head", () => {
    const html = pageHead(INDEX, DEMO);
    const head = html.slice(html.indexOf("<head>"), html.indexOf("</head>"));
    expect(head).toContain('<link rel="canonical" href="https://demo.pcbjam.com/" />');
    expect(head).toContain('<meta property="og:url" content="https://demo.pcbjam.com/" />');
    expect(html.split('rel="canonical"').length - 1).toBe(1);
  });

  // What editor.pcbjam.com serves: scripts/deploy/build-editor.mjs empties the
  // three page values and passes the release brand. Spelled out, so a change to
  // index.html that would alter the editor's head has to change this test too.
  it("the editor build gets the neutral head with the brand's image, and no address", () => {
    const html = brandHtml(pageHead(INDEX, { title: "", description: "", url: "" }), "https://app.pcbjam.com/brand");
    const head = html.slice(html.indexOf("<head>"), html.indexOf("</head>"));
    expect(head).toContain("<title>PCBJam</title>");
    expect(head).toContain('<meta property="og:title" content="PCBJam" />');
    expect(head).toContain('<meta name="twitter:title" content="PCBJam" />');
    expect(head.split('content="PCBJam - KiCad in your browser."').length - 1).toBe(3);
    expect(head).toContain('<meta property="og:image" content="https://app.pcbjam.com/brand/og-demo.png" />');
    expect(head).toContain('<meta name="twitter:image" content="https://app.pcbjam.com/brand/og-demo.png" />');
    expect(head).not.toMatch(/rel="canonical"|og:url|demo\.pcbjam\.com|alpha/i);
  });

  it("keeps the social image for the brand step to move", () => {
    expect(pageHead(INDEX, DEMO)).toContain('content="https://demo.pcbjam.com/og/og-demo.png"');
  });
});
