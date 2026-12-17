import { randomBytes } from "node:crypto";

/**
 * A page that ships script draws one nonce, appends each script with
 * `scriptTag`, and passes the nonce as `scriptNonce` in its page policy, which
 * puts it in the response's `script-src`. Several scripts on a page share the
 * nonce.
 */
export function newScriptNonce(): string {
  return randomBytes(16).toString("base64");
}

export function scriptTag(nonce: string, source: string): string {
  return `<script nonce="${nonce}">${source}</script>`;
}
