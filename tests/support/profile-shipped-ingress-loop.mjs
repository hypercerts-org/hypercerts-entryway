// Sequential GET /_readyz through the shipped ingress, about five per second,
// one JSON line per response: send and arrival time, status, the answering instance
// (absent on the ingress's own refusal) and Retry-After. Recording starts after
// the first 200 and ends when the stop file exists.
import { appendFile, access } from "node:fs/promises";
import { parseInstanceId, parseRetryAfter } from "./helpers/ingress-record.mjs";

const record = "/app/artifacts/shipped-ingress-requests.jsonl";
const stop = "/app/artifacts/shipped-ingress-stop";
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const stopped = () =>
  access(stop).then(
    () => true,
    () => false,
  );

async function request() {
  const line = {
    sent: Date.now(),
    t: 0,
    status: 0,
    instance: null,
    retryAfter: null,
  };
  try {
    const response = await fetch(
      "http://shipped-ingress:8080/_readyz", // NOSONAR: sandbox network, no TLS endpoint
      { signal: AbortSignal.timeout(10_000) },
    );
    await response.arrayBuffer();
    line.status = Number.isSafeInteger(response.status) ? response.status : 0;
    line.instance = parseInstanceId(
      response.headers.get("x-entryway-instance"),
    );
    line.retryAfter = parseRetryAfter(response.headers.get("retry-after"));
  } catch {
    // A failed request keeps status 0.
  }
  line.t = Date.now();
  return line;
}

const deadline = Date.now() + 30_000;
while ((await request()).status !== 200) {
  if (Date.now() > deadline)
    throw new Error("The shipped ingress did not become ready");
  await pause(200);
}
while (!(await stopped())) {
  const sent = Date.now();
  await appendFile(record, `${JSON.stringify(await request())}\n`);
  await pause(Math.max(0, sent + 200 - Date.now()));
}
