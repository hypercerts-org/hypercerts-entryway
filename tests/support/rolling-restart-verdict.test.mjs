import test from "node:test";
import assert from "node:assert/strict";
import { rollingRestartVerdict } from "./rolling-restart-verdict.mjs";

const S1 = 10_000;
const R1 = 20_000;
const S2 = 30_000;
const R2 = 40_000;
const initial = ["a0", "b0"];
const restarts = [
  { node: "entryway", replaced: "a0", replacement: "a1", stop: S1, ready: R1 },
  {
    node: "entryway-replica",
    replaced: "b0",
    replacement: "b1",
    stop: S2,
    ready: R2,
  },
];
const get = (instance, t) => ({
  method: "GET",
  status: 200,
  instance,
  retryAfter: null,
  t,
});
const post = (instance, t) => ({
  method: "POST",
  status: 401,
  instance,
  retryAfter: null,
  t,
});
const both = (instance, t) => [get(instance, t), post(instance, t + 1)];
// One GET and one POST from each listed node in each interval.
const acceptable = () => [
  ...both("a0", 1_000),
  ...both("b0", 2_000),
  ...both("b0", S1 + 2_000),
  ...both("a1", R1 + 1_000),
  ...both("b0", R1 + 2_000),
  ...both("a1", S2 + 2_000),
  ...both("a1", R2 + 1_000),
  ...both("b1", R2 + 2_000),
];
const verdict = (lines, overrides = {}) =>
  rollingRestartVerdict({ lines, restarts, initial, ...overrides });
const extra = (line) => verdict([...acceptable(), line]);
const line = (method, status, instance, retryAfter, t) => ({
  method,
  status,
  instance,
  retryAfter,
  t,
});

test("an acceptable record has no violated clause", () => {
  assert.deepEqual(verdict(acceptable()), []);
});

test("an ingress 502 at a stop", () => {
  assert.deepEqual(extra(line("POST", 502, null, null, S1 + 1)), [
    "a request failed",
    "a response came from the ingress, not from a node",
  ]);
});

test("an ingress 503 with Retry-After", () => {
  assert.deepEqual(extra(line("GET", 503, null, 2, S1 + 500)), [
    "a request failed",
    "a response came from the ingress, not from a node",
  ]);
});

test("a node's own 503", () => {
  assert.deepEqual(extra(line("GET", 503, "b0", 2, S1 + 500)), [
    "a request failed",
  ]);
});

test("no response at all", () => {
  assert.deepEqual(extra(line("POST", 0, null, null, S1 + 1)), [
    "a request failed",
  ]);
});

test("a success without an instance header", () => {
  assert.deepEqual(extra(line("GET", 200, null, null, S1 - 1000)), [
    "a response came from the ingress, not from a node",
  ]);
});

test("a node answers 404", () => {
  assert.deepEqual(extra(line("GET", 404, "b0", null, S1 - 1000)), [
    "an unexpected status",
  ]);
});

test("an authenticated-looking POST", () => {
  assert.deepEqual(extra(line("POST", 200, "b0", null, S1 - 1000)), [
    "an unexpected status",
  ]);
});

test("a replaced process answers late", () => {
  assert.deepEqual(extra(line("GET", 200, "a0", null, R1 + 1)), [
    "a replaced process answered after its replacement was ready",
  ]);
});

test("an unknown process", () => {
  assert.deepEqual(extra(line("GET", 200, "zz", null, R2 + 1)), [
    "an unknown process answered",
  ]);
});

test("nothing recorded during the second restart", () => {
  const lines = acceptable().filter(({ t }) => t < S2 || t > R2);
  assert.deepEqual(verdict(lines), ["the loop did not span the restarts"]);
});

test("one restart only", () => {
  assert.deepEqual(verdict(acceptable(), { restarts: restarts.slice(0, 1) }), [
    "an unknown process answered",
    "the loop did not span the restarts",
  ]);
});

test("a node never serves afterwards", () => {
  const lines = acceptable().filter(
    ({ instance, t }) => !(instance === "b1" && t > R2),
  );
  assert.deepEqual(verdict(lines), ["a node never served"]);
});

test("no line before the first stop", () => {
  const lines = acceptable().filter(({ t }) => t >= S1);
  assert.deepEqual(verdict(lines), [
    "the loop did not span the restarts",
    "a node never served",
  ]);
});

test("nothing recorded during the first restart", () => {
  const lines = acceptable().filter(({ t }) => t < S1 || t > R1);
  assert.deepEqual(verdict(lines), ["the loop did not span the restarts"]);
});

test("no line after the last ready", () => {
  const lines = acceptable().filter(({ t }) => t <= R2);
  assert.deepEqual(verdict(lines), [
    "the loop did not span the restarts",
    "a node never served",
  ]);
});
