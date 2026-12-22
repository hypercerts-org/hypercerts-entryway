import assert from "node:assert/strict";
import { parse } from "svelte/compiler";

const open = '<div class="consent-client">';

const textOf = (nodes) =>
  nodes
    .map((node) => {
      if (node.type === "Text") return node.data;
      return node.fragment ? textOf(node.fragment.nodes) : "";
    })
    .join("");

/**
 * What a reader sees in the consent page's app-identity block: its decoded
 * text with whitespace collapsed. The block holds only paragraphs, `strong`
 * and `code`, so Svelte's own parser reads it without any tag stripping.
 */
export function consentClientText(html) {
  const start = html.indexOf(open);
  assert.notEqual(start, -1, "the page has no app-identity block");
  const end = html.indexOf("</div>", start);
  assert.notEqual(end, -1, "the app-identity block is not closed");
  const { fragment } = parse(html.slice(start, end + "</div>".length), {
    modern: true,
  });
  return textOf(fragment.nodes).replace(/\s+/g, " ").trim();
}
