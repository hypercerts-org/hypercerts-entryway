import { randomInt, createHmac, timingSafeEqual } from "node:crypto";

import { fail } from "./input.mjs";
import { createRateLimit, retryAfterSecondsFromUntil } from "./rate-limit.js";
import { HttpError } from "../http/http-error.mjs";

const CHALLENGE_HOURLY_FAILURE_LIMIT = 15;
const CHALLENGE_HOURLY_WINDOW_MS = 3_600_000;

export async function createProtocolChallenges({
  db,
  config,
  accounts,
  plcMail,
}) {
  const challengeDigest = (purpose, subject, value) =>
    createHmac("sha256", config.betterAuthSecret)
      .update(
        JSON.stringify([
          "entryway-extra-code/v1",
          purpose,
          subject,
          String(value),
        ]),
      )
      .digest("hex");
  const rateLimit = createRateLimit(db);
  const sendCode = async (purpose, subject, destination, channel, did) => {
    let dispatch;
    await db.transact(async () => {
      if (did && (await accounts.get(did))?.status === "departed")
        fail("InvalidToken", "Account authority changed; request a new code");
      const deliveryChannel = channel === undefined ? "email" : channel;
      await rateLimit(`${purpose}:${subject}`);
      const otp = String(randomInt(10_000_000, 100_000_000));
      await db.set("entryway:challenges", `${purpose}:${subject}`, {
        hash: challengeDigest(purpose, subject, otp),
        attempts: 0,
        expiresAt: Date.now() + 600_000,
        ...(did
          ? { did, version: (await db.get("security:versions", did)) ?? 0 }
          : {}),
      });
      if (deliveryChannel === "email") {
        if (!plcMail) throw new Error("MailDeliveryUnavailable");
        dispatch = await plcMail.queueOtp({
          email: destination,
          otp,
          type: purpose,
        });
        return;
      }
      await db.set("sms-outbox", destination, {
        phoneNumber: destination,
        otp,
        type: purpose,
        createdAt: new Date(),
      });
      return {};
    });
    await dispatch?.deliver();
    return {};
  };
  const consumeCodeResult = async (purpose, subject, code) => {
    const result = await db.transact(async () => {
      const now = Date.now();
      const key = `${purpose}:${subject}`;
      const row = await db.get("entryway:challenges", key);
      if (!row) return { ok: false, reason: "invalid" };
      if (row.expiresAt <= now) return { ok: false, reason: "expired" };
      if (row.attempts >= 5) return { ok: false, reason: "exhausted" };
      // Challenges written before version binding was introduced must not survive
      // a security upgrade and become reusable after an account reset.
      if (
        purpose === "plc-operation" &&
        (!row.did || !Number.isInteger(row.version))
      )
        return { ok: false, reason: "invalid" };
      if (row.did) {
        const current = await accounts.get(row.did);
        if (
          !current ||
          current.did !== row.did ||
          ["deleted", "provisioning", "departed"].includes(current.status) ||
          row.version !== ((await db.get("security:versions", row.did)) ?? 0)
        )
          return { ok: false, reason: "invalid" };
      }
      const hourBucket = Math.floor(now / CHALLENGE_HOURLY_WINDOW_MS);
      const failureKey = `challenge-failed:${purpose}:${subject}:${hourBucket}`;
      const failureRow = await db.get("entryway:limits", failureKey);
      const failureCount = Number(failureRow?.count ?? 0);
      if (failureCount >= CHALLENGE_HOURLY_FAILURE_LIMIT) {
        const until = (hourBucket + 1) * CHALLENGE_HOURLY_WINDOW_MS;
        return {
          ok: false,
          reason: "rate-limited",
          retryAfterSeconds: retryAfterSecondsFromUntil(until, now),
        };
      }
      const storedHash = Buffer.from(String(row.hash ?? ""), "hex");
      const candidateHash =
        typeof code === "string"
          ? Buffer.from(challengeDigest(purpose, subject, code), "hex")
          : undefined;
      const valid =
        candidateHash !== undefined &&
        storedHash.length > 0 &&
        storedHash.length === candidateHash.length &&
        timingSafeEqual(storedHash, candidateHash);
      if (valid) {
        await db.delete("entryway:challenges", key);
        return { ok: true };
      }
      await db.set("entryway:challenges", key, {
        ...row,
        attempts: row.attempts + 1,
      });
      await db.set("entryway:limits", failureKey, {
        count: failureCount + 1,
        until: (hourBucket + 1) * CHALLENGE_HOURLY_WINDOW_MS,
      });
      return { ok: false, reason: "invalid" };
    });
    return result;
  };
  const consumeCode = async (purpose, subject, code) =>
    (await consumeCodeResult(purpose, subject, code)).ok;
  const throwCodeFailure = (outcome) => {
    if (outcome.reason === "rate-limited")
      throw new HttpError(
        429,
        "RateLimitExceeded",
        "Too many failed verification attempts; try again later",
        { retryAfterSeconds: outcome.retryAfterSeconds },
      );
    if (outcome.reason === "expired")
      fail("ExpiredToken", "This confirmation code has expired");
    fail("InvalidToken", "Code is invalid or already used");
  };
  const requireCode = async (purpose, subject, code) => {
    const outcome = await consumeCodeResult(purpose, subject, code);
    if (!outcome.ok) throwCodeFailure(outcome);
  };
  // Callers composing an authority transaction must throw only after commit,
  // otherwise an ordinary wrong guess would roll back its attempt increment.
  return {
    rateLimit,
    sendCode,
    consumeCode,
    consumeCodeResult,
    throwCodeFailure,
    requireCode,
  };
}
