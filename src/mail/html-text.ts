const TAG = /<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>|<!--|<!doctype/i;
const TAG_AT = /<(\/?)([a-z][a-z0-9-]*|!doctype)(?:\s[^<>]*)?\/?>/iy;
const SKIPPED = ["script", "style", "title"];
const BLOCK = new Set([
  "address",
  "article",
  "aside",
  "div",
  "footer",
  "header",
  "main",
  "nav",
  "section",
  "tr",
  "pre",
  "dl",
  "dt",
  "dd",
  "br",
  "hr",
]);
const PARAGRAPH = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "table",
  "blockquote",
]);
const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  copy: "\u00a9",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
};

/** Mail content with a tag, comment or doctype is HTML; anything else is plain text. */
export function looksLikeHtml(content: string): boolean {
  return TAG.test(content);
}

function decodeEntities(value: string): string {
  return value.replace(
    /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi,
    (whole, dec, hex, name) => {
      if (name) return NAMED[name.toLowerCase()] ?? whole;
      const point = dec ? Number(dec) : Number.parseInt(hex, 16);
      if (
        point === 0 ||
        point > 0x10ffff ||
        (point >= 0xd800 && point <= 0xdfff)
      )
        return whole;
      return String.fromCodePoint(point);
    },
  );
}

function attribute(tag: string, name: string): string | undefined {
  const match = new RegExp(
    `\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    "i",
  ).exec(tag);
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value === undefined ? undefined : decodeEntities(value);
}

/**
 * A readable plain-text copy of HTML mail content. It reads the markup only:
 * nothing is fetched, scripts and styles are dropped, links keep their address
 * after the text, and entities are decoded.
 */
export function htmlToPlainText(html: string): string {
  let out = "";
  let pending = "";
  let link: string | undefined;
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    const textEnd = open === -1 ? html.length : open;
    pending += html.slice(at, textEnd);
    if (open === -1) break;
    if (html.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 4);
      at = close === -1 ? html.length : close + 3;
      continue;
    }
    TAG_AT.lastIndex = open;
    const tagMatch = TAG_AT.exec(html);
    if (!tagMatch) {
      pending += "<";
      at = open + 1;
      continue;
    }
    const [tag, slash = "", rawName = ""] = tagMatch;
    const name = rawName.toLowerCase();
    at = open + tag.length;
    if (!slash && SKIPPED.includes(name)) {
      const closing = new RegExp(`</${name}(?![a-z0-9-])[^>]*>`, "ig");
      closing.lastIndex = at;
      const close = closing.exec(html);
      at = close ? close.index + close[0].length : html.length;
      continue;
    }
    let separator = "";
    if (name === "li" && !slash) separator = "\n- ";
    else if (name === "td" || name === "th") separator = slash ? " " : "";
    else if (PARAGRAPH.has(name)) separator = "\n\n";
    else if (BLOCK.has(name)) separator = "\n";
    if (name === "hr") separator = "\n---\n";
    if (name === "img" && !slash) pending += attribute(tag, "alt") ?? "";
    if (name === "a") {
      if (!slash) link = attribute(tag, "href");
      else if (link !== undefined) {
        if (/^(https?:|mailto:)/i.test(link) && !pending.includes(link))
          pending += ` (${link})`;
        link = undefined;
      }
    }
    if (separator) {
      out += decodeEntities(pending.replace(/\s+/g, " ")) + separator;
      pending = "";
    }
  }
  out += decodeEntities(pending.replace(/\s+/g, " "));
  return out
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
