import assert from "node:assert/strict";
import test from "node:test";
import { renderExperiencePage } from "../../dist/src/ui/page.js";
import { newScriptNonce, scriptTag } from "../../dist/src/ui/page-script.js";

test("each page draws its own unguessable nonce", () => {
  const nonces = new Set(Array.from({ length: 20 }, newScriptNonce));
  assert.equal(nonces.size, 20);
  for (const nonce of nonces) assert.match(nonce, /^[A-Za-z0-9+/]{22}==$/);
});

test("a script tag and the policy built from one nonce agree", () => {
  const scriptNonce = newScriptNonce();
  const { html, contentSecurityPolicy } = renderExperiencePage({
    title: "Sign in",
    body: `<p>Hi</p>${scriptTag(scriptNonce, "void 0")}`,
    policy: { scriptNonce },
  });
  assert.ok(html.includes(`<script nonce="${scriptNonce}">void 0</script>`));
  assert.ok(
    contentSecurityPolicy.includes(`script-src 'nonce-${scriptNonce}'`),
  );
});
