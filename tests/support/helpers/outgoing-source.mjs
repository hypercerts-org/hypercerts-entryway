import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readRepoStar, readSpaceMetaStar } from "@atproto/space";
import { SpaceRef } from "@atproto/syntax";
import { chromium } from "playwright";
import {
  openAccountSection,
  openAccountView,
} from "../../browser/support/account-navigation.mjs";
import {
  call,
  errorName,
  json,
  pixel,
  snapshotPublicRepo,
} from "./incoming-journey.mjs";

export function responseBody(response) {
  assert.equal(response.status, 200);
  return json(response);
}

export function login(origin, did, password) {
  return call(origin, "com.atproto.server.createSession", {
    body: { identifier: did, password },
  });
}

export function post(text) {
  return {
    $type: "app.bsky.feed.post",
    text,
    createdAt: new Date().toISOString(),
  };
}

export function write(origin, did, token, rkey, value) {
  return call(origin, "com.atproto.repo.putRecord", {
    token,
    body: { repo: did, collection: value.$type, rkey, record: value },
  });
}

export function recordReceipt(did, rkey, value, response) {
  const { uri, cid } = responseBody(response);
  assert.equal(uri, `at://${did}/${value.$type}/${rkey}`);
  assert.ok(typeof cid === "string" && cid.length > 0);
  return { uri, cid, value };
}

export async function repoStatus(origin, did) {
  const response = await call(origin, "com.atproto.sync.getRepoStatus", {
    params: { did },
  });
  if (response.status !== 200) {
    if (response.status === 400 && errorName(response) === "RepoNotFound")
      return "not-found";
    return `http-${response.status}`;
  }
  const report = json(response);
  assert.equal(report.did, did);
  if (report.active === true) return "active";
  if (report.active === false && report.status === "deactivated")
    return "deactivated";
  return "not-active";
}

export async function signupOutwardSource(issuer, sourcePassword) {
  const { createAccount } = await import("./browser-oauth.mjs");
  // Keep browser calls out of Playwright report steps; errors may contain a
  // rendered mailbox/OTP or credentials. Use the configured sandbox CA.
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    // Fail fast: without a default, a missing control waits for the whole
    // 900-second journey and spends the one-shot sandbox.
    page.setDefaultTimeout(30_000);
    const identity = await createAccount(page, "outward-source");
    // The console opens on Home; the password link lives in the Account view.
    await openAccountView(page, "Account");
    await openAccountSection(page, "Account password");
    await page.getByRole("link", { name: "Set account password" }).click();
    const form = page.locator('form[action="/account/password-set"]');
    await form.getByLabel("New account password").evaluate((input, value) => {
      input.value = value;
    }, sourcePassword);
    const [submitted] = await Promise.all([
      page.waitForResponse(
        (candidate) =>
          candidate.url() === new URL("/account/password-set", issuer).href &&
          candidate.request().method() === "POST",
      ),
      form.getByRole("button").click(),
    ]);
    assert.equal(submitted.status(), 200);
    await page
      .getByRole("heading", { name: "Account password updated" })
      .waitFor();
    return identity;
  } finally {
    await browser.close();
  }
}

export async function seedOutwardSource({
  source,
  did,
  sourcePassword,
  sourceEmail,
}) {
  const sourceSession = responseBody(await login(source, did, sourcePassword));
  assert.ok(
    sourceSession.did === did &&
      sourceSession.email === sourceEmail &&
      sourceSession.active === true,
  );
  assert.ok(sourceSession.accessJwt && sourceSession.refreshJwt);
  assert.equal(await repoStatus(source, did), "active");
  const token = sourceSession.accessJwt;
  const { blob } = responseBody(
    await call(source, "com.atproto.repo.uploadBlob", {
      token,
      bytes: pixel,
      type: "image/png",
    }),
  );
  assert.ok(blob.mimeType === "image/png" && blob.size === pixel.length);
  assert.ok(typeof blob.ref.$link === "string" && blob.ref.$link.length > 0);
  const profile = {
    $type: "app.bsky.actor.profile",
    displayName: "Outward migration",
    avatar: blob,
  };
  const second = post("Independent seed record");
  const records = [];
  for (const [rkey, value] of [
    ["self", profile],
    ["3mznesxxhic2e", second],
  ])
    records.push(
      recordReceipt(
        did,
        rkey,
        value,
        await write(source, did, token, rkey, value),
      ),
    );
  const inventory = {
    records,
    blobs: [{ cid: blob.ref.$link, bytes: pixel }],
  };
  assert.deepEqual(await snapshotPublicRepo(source, did), inventory);
  return { sourceSession, inventory };
}

const byStr = (a, b) => Number(a > b) - Number(a < b);
const STAR_MIME = "application/vnd.dasl.star";
const SP = "com.atproto.space.";

// Distinct valid 1x1 PNG buffers never referenced by the main repository.
export const authoritySpacePixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
export const memberSpacePixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
export const externalSpacePixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==",
  "base64",
);

async function xrpcOk(origin, method, opts) {
  const res = await call(origin, method, opts);
  assert.equal(res.status, 200, `${method} HTTP ${res.status}`);
  return res;
}

export async function createIndependentPeer(origin, prefix = "peer") {
  const described = json(
    await xrpcOk(origin, "com.atproto.server.describeServer"),
  );
  const domain = described.availableUserDomains?.[0] ?? ".pds3.test";
  const tag = `${prefix}${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const body = {
    email: `${tag}@example.test`,
    handle: `${tag}${domain}`,
    password: `Peer-${randomUUID()}!`,
  };
  const created = json(
    await xrpcOk(origin, "com.atproto.server.createAccount", { body }),
  );
  return {
    origin,
    did: created.did,
    handle: created.handle,
    accessJwt: created.accessJwt,
  };
}

export async function writeSpaceBlobRecord({
  origin,
  did,
  token,
  space,
  bytes,
  text,
}) {
  const { blob } = json(
    await xrpcOk(origin, "com.atproto.repo.uploadBlob", {
      token,
      bytes,
      type: "image/png",
    }),
  );
  const body = {
    space,
    repo: did,
    collection: "org.hypercerts.space.note",
    validate: false,
    record: { $type: "org.hypercerts.space.note", text, blob },
  };
  const { uri, cid } = json(
    await xrpcOk(origin, `${SP}createRecord`, { token, body }),
  );
  return { uri, cid, blobCid: blob.ref.$link, bytes };
}

async function createMemberSpace(origin, token, memberDid) {
  const { space } = json(
    await xrpcOk(origin, `${SP}createSpace`, {
      token,
      body: {
        spaceType: "org.hypercerts.space.transfer",
        policy: { $type: "com.atproto.memberspace.policy" },
      },
    }),
  );
  await xrpcOk(origin, "com.atproto.memberspace.putMembers", {
    token,
    body: { space, members: [{ did: memberDid, read: true, write: true }] },
  });
  return space;
}

export async function seedOutwardSpaces({
  source,
  did,
  sourceToken,
  peerOrigin,
  peerDid,
  peerToken,
  label = "outward",
}) {
  const authoritySpace = await createMemberSpace(source, sourceToken, peerDid);
  const authorityRecord = await writeSpaceBlobRecord({
    origin: source,
    did,
    token: sourceToken,
    space: authoritySpace,
    bytes: authoritySpacePixel,
    text: `Authority space record (${label})`,
  });
  const memberSpace = await createMemberSpace(peerOrigin, peerToken, did);
  const memberRecord = await writeSpaceBlobRecord({
    origin: source,
    did,
    token: sourceToken,
    space: memberSpace,
    bytes: memberSpacePixel,
    text: `Member space record (${label})`,
  });
  return { authoritySpace, memberSpace, authorityRecord, memberRecord };
}

async function drainSpaceRepoStar(bytes, space) {
  const verified = await readRepoStar([new Uint8Array(bytes)]);
  const records = [];
  try {
    for await (const r of verified.records)
      records.push({
        space,
        collection: r.collection,
        rkey: r.rkey,
        cid: String(r.cid),
      });
    return records.sort((a, b) =>
      byStr(`${a.collection}/${a.rkey}`, `${b.collection}/${b.rkey}`),
    );
  } finally {
    await verified[Symbol.asyncDispose]?.();
  }
}

async function exportSpaceAuthorityMeta({ origin, token, space }) {
  const metaBytes = (
    await xrpcOk(origin, `${SP}exportSpaceMeta`, { token, params: { space } })
  ).content;
  const parsed = await readSpaceMetaStar([new Uint8Array(metaBytes)]);
  const listed = json(
    await xrpcOk(origin, "com.atproto.memberspace.listMembers", {
      token,
      params: { space },
    }),
  );
  const members = (listed.members ?? [])
    .map((m) => ({
      did: m.did,
      read: Boolean(m.read),
      write: Boolean(m.write),
    }))
    .sort((a, b) => byStr(a.did, b.did));
  return {
    metaBytes,
    meta: { space: parsed.space, policyType: parsed.policy?.$type ?? null },
    members,
  };
}

async function exportOneSpace({ origin, did, token, space }) {
  const isAuthority = SpaceRef.parse(space).spaceDid === did;
  const authMeta = isAuthority
    ? await exportSpaceAuthorityMeta({ origin, token, space })
    : { metaBytes: null, meta: null, members: [] };
  const repoBytes = (
    await xrpcOk(origin, `${SP}getRepo`, {
      token,
      params: { space, repo: did },
    })
  ).content;
  const records = await drainSpaceRepoStar(repoBytes, space);
  const { cids } = json(
    await xrpcOk(origin, `${SP}listBlobs`, {
      token,
      params: { space, repo: did },
    }),
  );
  const blobs = [];
  for (const cid of [...(cids ?? [])].sort(byStr)) {
    const res = await xrpcOk(origin, `${SP}getBlob`, {
      token,
      params: { space, repo: did, cid },
    });
    blobs.push({
      cid,
      bytes: res.content,
      mimeType: res.headers.get("content-type") ?? "image/png",
    });
  }
  return { space, isAuthority, ...authMeta, repoBytes, records, blobs };
}

export async function exportOutwardSpaces({ origin, did, token }) {
  const listed = json(
    await xrpcOk(origin, `${SP}listSpaces`, { token, params: { limit: 100 } }),
  );
  const spaces = [];
  for (const item of [...(listed.spaces ?? [])].sort((a, b) =>
    byStr(a.space, b.space),
  ))
    spaces.push(
      await exportOneSpace({ origin, did, token, space: item.space }),
    );
  const pubRes = await call(origin, "com.atproto.sync.listBlobs", {
    params: { did },
  });
  const publicBlobCids =
    pubRes.status === 200 ? [...(json(pubRes).cids ?? [])].sort(byStr) : [];
  return {
    authoritySpaces: spaces.filter((s) => s.isAuthority),
    memberSpaces: spaces.filter((s) => !s.isAuthority),
    spaces,
    publicBlobCids,
  };
}

export async function importOutwardSpaces({
  targetOrigin,
  targetToken,
  exported,
}) {
  for (const entry of exported.authoritySpaces)
    await xrpcOk(targetOrigin, `${SP}importSpaceMeta`, {
      token: targetToken,
      bytes: entry.metaBytes,
      type: STAR_MIME,
    });
  for (const entry of exported.spaces) {
    if (!entry.repoBytes?.length) continue;
    await xrpcOk(targetOrigin, `${SP}importRepo`, {
      token: targetToken,
      bytes: entry.repoBytes,
      type: STAR_MIME,
    });
  }
  for (const entry of exported.spaces) {
    for (const blob of entry.blobs) {
      const uploaded = json(
        await xrpcOk(targetOrigin, "com.atproto.repo.uploadBlob", {
          token: targetToken,
          bytes: blob.bytes,
          type: blob.mimeType ?? "image/png",
        }),
      );
      assert.equal(uploaded.blob.ref.$link, blob.cid);
    }
  }
}
