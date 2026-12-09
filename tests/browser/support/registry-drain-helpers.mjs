import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { call, json } from "../../support/helpers/incoming-journey.mjs";
import {
  accountLabel,
  expectNoRepositoryForHandle,
  expectPlcHost,
  xrpcSignup,
} from "../../support/helpers/registry-gates.mjs";
import { readSandboxConfig } from "../../support/sandbox-hosts.mjs";

export const drainCollection = "org.hypercerts.spike.note";

/** Load sandbox access/config for phased two-host drain specs (`pds1`, `pds2`). */
export async function loadDrainSandbox(statePath, label) {
  assert.ok(statePath?.startsWith("/run/"), label);
  const access = JSON.parse(
    readFileSync(process.env.INCOMING_ACCESS_PATH, "utf8"),
  );
  assert.equal(access.project, process.env.INCOMING_PROJECT);
  const config = await readSandboxConfig();
  assert.deepEqual(
    config.pds.map((host) => host.id),
    ["pds1", "pds2"],
  );
  return { access, config };
}

export const hostUrl = (config, id) =>
  config.pds.find((host) => host.id === id).url;

/** A host's repository status for the DID; a retained source copy is deactivated. */
export async function repoStatus(config, did, hostId) {
  const method = "com.atproto.sync.getRepoStatus";
  const response = await call(hostUrl(config, hostId), method, {
    params: { did },
  });
  return { status: response.status, ...json(response) };
}

export async function activeHosts(config, did) {
  const holding = [];
  for (const { id } of config.pds)
    if ((await repoStatus(config, did, id)).active === true) holding.push(id);
  return holding;
}

/** Upload one text blob and create one record pointing at it on `origin`. */
export async function uploadTextRecord({
  origin,
  did,
  token,
  text,
  collection = drainCollection,
}) {
  const uploaded = await call(origin, "com.atproto.repo.uploadBlob", {
    token,
    bytes: Buffer.from(text),
    type: "text/plain",
  });
  expect(uploaded.status).toBe(200);
  const { blob } = json(uploaded);
  const record = await call(origin, "com.atproto.repo.createRecord", {
    token,
    body: {
      repo: did,
      collection,
      validate: false,
      record: { $type: collection, text, attachment: blob },
    },
  });
  expect(record.status).toBe(200);
  return { rkey: json(record).uri.split("/").at(-1), blob: blob.ref.$link };
}

/** Only `hostId` holds the account, serves its record and blob, and the PLC document names it. */
export async function expectServedBy({
  config,
  access,
  account,
  hostId,
  collection = drainCollection,
}) {
  expect(await activeHosts(config, account.did)).toEqual([hostId]);
  const origin = hostUrl(config, hostId);
  const record = await call(origin, "com.atproto.repo.getRecord", {
    params: { repo: account.did, collection, rkey: account.rkey },
  });
  expect({ status: record.status, text: json(record).value?.text }).toEqual({
    status: 200,
    text: account.text,
  });
  const blob = await call(origin, "com.atproto.sync.getBlob", {
    params: { did: account.did, cid: account.blob },
  });
  expect({ status: blob.status, bytes: blob.content.toString() }).toEqual({
    status: 200,
    bytes: account.text,
  });
  await expectPlcHost(config, access, account.did, hostId);
}

/** A signup that must succeed; without `pdsId` the service chooses the host. */
export async function expectSignupOk(config, access, prefix, pdsId) {
  const created = await xrpcSignup(config, access, {
    label: accountLabel(prefix),
    pdsId,
  });
  expect({ status: created.status, error: created.error }).toEqual({
    status: 200,
    error: null,
  });
  return created;
}

/** An explicit signup targeting a draining host is refused and leaves no repo. */
export async function expectExplicitSignupRefused(
  config,
  access,
  prefix,
  pdsId,
) {
  const refused = await xrpcSignup(config, access, {
    label: accountLabel(prefix),
    pdsId,
  });
  expect({ status: refused.status, error: refused.error }).toEqual({
    status: 409,
    error: "PdsLifecycleIneligible",
  });
  await expectNoRepositoryForHandle(config, refused.handle, ["pds1", "pds2"]);
}

/** An implicit signup lands on exactly `hostId`. */
export async function expectImplicitSignup(config, access, prefix, hostId) {
  const { did } = (await expectSignupOk(config, access, prefix)).body;
  expect(await activeHosts(config, did)).toEqual([hostId]);
  await expectPlcHost(config, access, did, hostId);
  return { did };
}
