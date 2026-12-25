#!/usr/bin/env node
// Approved PLC rotation-key replacement for Entryway-managed accounts (hot PLC
// key or operator offline recovery key). Preserves exact rotation-key priority
// order ([optional user, operator offline, Entryway hot]) and never prints or
// accepts private keys on the command line.
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import * as plc from "@did-plc/lib";
import { cidForCbor } from "@atproto/common";
import {
  CustodyPlcClient,
  readSignedHead,
} from "../dist/src/plc/observations.js";
import { publicRotationKey } from "../dist/src/plc/policy.js";
import { Secp256k1MigrationPlcSigner } from "../dist/src/plc/signing.js";

const VALID_ROLES = new Set(["hot", "offline"]);
const MAX_ROTATION_KEYS = 5;
const MAX_KEY_FILE_BYTES = 128;
const MAX_DIDS_FILE_BYTES = 1_048_576;
const SEND_TIMEOUT_MS = 15_000;
const SAFE_ERROR_CODE = /^[A-Z][A-Za-z0-9]{1,63}$/;

class TimedPlcClient extends CustodyPlcClient {
  async sendOperation(did, operation) {
    const prev =
      typeof operation?.prev === "string" && operation.prev !== ""
        ? operation.prev
        : undefined;
    const response = await fetch(this.postOpUrl(did), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(prev !== undefined ? { "if-match": `"${prev}"` } : {}),
      },
      body: JSON.stringify(operation),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error("PlcSubmissionFailed");
  }
}

function expectedRoleIndex(length, role) {
  if (role === "hot") return length - 1;
  if (role === "offline") return length >= 2 ? length - 2 : -1;
  return -1;
}

/**
 * Plan an in-place replacement of `oldKey` with `newKey` in `head.rotationKeys`
 * while enforcing Entryway's approved slot priority (`[user?, offline, hot]`).
 */
export function planPlcKeyRotation({ head, oldKey, newKey, role }) {
  if (!VALID_ROLES.has(role)) throw new Error("InvalidRotationRole");
  const validatedOld = publicRotationKey(oldKey);
  const validatedNew = publicRotationKey(newKey);
  if (validatedOld === validatedNew) throw new Error("UnchangedRotationKey");
  if (!head || head.type === "plc_tombstone")
    throw new Error("InvalidPlcOperation");
  const normalized = plc.normalizeOp(head);
  const current = [...normalized.rotationKeys];
  if (!current.length || current.length > MAX_ROTATION_KEYS)
    throw new Error("InvalidPlcOperation");

  const expectedIndex = expectedRoleIndex(current.length, role);
  if (expectedIndex < 0) throw new Error("RotationRolePriorityConflict");

  const oldIndex = current.indexOf(validatedOld);
  const newIndex = current.indexOf(validatedNew);

  if (oldIndex === -1 && newIndex !== -1) {
    if (newIndex !== expectedIndex)
      throw new Error("RotationRolePriorityConflict");
    return {
      status: "already-current",
      previousRotationKeys: current,
      nextRotationKeys: current,
    };
  }
  if (oldIndex === -1) throw new Error("RotationKeyNotFound");
  if (newIndex !== -1) throw new Error("DuplicateRotationKey");
  if (oldIndex !== expectedIndex)
    throw new Error("RotationRolePriorityConflict");
  const next = [...current];
  next[oldIndex] = validatedNew;
  return {
    status: "rotate",
    previousRotationKeys: current,
    nextRotationKeys: next,
  };
}

function readKeyHexFromFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let raw;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("InvalidSigningKeyFile");
    if ((stat.mode & 0o077) !== 0)
      throw new Error("InsecureSigningKeyFilePermissions");
    if (stat.size === 0 || stat.size > MAX_KEY_FILE_BYTES)
      throw new Error("InvalidSigningKeyFile");
    raw = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    const hex = raw.toString("utf8").trim();
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("InvalidSigningKeyHex");
    return hex;
  } finally {
    raw.fill(0);
  }
}

export async function loadRotationSigner({ keyFile, keyHex }) {
  if (keyFile && keyHex) throw new Error("AmbiguousSigningKeySource");
  const hex = keyFile ? readKeyHexFromFile(keyFile) : keyHex?.trim();
  if (!hex || !/^[0-9a-f]{64}$/i.test(hex))
    throw new Error("MissingOrInvalidSigningKey");
  return Secp256k1MigrationPlcSigner.fromHex(hex);
}

export async function rotateDidPlcKey({
  plcUrl,
  did,
  signer,
  oldKey,
  newKey,
  role,
  dryRun = false,
  client = new TimedPlcClient(plcUrl),
}) {
  const head = await readSignedHead(client, did);
  const previousCid = String(await cidForCbor(head));
  const plan = planPlcKeyRotation({ head, oldKey, newKey, role });
  if (plan.status === "already-current" || dryRun) {
    return {
      did,
      role,
      status: plan.status === "already-current" ? "already-current" : "dry-run",
      previousCid,
      newCid: plan.status === "already-current" ? previousCid : null,
      rotationKeys: plan.nextRotationKeys,
    };
  }
  if (!plan.previousRotationKeys.includes(signer.publicKey()))
    throw new Error("AuthorityNotDelegated");

  const signed = await signer.signKeyAddition(
    head,
    plan.nextRotationKeys,
    async () => {},
  );
  const submittedCid = String(await cidForCbor(signed));
  let sendError;
  try {
    await client.sendOperation(did, signed);
  } catch (error) {
    sendError = error;
  }
  // Always observe the directory head after submission: a lost response does
  // not mean our operation failed, and a different concurrent head must not
  // be reported as our in-place rotation.
  const observed = await readSignedHead(client, did);
  const observedCid = String(await cidForCbor(observed));
  const afterPlan = planPlcKeyRotation({
    head: observed,
    oldKey,
    newKey,
    role,
  });
  if (observedCid !== submittedCid) {
    if (afterPlan.status === "already-current")
      throw new Error("PlcConcurrentModification");
    throw sendError ?? new Error("PlcRotationNotObserved");
  }
  if (afterPlan.status !== "already-current") {
    throw sendError ?? new Error("PlcRotationNotObserved");
  }
  return {
    did,
    role,
    status: "rotated",
    previousCid,
    newCid: observedCid,
    rotationKeys: afterPlan.nextRotationKeys,
  };
}

function readDidsFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_DIDS_FILE_BYTES)
      throw new Error("InvalidDidsFile");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function appendDidsFromFile(dids, filePath) {
  const content = readDidsFile(filePath);
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith("#")) dids.push(trimmed);
  }
}

function parseCliArgs(argv) {
  const dids = [];
  const flags = { dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      flags.dryRun = true;
      continue;
    }
    if (!arg.startsWith("--")) throw new Error("UnexpectedArgument");
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--"))
      throw new Error("MissingFlagValue");
    if (key === "did") dids.push(next);
    else flags[key] = next;
    i += 1;
  }
  if (flags["dids-file"]) appendDidsFromFile(dids, flags["dids-file"]);
  return { dids: [...new Set(dids)], flags };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { dids, flags } = parseCliArgs(process.argv.slice(2));
    if (
      !flags["plc-url"] ||
      !flags["old-key"] ||
      !flags["new-key"] ||
      !flags.role ||
      dids.length === 0
    )
      throw new Error("InvalidRotationArguments");
    const signer = flags.dryRun
      ? null
      : await loadRotationSigner({
          keyFile: process.env.PLC_SIGNING_KEY_FILE,
          keyHex: process.env.PLC_SIGNING_KEY_HEX,
        });
    const results = [];
    let failed = 0;
    for (const did of dids) {
      try {
        results.push(
          await rotateDidPlcKey({
            plcUrl: flags["plc-url"],
            did,
            signer,
            oldKey: flags["old-key"],
            newKey: flags["new-key"],
            role: flags.role,
            dryRun: flags.dryRun,
          }),
        );
      } catch (error) {
        failed += 1;
        results.push({
          did,
          role: flags.role,
          status: "failed",
          error:
            error instanceof Error && SAFE_ERROR_CODE.test(error.message)
              ? error.message
              : "PlcKeyRotationFailed",
        });
      }
    }
    const historicalVar =
      flags.role === "hot"
        ? "HISTORICAL_PLC_ROTATION_KEY_DIDS"
        : "HISTORICAL_PLC_RECOVERY_KEY_DIDS";
    const report = {
      ok: failed === 0,
      role: flags.role,
      dryRun: flags.dryRun,
      oldKey: publicRotationKey(flags["old-key"]),
      newKey: publicRotationKey(flags["new-key"]),
      historicalKeyReminder: `Add ${publicRotationKey(flags["old-key"])} to ${historicalVar}`,
      results,
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (failed > 0) process.exitCode = 1;
  } catch (error) {
    const code =
      error instanceof Error && SAFE_ERROR_CODE.test(error.message)
        ? error.message
        : "PlcKeyRotationFailed";
    process.stderr.write(`${JSON.stringify({ ok: false, error: code })}\n`);
    process.exitCode = 1;
  }
}
