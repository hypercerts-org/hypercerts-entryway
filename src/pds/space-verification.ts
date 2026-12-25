import { createHash } from "node:crypto";
import { readRepoStar, readSpaceMetaStar } from "@atproto/space";
import { DomainError } from "../accounts/errors.js";

export interface VerifiedSpaceMetaSnapshot {
  space: string;
  policyDigest: string;
  policyStateCount: number;
  writerCount: number;
}

export interface VerifiedSpaceRepoSnapshot {
  space: string;
  repo: string;
  rev: string;
  dataHex: string;
  recordCount: number;
  inventoryDigest: string;
}

const byStr = (a: string, b: string): number => Number(a > b) - Number(a < b);
const fail = (msg: string): DomainError =>
  new DomainError("OperationRecoveryRequired", 409, msg);
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function matchesBase64Digest(actual: Buffer, expected: string): boolean {
  if (!BASE64_RE.test(expected)) return false;
  if (expected.includes("=") && expected.length % 4 !== 0) return false;
  return (
    actual.toString("base64").replace(/=+$/, "") === expected.replace(/=+$/, "")
  );
}

function canonical(v: unknown): unknown {
  if (v instanceof Uint8Array)
    return { $bytes: Buffer.from(v).toString("base64") };
  if (Array.isArray(v)) return v.map(canonical);
  if (!v || typeof v !== "object") return v;
  const src = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(src).sort(byStr)) out[k] = canonical(src[k]);
  return out;
}

/** Verify a Space metadata STAR archive and compute its canonical digest. */
export async function verifySpaceMetaSnapshot(
  starBytes: Uint8Array,
  expectedSpace: string,
): Promise<VerifiedSpaceMetaSnapshot> {
  try {
    const archive = await readSpaceMetaStar([starBytes]);
    if (archive.space !== expectedSpace) throw new Error("SpaceMismatch");
    const policyState = [...archive.policyState].sort((a, b) =>
      byStr(a.key, b.key),
    );
    const writers = [...archive.writers]
      .sort((a, b) => byStr(a.did, b.did))
      .map((w) => ({
        did: w.did,
        repoRev: w.repoRev,
        spaceRev: w.spaceRev,
        data: Buffer.from(w.data).toString("hex"),
      }));
    const policyDigest = createHash("sha256")
      .update(
        JSON.stringify(
          canonical({
            space: archive.space,
            policy: archive.policy,
            policyState,
            writers,
          }),
        ),
      )
      .digest("hex");
    return {
      space: archive.space,
      policyDigest,
      policyStateCount: policyState.length,
      writerCount: writers.length,
    };
  } catch {
    throw fail("Space metadata archive failed verification");
  }
}

/** Verify that target Space metadata matches the saved source Space metadata. */
export async function verifySpaceMetaMatches(input: {
  sourceStar: Uint8Array;
  targetStar: Uint8Array;
  expectedSpace: string;
}): Promise<void> {
  const src = await verifySpaceMetaSnapshot(
    input.sourceStar,
    input.expectedSpace,
  );
  const dst = await verifySpaceMetaSnapshot(
    input.targetStar,
    input.expectedSpace,
  );
  if (src.policyDigest !== dst.policyDigest)
    throw fail("Target Space metadata differs from saved snapshot");
}

/** Verify a Space repository STAR archive, draining all records to validate its LtHash. */
export async function verifySpaceRepoSnapshot(
  starBytes: Uint8Array,
  expectedSpace: string,
  expectedRepo: string,
  expectedDataBase64?: string,
): Promise<VerifiedSpaceRepoSnapshot> {
  try {
    const verified = await readRepoStar([starBytes]);
    const entries: string[] = [];
    try {
      const { commit } = verified;
      if (commit.space !== expectedSpace || commit.repo !== expectedRepo)
        throw new Error("SpaceRepoMismatch");
      for await (const r of verified.records)
        entries.push(`${r.collection}/${r.rkey}/${r.cid.toString()}`);
      const buf = Buffer.from(commit.data);
      if (
        expectedDataBase64 !== undefined &&
        !matchesBase64Digest(buf, expectedDataBase64)
      )
        throw new Error("SpaceRepoDataMismatch");
      entries.sort(byStr);
      return {
        space: commit.space,
        repo: commit.repo,
        rev: commit.rev,
        dataHex: buf.toString("hex"),
        recordCount: entries.length,
        inventoryDigest: createHash("sha256")
          .update(JSON.stringify(entries))
          .digest("hex"),
      };
    } finally {
      await verified[Symbol.asyncDispose]();
    }
  } catch {
    throw fail("Space repository archive failed verification");
  }
}

/** Verify that target Space repo records and LtHash match the saved source snapshot. */
export async function verifySpaceRepoMatches(input: {
  sourceStar: Uint8Array;
  targetStar: Uint8Array;
  expectedSpace: string;
  expectedRepo: string;
}): Promise<void> {
  const src = await verifySpaceRepoSnapshot(
    input.sourceStar,
    input.expectedSpace,
    input.expectedRepo,
  );
  const dst = await verifySpaceRepoSnapshot(
    input.targetStar,
    input.expectedSpace,
    input.expectedRepo,
  );
  if (
    src.dataHex !== dst.dataHex ||
    src.inventoryDigest !== dst.inventoryDigest
  )
    throw fail("Target Space repository differs from saved snapshot");
}
