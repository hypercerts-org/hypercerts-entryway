// The activation window through the shipped ingress: after activation the
// un-restarted bootstrap nodes fail /_readyz, so the ingress withdraws them
// and refuses; once one node restarts, it alone serves.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const ingress = { hostname: "shipped-ingress", port: 8080 };
const nodes = {
  "bootstrap-a": { hostname: "bootstrap-a", port: 3000 },
  "bootstrap-b": { hostname: "bootstrap-b", port: 3000 },
};
const statusUrl = "https://certified.instatus.com";
const refusal = {
  error: "ServiceUnavailable",
  message: `The service is temporarily unavailable. Check ${statusUrl} for current status.`,
};
const config = JSON.parse(await readFile("/config/bootstrap.json", "utf8"));
const issuerHost = new URL(config.issuer).host;

// The ingress keeps looking for a ready upstream for 5 s before it refuses.
const get = (target, path, headers = {}) =>
  new Promise((resolve, reject) => {
    const request = http.get(
      { ...target, path, headers, timeout: 15000 },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body,
          }),
        );
      },
    );
    request.on("timeout", () =>
      request.destroy(new Error("request timed out")),
    );
    request.on("error", reject);
  });
const viaIngress = (headers = {}) =>
  get(ingress, "/login", { host: issuerHost, ...headers });

// Polls until a response is accepted, for at most the given time. Connection
// errors and responses the caller tolerates mean "not yet"; anything else fails.
const awaitResponse = async (send, accept, ms, tolerate = () => true) => {
  const deadline = Date.now() + ms;
  for (;;) {
    let response;
    let last;
    try {
      response = await send();
      last = `status ${response.status}`;
      if (accept(response)) return;
      assert.ok(tolerate(response), `unexpected status ${response.status}`);
    } catch (error) {
      if (response) throw error;
      last = `error ${error.code ?? error.message}`;
    }
    assert.ok(
      Date.now() < deadline,
      `no accepted response before the deadline; last seen: ${last}`,
    );
    await delay(250);
  }
};
const assertAliveBootstrap = async (target) => {
  const health = await get(target, "/_health");
  assert.equal(health.status, 200);
  assert.equal(JSON.parse(health.body).role, "registry-bootstrap");
};
const anchorHrefs = (html) =>
  Array.from(html.matchAll(/<a\s[^>]*?href="([^"]*)"/g), (match) => match[1]);
const isRefusal = (response) =>
  response.status === 503 && !("x-entryway-instance" in response.headers);

const mode = process.argv[2];
if (mode === "stale") {
  await awaitResponse(viaIngress, isRefusal, 8000);
  for (let index = 0; index < 8; index += 1) {
    const response = await viaIngress();
    assert.equal(response.status, 503);
    assert.equal(response.headers["retry-after"], "2");
    assert.equal(response.headers["x-entryway-instance"], undefined);
    assert.deepEqual(JSON.parse(response.body), refusal);
  }
  console.log("shipped-ingress stale: stale nodes withdrawn, ingress refuses");
  const page = await viaIngress({ accept: "text/html" });
  assert.equal(page.status, 503);
  // The status page, then the "Powered by Certified" link every page carries.
  assert.deepEqual(anchorHrefs(page.body), [
    statusUrl,
    "https://certified.app/",
  ]);
  console.log("shipped-ingress stale: browsers get the unavailable page");
  for (const target of Object.values(nodes)) {
    await assertAliveBootstrap(target);
    assert.equal((await get(target, "/_readyz")).status, 503);
  }
  console.log("shipped-ingress stale: both nodes alive and unready directly");
} else if (mode === "one-restarted") {
  const ready = await get(nodes["bootstrap-a"], "/_readyz");
  assert.equal(ready.status, 200);
  const instance = ready.headers["x-entryway-instance"];
  assert.ok(instance);
  await awaitResponse(
    viaIngress,
    (response) =>
      response.status === 200 &&
      Boolean(response.headers["x-entryway-instance"]),
    10000,
    isRefusal,
  );
  for (let index = 0; index < 16; index += 1) {
    const response = await viaIngress();
    assert.equal(response.status, 200);
    assert.equal(response.headers["x-entryway-instance"], instance);
  }
  console.log(
    "shipped-ingress one-restarted: every request served by the restarted node",
  );
  await assertAliveBootstrap(nodes["bootstrap-b"]);
  assert.equal((await get(nodes["bootstrap-b"], "/_readyz")).status, 503);
  console.log(
    "shipped-ingress one-restarted: stale node still unready directly",
  );
} else {
  throw new Error("mode must be stale or one-restarted");
}
