import test from "node:test";
import assert from "node:assert/strict";
import {
  managedSourceForDid,
  outgoingGoatSandbox,
  stockGoatFailure,
} from "./outgoing-goat.mjs";

const project = "hypercerts-entryway-outgoing-test";
const access = {
  schemaVersion: 1,
  project,
  sourceUrl: "https://pds3.example.test",
  destinationUrls: [
    "https://cluster1.example.test",
    "https://cluster2.example.test",
  ],
  entrywayUrl: "https://entryway.example.test",
  plcUrl: "https://plc.example.test",
  mailpitUrl: "https://mailpit.example.test",
};
const config = {
  issuer: access.entrywayUrl,
  plcUrl: access.plcUrl,
  pds: access.destinationUrls.map((url, i) => ({
    id: `pds${i + 1}`,
    did: `did:web:${new URL(url).host}`,
    url,
  })),
};
const sandbox = { project, mailpitUrl: access.mailpitUrl };
const did = `did:plc:${"a".repeat(24)}`;
const service = (serviceEndpoint) => ({
  id: "#atproto_pds",
  type: "AtprotoPersonalDataServer",
  serviceEndpoint,
});

test("outgoingGoatSandbox uses the standalone route as destination and the DID selects the managed source", () => {
  const { independentDestination, managed } = outgoingGoatSandbox(
    access,
    config,
    sandbox,
  );
  assert.deepEqual(independentDestination, {
    origin: access.sourceUrl,
    did: "did:web:pds3.example.test",
  });
  assert.deepEqual(
    managedSourceForDid(
      managed,
      { id: did, service: [service(`${config.pds[1].url}/`)] },
      did,
    ),
    {
      origin: config.pds[1].url,
      did: config.pds[1].did,
    },
  );
});

test("outgoingGoatSandbox rejects equivalent source/destination origins, mismatched routes and unowned runs", () => {
  assert.throws(
    () =>
      outgoingGoatSandbox(
        { ...access, sourceUrl: `${config.pds[0].url}/` },
        config,
        sandbox,
      ),
    /distinct sandbox origins/,
  );
  assert.throws(
    () =>
      outgoingGoatSandbox(
        access,
        { ...config, pds: [...config.pds].reverse() },
        sandbox,
      ),
    /did not match/,
  );
  assert.throws(
    () =>
      outgoingGoatSandbox(access, config, {
        ...sandbox,
        project: "hypercerts-entryway",
      }),
    /owned sandbox/,
  );
  assert.throws(
    () =>
      outgoingGoatSandbox(access, config, {
        ...sandbox,
        mailpitUrl: "https://foreign.example.test",
      }),
    /owned sandbox/,
  );
});

test("managedSourceForDid refuses unexpected, noncanonical or ambiguous PDS authority", () => {
  const { managed } = outgoingGoatSandbox(access, config, sandbox);
  for (const origin of [access.sourceUrl, access.entrywayUrl])
    assert.throws(
      () =>
        managedSourceForDid(
          managed,
          { id: did, service: [service(origin)] },
          did,
        ),
      /owned managed PDS/,
    );
  assert.throws(
    () =>
      managedSourceForDid(
        managed,
        { id: did, service: [service(`${config.pds[0].url}/xrpc`)] },
        did,
      ),
    /HTTPS origin/,
  );
  assert.throws(
    () =>
      managedSourceForDid(
        managed,
        { id: did, service: config.pds.map(({ url }) => service(url)) },
        did,
      ),
    /Invalid public DID document/,
  );
});

test("stockGoatFailure distinguishes preferences and final source deactivation without returning child output", () => {
  for (const [message, stage] of [
    ["failed fetching old preferences", "source-preferences-read"],
    ["failed deactivating old host", "source-deactivate"],
  ]) {
    assert.deepEqual(
      stockGoatFailure({
        code: 255,
        message: "private child invocation",
        stdout: "private child stdout",
        stderr: `time=synthetic level=INFO msg="private"\nerror: ${message}: private child stderr\n`,
      }),
      { exit: 255, stage },
    );
  }
  assert.deepEqual(
    stockGoatFailure({
      code: "PRIVATE",
      stderr: "error: unrelated private detail",
    }),
    { exit: "unavailable", stage: "unclassified" },
  );
  assert.deepEqual(
    stockGoatFailure({
      code: 255,
      stdout: "error: failed deactivating old host: private",
      stderr: "error: unexpected",
    }),
    { exit: 255, stage: "unclassified" },
  );
  assert.deepEqual(
    stockGoatFailure({
      code: 255,
      stderr:
        "error: failed deactivating old host: private\nerror: failed fetching old preferences: private",
    }),
    { exit: 255, stage: "unclassified" },
  );
});
