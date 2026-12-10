/**
 * The page's title, description and address, per build. index.html carries
 * neutral values, which the backed editor, a fork and a dev checkout keep. A
 * build that is a public page of its own (the demo, scripts/deploy/build-demo.mjs)
 * gives its own through VITE_PAGE_TITLE / VITE_PAGE_DESCRIPTION / VITE_PAGE_URL,
 * and vite.config.ts applies them here at build time: a link-preview crawler
 * reads the HTML and runs no script.
 *
 * `url` is the page's one public address. It becomes the canonical link and
 * `og:url`; index.html has neither, because the same file ships on more than
 * one host.
 */
export interface PageHead {
  title?: string;
  description?: string;
  url?: string;
}

function attr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Replace the `content` of every meta tag whose `name` or `property` is `key`. */
function setMeta(html: string, key: string, value: string): string {
  const tag = new RegExp(`(<meta\\s+(?:name|property)="${key}"\\s+content=")[^"]*(")`, "g");
  return html.replace(tag, (_m, open: string, close: string) => `${open}${attr(value)}${close}`);
}

export function pageHead(html: string, head: PageHead): string {
  const title = head.title?.trim();
  const description = head.description?.trim();
  const url = head.url?.trim();
  let out = html;
  if (title) {
    out = out.replace(/<title>[^<]*<\/title>/, () => `<title>${attr(title)}</title>`);
    for (const key of ["og:title", "twitter:title"]) out = setMeta(out, key, title);
  }
  if (description) {
    for (const key of ["description", "og:description", "twitter:description"]) out = setMeta(out, key, description);
  }
  if (url) {
    out = out.replace(
      "</head>",
      () => `  <meta property="og:url" content="${attr(url)}" />\n    <link rel="canonical" href="${attr(url)}" />\n  </head>`,
    );
  }
  return out;
}
