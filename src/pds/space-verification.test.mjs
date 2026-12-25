import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RepoCommit,
  serializeRecord,
  writeRepoStar,
  writeSpaceMetaStar,
} from "@atproto/space";
import {
  verifySpaceMetaMatches,
  verifySpaceMetaSnapshot,
  verifySpaceRepoMatches,
  verifySpaceRepoSnapshot,
} from "../../dist/src/pds/space-verification.js";

const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const SPACE = `at:space/${DID}/com.atproto.memberspace.space/space-1`;
const OTHER = `at:space/${DID}/com.atproto.memberspace.space/space-2`;
const MEMBER = "com.atproto.memberspace.member/bbbbbbbbbbbbbbbbbbbbbbbb";
const RECOVERY = { error: "OperationRecoveryRequired", status: 409 };

async function collect(iter) {
  const chunks = [];
  for await (const c of iter) chunks.push(c);
  return Buffer.concat(chunks);
}

const makeMeta = (overrides = {}) =>
  collect(
    writeSpaceMetaStar({
      space: SPACE,
      policy: { $type: "com.atproto.memberspace.defs#policy" },
      policyState: [{ key: MEMBER, value: { read: true, write: true } }],
      writers: [
        {
          did: DID,
          repoRev: "3laaaaaaaaaaa",
          spaceRev: "3laaaaaaaaaab",
          data: new Uint8Array(32).fill(7),
        },
      ],
      ...overrides,
    }),
  );

async function makeRepo(text, overrides = {}) {
  const entry = await serializeRecord("app.bsky.feed.post", "r1", {
    $type: "app.bsky.feed.post",
    text,
  });
  const rc = new RepoCommit().add(entry.collection, entry.rkey, entry.cid);
  const commit = {
    ...rc.toCommit({ space: SPACE, repo: DID, rev: "3laaaaaaaaaac" }),
    ...overrides,
  };
  return {
    bytes: await collect(writeRepoStar(commit, [entry])),
    data: commit.data,
  };
}

test("verifySpaceMetaSnapshot and verifySpaceMetaMatches validate STAR meta archives", async () => {
  const star = await makeMeta();
  const res = await verifySpaceMetaSnapshot(star, SPACE);
  assert.equal(res.space, SPACE);
  assert.equal(res.policyStateCount, 1);
  assert.equal(res.writerCount, 1);
  assert.match(res.policyDigest, /^[0-9a-f]{64}$/);
  await assert.rejects(verifySpaceMetaSnapshot(star, OTHER), RECOVERY);
  const bad = Buffer.from(star);
  bad[bad.length - 1] ^= 0xff;
  await assert.rejects(verifySpaceMetaSnapshot(bad, SPACE), RECOVERY);
  await verifySpaceMetaMatches({
    sourceStar: star,
    targetStar: await makeMeta(),
    expectedSpace: SPACE,
  });
  const diff = await makeMeta({
    policyState: [{ key: MEMBER, value: { read: true, write: false } }],
  });
  await assert.rejects(
    verifySpaceMetaMatches({
      sourceStar: star,
      targetStar: diff,
      expectedSpace: SPACE,
    }),
    RECOVERY,
  );
});

test("verifySpaceRepoSnapshot and verifySpaceRepoMatches validate records and LtHash", async () => {
  const { bytes, data } = await makeRepo("hello");
  const res = await verifySpaceRepoSnapshot(
    bytes,
    SPACE,
    DID,
    Buffer.from(data).toString("base64"),
  );
  assert.equal(res.recordCount, 1);
  assert.equal(res.dataHex, Buffer.from(data).toString("hex"));
  const unpadded = Buffer.from(data).toString("base64").replace(/=+$/, "");
  assert.equal(unpadded.endsWith("="), false);
  const unpaddedRes = await verifySpaceRepoSnapshot(
    bytes,
    SPACE,
    DID,
    unpadded,
  );
  assert.equal(unpaddedRes.recordCount, 1);
  assert.equal(unpaddedRes.dataHex, res.dataHex);
  const flipped = Buffer.from(data);
  flipped[0] ^= 0x01;
  await assert.rejects(
    verifySpaceRepoSnapshot(
      bytes,
      SPACE,
      DID,
      flipped.toString("base64").replace(/=+$/, ""),
    ),
    RECOVERY,
  );
  await assert.rejects(
    verifySpaceRepoSnapshot(bytes, SPACE, DID, `${unpadded}===`),
    RECOVERY,
  );
  await assert.rejects(
    verifySpaceRepoSnapshot(
      bytes,
      SPACE,
      DID,
      Buffer.alloc(32).toString("base64"),
    ),
    RECOVERY,
  );
  await assert.rejects(verifySpaceRepoSnapshot(bytes, OTHER, DID), RECOVERY);
  const badHash = await makeRepo("hello", { data: new Uint8Array(32).fill(9) });
  await assert.rejects(
    verifySpaceRepoSnapshot(badHash.bytes, SPACE, DID),
    RECOVERY,
  );
  const same = await makeRepo("hello", { rev: "3laaaaaaaaaad" });
  await verifySpaceRepoMatches({
    sourceStar: bytes,
    targetStar: same.bytes,
    expectedSpace: SPACE,
    expectedRepo: DID,
  });
  const diff = await makeRepo("changed");
  await assert.rejects(
    verifySpaceRepoMatches({
      sourceStar: bytes,
      targetStar: diff.bytes,
      expectedSpace: SPACE,
      expectedRepo: DID,
    }),
    RECOVERY,
  );
});
