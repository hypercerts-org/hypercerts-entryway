// Test-only preload for a real Entryway HTTP process. Never imported by production.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { interceptRegistryXrpc } from "./registry-request-hook.mjs";
const run = process.env.CRASH_PROBE_RUN;
const mode = process.env.CRASH_PROBE_MODE;
assert.match(run ?? "", /^[a-z0-9-]+$/);
assert.ok(["before-pds", "after-pds"].includes(mode));
let armed = true;
const parse = (body) => {
  if (typeof body !== "string") return {};
  return JSON.parse(body.startsWith("{") ? body : "{}");
};
const checkpoint = async (body) => {
  armed = false;
  writeFileSync(
    `/app/artifacts/crash-${run}-ready.json`,
    JSON.stringify({
      mode,
      did: body.did,
      handle: body.handle,
      pid: process.pid,
    }),
  );
  await new Promise(() => {}); // Host kills this whole container, including the actual HTTP process.
};
// The first pds1 creation goes through the pinned registry
// transport at pds1's public origin.
interceptRegistryXrpc(
  "com.atproto.server.createAccount",
  ({ url, body: text }) => {
    const body = parse(text);
    if (
      !armed ||
      new URL(url).origin !== "https://cluster1.atmosbox.test" ||
      !body.handle?.startsWith("crash-")
    )
      return undefined;
    if (mode === "before-pds") return checkpoint(body);
    return {
      onResponse(response) {
        assert.equal(response.statusCode, 200);
        response.resume();
        response.on("end", () => void checkpoint(body));
      },
    };
  },
);
