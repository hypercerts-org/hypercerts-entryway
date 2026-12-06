import test from "node:test";
import assert from "node:assert/strict";
import { managedSourceForDid, outwardSandbox } from "./outward-sandbox.mjs";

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
// Real shapes. hosts.json: tests/support/configure.mjs writes
// [{ id, url, internalUrl, did, ...secrets }] for pds1 and pds2 with url from
// PDS1_URL/PDS2_URL (the cluster1/cluster2 routes in
// tests/atmosphere/stacks/hypercerts-entryway.definition.json) and
// did = did:web of that host. readSandboxConfig() merges it into the Entryway
// public config as `pds` (tests/support/sandbox-hosts.mjs). The raw config has
// no `pds`. start-pds.mjs gives each PDS hostname = new URL(host.url).host, so
// its DID documents name the cluster origin, not a pds1/pds2 service host.
const hosts = access.destinationUrls.map((url, i) => ({
  id: `pds${i + 1}`,
  url,
  internalUrl: `http://pds${i + 1}:3000`,
  did: `did:web:${new URL(url).host}`,
  adminPassword: "a".repeat(64),
  callbackToken: "b".repeat(43),
  jwtSecret: "c".repeat(64),
  plcRotationKeyHex: "d".repeat(64),
}));
const rawConfig = {
  version: 1,
  issuer: access.entrywayUrl,
  serviceDid: "did:web:entryway.example.test",
  clientUrl: "https://client.example.test",
  handleDomains: [".entryway.test"],
  plcUrl: access.plcUrl,
};
const config = { ...rawConfig, pds: hosts };
const sandbox = { project, mailpitUrl: access.mailpitUrl };
const did = `did:plc:${"a".repeat(24)}`;
const service = (serviceEndpoint) => ({
  id: "#atproto_pds",
  type: "AtprotoPersonalDataServer",
  serviceEndpoint,
});

test("outwardSandbox uses the standalone route as destination and the DID selects the managed source", () => {
  const { independentDestination, managed } = outwardSandbox(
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

test("outwardSandbox rejects equivalent source/destination origins, mismatched routes and unowned runs", () => {
  assert.throws(
    () =>
      outwardSandbox(
        { ...access, sourceUrl: `${config.pds[0].url}/` },
        config,
        sandbox,
      ),
    /distinct sandbox origins/,
  );
  assert.throws(
    () =>
      outwardSandbox(
        access,
        { ...config, pds: [...config.pds].reverse() },
        sandbox,
      ),
    /did not match/,
  );
  assert.throws(
    () =>
      outwardSandbox(access, config, {
        ...sandbox,
        project: "hypercerts-entryway",
      }),
    /owned sandbox/,
  );
  assert.throws(
    () =>
      outwardSandbox(access, config, {
        ...sandbox,
        mailpitUrl: "https://foreign.example.test",
      }),
    /owned sandbox/,
  );
});

test("outwardSandbox rejects the raw config without hosts and the pre-registry pds shape", () => {
  assert.throws(
    () => outwardSandbox(access, rawConfig, sandbox),
    /owned sandbox/,
  );
  assert.throws(
    () => outwardSandbox(access, { ...rawConfig, pds: {} }, sandbox),
    /owned sandbox/,
  );
  const preRegistry = ["pds1", "pds2"].map((id) => ({
    id,
    did: `did:web:${id}.entryway.test`,
    url: `https://${id}.entryway.test`,
  }));
  assert.throws(
    () => outwardSandbox(access, { ...rawConfig, pds: preRegistry }, sandbox),
    /did not match/,
  );
});

test("outwardSandbox rejects hosts with the wrong id or service DID", () => {
  for (const pds of [
    hosts.map((host, i) => (i ? { ...host, id: "pds3" } : host)),
    hosts.map((host, i) => (i ? { ...host, did: hosts[0].did } : host)),
    hosts.slice(0, 1),
  ])
    assert.throws(
      () => outwardSandbox(access, { ...config, pds }, sandbox),
      /did not match|owned sandbox/,
    );
});

test("managedSourceForDid refuses unexpected, noncanonical or ambiguous PDS authority", () => {
  const { managed } = outwardSandbox(access, config, sandbox);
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
