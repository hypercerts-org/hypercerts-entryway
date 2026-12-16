// Mixed requests through the shipped ingress while the rolling-restart journey
// replaces both nodes: GET public metadata twice, then an unauthenticated POST
// twice, one request every 200 ms, so each round-robin upstream receives both
// methods. One JSON line per response: send and arrival time, method, status
// (0 when no response arrived), the answering instance (absent on the
// ingress's own answers) and Retry-After. Recording starts after the
// preflight and ends when the stop file exists.
import http from "node:http";
import { appendFile, access } from "node:fs/promises";
import { readSandboxConfig } from "./sandbox-hosts.mjs";
import { parseInstanceId, parseRetryAfter } from "./helpers/ingress-record.mjs";

const record = "/app/artifacts/rolling-restart-requests.jsonl";
const stop = "/app/artifacts/rolling-restart-stop";
const target = { host: "shipped-ingress", port: 8080 };
const issuerHost = new URL((await readSandboxConfig()).issuer).host;
const requests = [
  ["GET", "/.well-known/oauth-authorization-server"],
  ["GET", "/.well-known/oauth-authorization-server"],
  ["POST", "/admin/pds-registry/hosts"],
  ["POST", "/admin/pds-registry/hosts"],
];
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const stopped = () =>
  access(stop).then(
    () => true,
    () => false,
  );

// Node's fetch cannot set Host, so use node:http. Resolves with the parsed
// response parts only; a failed request keeps status 0.
function send(method, path) {
  const line = {
    sent: Date.now(),
    t: 0,
    method,
    status: 0,
    instance: null,
    retryAfter: null,
  };
  return new Promise((resolve) => {
    const finish = () => {
      line.t = Date.now();
      resolve(line);
    };
    const body = method === "POST" ? "{}" : undefined;
    const request = http.request(
      {
        ...target,
        method,
        path,
        timeout: 10_000,
        headers: {
          host: issuerHost,
          ...(body
            ? {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(body),
              }
            : {}),
        },
      },
      (response) => {
        response.on("error", finish);
        response.on("end", () => {
          line.status = Number.isSafeInteger(response.statusCode)
            ? response.statusCode
            : 0;
          line.instance = parseInstanceId(
            response.headers["x-entryway-instance"],
          );
          line.retryAfter = parseRetryAfter(response.headers["retry-after"]);
          finish();
        });
        response.resume();
      },
    );
    request.on("timeout", () => request.destroy());
    request.on("error", finish);
    request.end(body);
  });
}

const deadline = Date.now() + 30_000;
let get = await send(...requests[0]);
while (get.status !== 200 || get.instance === null) {
  if (Date.now() > deadline) break;
  await pause(200);
  get = await send(...requests[0]);
}
const post = await send(...requests[2]);
if (
  get.status !== 200 ||
  get.instance === null ||
  post.status !== 401 ||
  post.instance === null
) {
  console.error(
    `code=ROLLING_LOOP_PREFLIGHT get=${get.status} post=${post.status}`,
  );
  process.exit(1);
}
for (let turn = 0; !(await stopped()); turn++) {
  const sent = Date.now();
  const line = await send(...requests[turn % requests.length]);
  await appendFile(record, `${JSON.stringify(line)}\n`);
  await pause(Math.max(0, sent + 200 - Date.now()));
}
