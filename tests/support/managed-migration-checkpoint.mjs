// Test-only preload: consume one actual unchanged-PDS response, then lose it.
// The rejected-request mode corrupts only this nominated request authorization.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { interceptRegistryXrpc } from "./registry-request-hook.mjs";
const run = process.env.MANAGED_RECOVERY_RUN;
assert.match(run ?? "", /^[a-z0-9-]+$/);
const mode = process.env.MANAGED_RECOVERY_MODE ?? "consumed-success";
assert.ok(["consumed-success", "rejected-request"].includes(mode));
let armed = true;
const handle = `migration-${createHash("sha256").update(run).digest("hex").slice(0, 8)}.entryway.atmosbox.test`;
const parse = (body) =>
  typeof body === "string" && body.startsWith("{") ? JSON.parse(body) : {};
const recordConsumed = (did, upstreamStatus) =>
  writeFileSync(
    `/app/artifacts/managed-recovery-${run}-response.json`,
    JSON.stringify({
      did,
      method: "com.atproto.server.createAccount",
      upstreamResponseConsumed: true,
      fault: mode,
      upstreamStatus,
    }),
  );
const lost = () =>
  new DOMException(
    "Injected loss after consuming target create response",
    "TimeoutError",
  );
// The target creation goes through the pinned registry
// transport at pds2's public origin (the source signup on pds1 reuses the
// same handle, so the host matters).
interceptRegistryXrpc(
  "com.atproto.server.createAccount",
  ({ url, headers, body: text }) => {
    const body = parse(text);
    if (
      !armed ||
      new URL(url).origin !== "https://cluster2.atmosbox.test" ||
      body.handle !== handle
    )
      return undefined;
    armed = false;
    return {
      headers:
        mode === "rejected-request"
          ? {
              ...Object.fromEntries(
                Object.entries(headers ?? {}).filter(
                  ([name]) => name.toLowerCase() !== "authorization",
                ),
              ),
              authorization: "Bearer fixture-invalid-authorization",
            }
          : headers,
      onResponse(response, _deliver, fail) {
        try {
          assert.equal(
            response.statusCode,
            mode === "consumed-success" ? 200 : 401,
          );
        } catch (error) {
          response.resume();
          fail(error);
          return;
        }
        response.resume();
        response.on("end", () => {
          recordConsumed(body.did, response.statusCode);
          fail(lost());
        });
      },
    };
  },
);
