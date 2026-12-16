// Sequential GET /_readyz through the shipped ingress, about five per second,
// one JSON line per response: send and arrival time, status, the answering instance
// (absent on the ingress's own refusal) and Retry-After. Recording starts after
// the first 200 and ends when the stop file exists.
import { appendFile, access } from "node:fs/promises";

const record = "/app/artifacts/shipped-ingress-requests.jsonl";
const stop = "/app/artifacts/shipped-ingress-stop";
const UUID_PATTERN =
  /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i;
const UUID_WIDTHS = [8, 4, 4, 4, 12];
const DIGITS_PATTERN = /^\d{1,6}$/;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const stopped = () =>
  access(stop).then(
    () => true,
    () => false,
  );

function parseInstanceId(value) {
  if (typeof value !== "string") return null;
  const match = UUID_PATTERN.exec(value);
  if (!match) return null;
  return match
    .slice(1)
    .map((group, index) =>
      Number.parseInt(group, 16).toString(16).padStart(UUID_WIDTHS[index], "0"),
    )
    .join("-");
}

function parseRetryAfter(value) {
  if (typeof value !== "string" || !DIGITS_PATTERN.test(value)) return null;
  return String(Number.parseInt(value, 10));
}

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
