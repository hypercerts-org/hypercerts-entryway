import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_POLICY_STATEMENTS,
  requirePolicy,
} from "../../../dist/src/http/ucan/policy.js";

const args = {
  uri: "entryway:pds:host-a",
  input: {
    subject: { did: "did:plc:one" },
    count: 3,
    empty: null,
    tags: ["a", "b"],
    text: "Alice*, Bob, Carol.",
    bytes: new Uint8Array([1, 2]),
  },
};

const holds = (...policy) => requirePolicy(policy, args);
const refuses = (reason, ...policy) =>
  assert.throws(() => holds(...policy), { name: "UcanError", reason });
const fails = (...policy) => refuses("ucan_policy", ...policy);

const TRUE = ["==", ".input.count", 3];
const FALSE = ["==", ".input.count", 4];
const MISSING = ["==", ".input.absent", 3];

test("equality compares whole values", () => {
  holds(TRUE);
  holds(["==", ".input.subject.did", "did:plc:one"]);
  holds(["==", ".input.tags", ["a", "b"]]);
  holds(["==", ".input.subject", { did: "did:plc:one" }]);
  holds(["==", ".input.empty", null]);
  holds(["==", ".input.bytes", new Uint8Array([1, 2])]);
  holds(["==", ".", structuredClone(args)]);
  fails(["==", ".input.subject.did", "did:plc:two"]);
  fails(["==", ".input.tags", ["b", "a"]]);
  fails(["==", ".input.count", "3"]);
  fails(["==", ".input.subject", { did: "did:plc:one", extra: 1 }]);
  holds(["!=", ".input.count", 4]);
  fails(["!=", ".input.count", 3]);
});

test("a pattern matches with wildcards and escaped asterisks", () => {
  holds(["like", ".input.subject.did", "did:plc:*"]);
  holds(["like", ".input.subject.did", "*one"]);
  holds(["like", ".input.subject.did", "d*plc*e"]);
  holds(["like", ".input.subject.did", "did:plc:one"]);
  holds(["like", ".input.subject.did", "**"]);
  holds(["like", ".input.text", String.raw`Alice\*, Bob*, Carol.`]);
  fails(["like", ".input.text", String.raw`Alice\*, Bob*, Carol`]);
  fails(["like", ".input.text", String.raw`Alice\*, Bob\*, Carol.`]);
  fails(["like", ".input.subject.did", "did:plc"]);
  fails(["like", ".input.subject.did", "did:plc:one*one"]);
  fails(["like", ".input.subject.did", "did?plc:one"]);
  fails(["like", ".input.subject.did", "*one*two*"]);
  fails(["like", ".input.count", "*"]);
  // Text that starts the search again inside a partial match.
  const holdsIn = (text, pattern) =>
    requirePolicy([["like", ".", pattern]], text);
  holdsIn("aabaabaaab", "*aabaaa*b");
  holdsIn("abababac", "*ababac*");
  holdsIn("abcabcd", "a*bcd*");
  assert.throws(() => holdsIn("abababab", "*ababac*"), {
    reason: "ucan_policy",
  });
  assert.throws(() => holdsIn("aba", "*ab*ba*"), { reason: "ucan_policy" });
});

test("connectives combine what they contain", () => {
  holds(["and", [TRUE, TRUE]]);
  fails(["and", [TRUE, FALSE]]);
  holds(["or", [FALSE, TRUE]]);
  fails(["or", [FALSE, FALSE]]);
  holds(["not", FALSE]);
  fails(["not", TRUE]);
  holds(["and", []], ["or", []]);
  fails(["not", ["or", []]]);
  holds();
  holds(TRUE, TRUE);
  fails(TRUE, FALSE);
});

test("a missing value never makes a policy hold", () => {
  for (const selector of [
    ".input.absent",
    ".input.subject.did.deeper",
    ".input.tags.length",
    ".input.bytes.length",
    ".input.constructor",
    ".input.empty.deeper",
  ]) {
    fails(["==", selector, null]);
    fails(["!=", selector, "text"]);
    fails(["like", selector, "*"]);
    fails(["not", ["==", selector, null]]);
    fails(["not", ["like", selector, "text"]]);
  }
  fails(["not", ["and", [TRUE, MISSING]]]);
  fails(["not", ["or", [FALSE, MISSING]]]);
  // The value decides nothing in these.
  holds(["or", [MISSING, TRUE]]);
  holds(["not", ["and", [MISSING, FALSE]]]);
});

test("a statement outside the subset refuses whatever surrounds it", () => {
  const statements = [
    ["<", ".input.count", 4],
    ["<=", ".input.count", 4],
    [">", ".input.count", 2],
    [">=", ".input.count", 2],
    ["all", ".input.tags", ["like", ".", "*"]],
    ["any", ".input.tags", ["==", ".", "a"]],
    ["===", ".input.count", 3],
    ["==/2", ".input.count", 3],
    [["=="], ".input.count", 3],
    [{ toString: 1 }, ".input.count", 3],
    ["==", ".input.count"],
    ["==", ".input.count", 3, 3],
    ["not", TRUE, TRUE],
    ["and", TRUE, TRUE],
    ["and", "text"],
    ["or", { statement: TRUE }],
    ["not", "text"],
    ["like", ".input.text", 3],
    ["like", ".input.absent", 3],
    ["like", ".input.text", String.raw`Alice\\*`],
    ["like", ".input.text", String.raw`Alice\n*`],
    [],
    "==",
    { "==": [".input.count", 3] },
    null,
  ];
  for (const statement of statements) {
    refuses("ucan_policy_unsupported", statement);
    refuses("ucan_policy_unsupported", FALSE, statement);
    refuses("ucan_policy_unsupported", ["or", [TRUE, statement]]);
    refuses("ucan_policy_unsupported", ["and", [FALSE, statement]]);
    refuses("ucan_policy_unsupported", ["not", statement]);
  }
});

test("a selector outside the subset is refused", () => {
  const selectors = [
    "",
    "input",
    "..input",
    ".input.",
    ".input..count",
    ".input.tags[0]",
    ".input.tags[-1]",
    ".input.tags[0:1]",
    ".input.tags[]",
    '.input["count"]',
    ".input.count?",
    ".input.absent?",
    ".input.count\n",
    ".input.0",
    ".input.$type",
    7,
    null,
  ];
  for (const selector of selectors)
    for (const operator of ["==", "!=", "like"])
      refuses("ucan_policy_unsupported", [operator, selector, "text"]);
});

test("the statements of a request are counted before any is evaluated", () => {
  assert.equal(MAX_POLICY_STATEMENTS, 64);
  const many = (count) => Array.from({ length: count }, () => TRUE);
  holds(...many(64));
  refuses("ucan_policy_size", ...many(65));
  holds(["and", many(63)]);
  refuses("ucan_policy_size", ["and", many(64)]);
  refuses("ucan_policy_size", ["not", ["or", many(63)]]);
  refuses("ucan_policy_size", ["unknown", ".input", 1], ...many(64));
});

test("a pattern is matched in time linear to the text", () => {
  // For `indexOf` this takes seconds.
  const text = "a".repeat(120_000);
  const half = "a".repeat(30_000);
  const statement = ["like", ".", `*${half}b${half}*`];
  const start = performance.now();
  assert.throws(() => requirePolicy(new Array(10).fill(statement), text), {
    reason: "ucan_policy",
  });
  assert.ok(performance.now() - start < 1000);
});
