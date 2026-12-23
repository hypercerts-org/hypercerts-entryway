import assert from "node:assert/strict";
import { parse } from "svelte/compiler";

const open = '<div class="permission-row consent-app">';
const close = '<div id="consent-details"';

const textOf = (nodes) =>
  nodes
    .map((node) => {
      if (node.type === "Text") return node.data;
      return node.fragment ? textOf(node.fragment.nodes) : "";
    })
    .join("");

/**
 * What a reader sees in the consent page's application row: its decoded text
 * with whitespace collapsed. The row ends where the technical details begin,
 * and Svelte's own parser reads it, so no tag is stripped by pattern.
 */
export function consentClientText(html) {
  const start = html.indexOf(open);
  assert.notEqual(start, -1, "the page has no application row");
  const end = html.indexOf(close, start);
  assert.notEqual(end, -1, "the application row is not followed by details");
  const { fragment } = parse(html.slice(start, end), { modern: true });
  return textOf(fragment.nodes).replace(/\s+/g, " ").trim();
}
