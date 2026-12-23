const TAG_HEAD = /^<(\/?)([a-z][a-z0-9-]*|!doctype)(?=[\s/>])/i;
const SKIPPED = new Set(["script", "style", "title"]);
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
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
  sect: "\u00a7",
  para: "\u00b6",
  deg: "\u00b0",
  plusmn: "\u00b1",
  times: "\u00d7",
  divide: "\u00f7",
  middot: "\u00b7",
  bull: "\u2022",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  laquo: "\u00ab",
  raquo: "\u00bb",
  larr: "\u2190",
  rarr: "\u2192",
  uarr: "\u2191",
  darr: "\u2193",
  harr: "\u2194",
  frac14: "\u00bc",
  frac12: "\u00bd",
  frac34: "\u00be",
  minus: "\u2212",
  ne: "\u2260",
  le: "\u2264",
  ge: "\u2265",
  infin: "\u221e",
};

interface ScannedTag {
  readonly end: number;
  readonly closing: boolean;
  readonly name: string;
  readonly rawAttributes: string;
}

interface TextChunk {
  text: string;
  readonly pre: boolean;
}

interface RenderState {
  chunks: TextChunk[];
  pending: string;
  preDepth: number;
  link: { href: string; label: string } | undefined;
}

function scanTag(html: string, open: number): ScannedTag | null {
  const head = TAG_HEAD.exec(html.slice(open));
  if (!head) return null;
  const closing = head[1] === "/";
  const name = (head[2] ?? "").toLowerCase();
  let at = open + head[0].length;
  let quote = "";
  while (at < html.length) {
    const ch = html[at]!;
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return {
        end: at + 1,
        closing,
        name,
        rawAttributes: html.slice(open + head[0].length, at),
      };
    } else if (ch === "<") {
      return null;
    }
    at += 1;
  }
  return null;
}

function decodeEntities(value: string): string {
  return value.replace(
    /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,7}));/gi,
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

function skipMatching(raw: string, start: number, pattern: RegExp): number {
  let at = start;
  while (at < raw.length && pattern.test(raw[at]!)) at += 1;
  return at;
}

function readAttrValue(
  raw: string,
  start: number,
): { value: string; next: number } {
  const at = skipMatching(raw, start, /\s/);
  const quote = raw[at];
  if (quote === '"' || quote === "'") {
    const close = raw.indexOf(quote, at + 1);
    const end = close === -1 ? raw.length : close;
    return {
      value: decodeEntities(raw.slice(at + 1, end)),
      next: close === -1 ? raw.length : close + 1,
    };
  }
  const end = skipMatching(raw, at, /\S/);
  return { value: decodeEntities(raw.slice(at, end)), next: end };
}

function parseAttributes(rawAttributes: string): Map<string, string> {
  const raw = rawAttributes.replace(/\/\s*$/, "");
  const attrs = new Map<string, string>();
  let at = 0;
  while (at < raw.length) {
    const nameStart = skipMatching(raw, at, /[\s/]/);
    const nameEnd = skipMatching(raw, nameStart, /[^\s=/]/);
    const name = raw.slice(nameStart, nameEnd).toLowerCase();
    if (!name) break;
    at = skipMatching(raw, nameEnd, /\s/);
    if (raw[at] !== "=") continue;
    const { value, next } = readAttrValue(raw, at + 1);
    if (!attrs.has(name)) attrs.set(name, value);
    at = next;
  }
  return attrs;
}

function skipComment(html: string, open: number): number {
  const close = html.indexOf("-->", open + 4);
  return close === -1 ? html.length : close + 3;
}

function skipElement(html: string, start: number, name: string): number {
  const closing = new RegExp(`</${name}(?![a-z0-9-])[^>]*>`, "ig");
  closing.lastIndex = start;
  const match = closing.exec(html);
  return match ? match.index + match[0].length : html.length;
}

function separatorFor(name: string, closing: boolean): string {
  if (name === "hr") return "\n---\n";
  if (name === "li") return closing ? "" : "\n- ";
  if (name === "td" || name === "th") return closing ? " " : "";
  if (PARAGRAPH.has(name)) return "\n\n";
  if (BLOCK.has(name)) return "\n";
  return "";
}

function appendChunk(chunks: TextChunk[], text: string, pre: boolean): void {
  if (!text) return;
  const last = chunks.at(-1);
  if (last && last.pre === pre) last.text += text;
  else chunks.push({ text, pre });
}

function normalizeChunks(chunks: TextChunk[]): string {
  const formatted = chunks.map(({ text, pre }) =>
    pre
      ? text.replace(/\r\n?/g, "\n")
      : text.replace(/[ \t]*\n[ \t]*/g, "\n").replace(/\n{3,}/g, "\n\n"),
  );
  if (chunks[0] && !chunks[0].pre) formatted[0] = formatted[0]!.trimStart();
  const lastIndex = chunks.length - 1;
  if (lastIndex >= 0 && !chunks[lastIndex]!.pre)
    formatted[lastIndex] = formatted[lastIndex]!.trimEnd();
  return formatted.join("");
}

/** Mail content with a tag, comment or doctype is HTML; anything else is plain text. */
export function looksLikeHtml(content: string): boolean {
  let at = 0;
  while (at < content.length) {
    const open = content.indexOf("<", at);
    if (open === -1) return false;
    if (content.startsWith("<!--", open) || scanTag(content, open) !== null)
      return true;
    at = open + 1;
  }
  return false;
}

function flushPending(state: RenderState): void {
  if (!state.pending) return;
  const raw = state.pending;
  state.pending = "";
  const decoded = decodeEntities(
    state.preDepth > 0 ? raw : raw.replace(/\s+/g, " "),
  );
  appendChunk(state.chunks, decoded, state.preDepth > 0);
  if (state.link) state.link.label += decoded;
}

function handleImageTag(state: RenderState, tag: ScannedTag): void {
  flushPending(state);
  const alt = parseAttributes(tag.rawAttributes).get("alt") ?? "";
  appendChunk(state.chunks, alt, state.preDepth > 0);
  if (state.link) state.link.label += alt;
}

function handleAnchorTag(state: RenderState, tag: ScannedTag): void {
  flushPending(state);
  if (!tag.closing) {
    const href = parseAttributes(tag.rawAttributes).get("href");
    state.link =
      href && /^(https?:|mailto:)/i.test(href)
        ? { href, label: "" }
        : undefined;
    return;
  }
  if (!state.link) return;
  if (state.link.label.trim() !== state.link.href)
    appendChunk(state.chunks, ` (${state.link.href})`, state.preDepth > 0);
  state.link = undefined;
}

function handleTag(state: RenderState, tag: ScannedTag): void {
  if (tag.name === "img" && !tag.closing) handleImageTag(state, tag);
  else if (tag.name === "a") handleAnchorTag(state, tag);
  const separator = separatorFor(tag.name, tag.closing);
  if (separator) {
    flushPending(state);
    appendChunk(state.chunks, separator, false);
  }
  if (tag.name === "pre")
    state.preDepth = tag.closing
      ? Math.max(0, state.preDepth - 1)
      : state.preDepth + 1;
}

/**
 * A readable plain-text copy of HTML mail content. It reads the markup only:
 * nothing is fetched, scripts and styles are dropped, links keep their address
 * after the text, and entities are decoded.
 */
export function htmlToPlainText(html: string): string {
  const state: RenderState = {
    chunks: [],
    pending: "",
    preDepth: 0,
    link: undefined,
  };
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open === -1) {
      state.pending += html.slice(at);
      break;
    }
    state.pending += html.slice(at, open);
    if (html.startsWith("<!--", open)) {
      at = skipComment(html, open);
      continue;
    }
    const tag = scanTag(html, open);
    if (!tag) {
      state.pending += "<";
      at = open + 1;
      continue;
    }
    at =
      !tag.closing && SKIPPED.has(tag.name)
        ? skipElement(html, tag.end, tag.name)
        : tag.end;
    if (tag.closing || !SKIPPED.has(tag.name)) handleTag(state, tag);
  }
  flushPending(state);
  return normalizeChunks(state.chunks);
}
