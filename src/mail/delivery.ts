import { randomUUID } from "node:crypto";
import {
  createOtpMessage,
  proofCode,
  validateMailAddress,
} from "./templates.js";
import type {
  MailAttemptClaim,
  MailOutboxEntry,
  MailOutboxTransactor,
} from "../database/mail-outbox.port.js";
import { MailTransportError, type MailTransport } from "./port.js";
import type { OtpMailRequest, ProofMailRequest } from "./types.js";

const MAX_ATTEMPTS = 3;
const MAX_BATCH = 50;
const CODE_LIFETIME_MS = 10 * 60_000;
const RETRY_DELAYS_MS = [0, 250, 750] as const;

export class MailDeliveryError extends Error {
  readonly code = "MailDeliveryFailed";
  readonly status = 503;

  constructor() {
    super("Email delivery is temporarily unavailable. Try again shortly.");
    this.name = "MailDeliveryError";
  }
}

function isHealthNotice(entry: MailOutboxEntry): boolean {
  return entry.purpose === "pds-health" && entry.payload.kind === "admin";
}

/**
 * A fresh reference per delivery, so a mail provider threads a resent code as
 * its own conversation. It holds nothing about the recipient or the code.
 */
export function entityRefHeader(): Record<string, string> {
  return { "X-Entity-Ref-ID": `<${randomUUID()}>` };
}

function messageFor(
  entry: MailOutboxEntry,
): Parameters<MailTransport["deliver"]>[0] {
  const { payload } = entry;
  if (payload.kind === "admin")
    return {
      recipient: entry.recipient,
      purpose: entry.purpose,
      subject: payload.subject,
      text: payload.text,
      html: payload.html ?? "",
    };
  // Mail queued by an earlier release is delivered as it was written.
  const headers = entityRefHeader();
  if (payload.kind === "proof")
    return {
      ...createOtpMessage(
        entry.recipient,
        proofCode(payload.token),
        entry.purpose,
        payload.token,
      ),
      headers,
    };
  return {
    ...createOtpMessage(
      entry.recipient,
      payload.code,
      entry.purpose,
      undefined,
      {
        ...(payload.subject ? { subject: payload.subject } : {}),
        ...(payload.text ? { text: payload.text } : {}),
        ...(payload.html ? { html: payload.html } : {}),
        ...(payload.fromName ? { fromName: payload.fromName } : {}),
      },
    ),
    headers,
  };
}

function retryDelayFor(entry: MailOutboxEntry): number | undefined {
  if (!isHealthNotice(entry)) return RETRY_DELAYS_MS[entry.attemptCount];
  return Math.min(300_000, 1_000 * 2 ** Math.min(entry.attemptCount - 1, 9));
}

function createEntry(
  recipientValue: string,
  code: string,
  purpose: string,
  proofKind: "otp" | "token",
  proofToken: string | undefined,
  now: number,
  branding?: OtpMailRequest["branding"],
): MailOutboxEntry {
  const message = createOtpMessage(
    recipientValue,
    code,
    purpose,
    undefined,
    branding,
  );
  const otpPayload =
    branding &&
    (branding.subject ||
      branding.html ||
      branding.text ||
      branding.fromName ||
      branding.appName ||
      branding.isNewUser)
      ? {
          kind: "otp" as const,
          code,
          subject: message.subject,
          text: message.text,
          html: message.html,
          ...(message.fromName ? { fromName: message.fromName } : {}),
        }
      : { kind: "otp" as const, code };
  return {
    id: randomUUID(),
    recipient: message.recipient,
    purpose,
    payload:
      proofKind === "token" && proofToken
        ? { kind: "proof", token: proofToken }
        : otpPayload,
    createdAt: now,
    expiresAt: now + CODE_LIFETIME_MS,
    attemptCount: 0,
    nextAttemptAt: now,
    state: "queued",
  };
}

export function createMailFeature({
  outbox,
  transport,
  workerId = randomUUID(),
  leaseMs = 30_000,
  currentTime = () => Date.now(),
  wait = (milliseconds: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
}: {
  outbox: MailOutboxTransactor;
  transport: MailTransport;
  workerId?: string;
  leaseMs?: number;
  currentTime?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
}) {
  if (!workerId || !Number.isSafeInteger(leaseMs) || leaseMs < 1)
    throw new Error("InvalidMailClaim");
  async function sendClaim(
    claim: MailAttemptClaim,
    expiresAt: number,
  ): Promise<"delivered" | "retry" | "failed"> {
    // Only the claimed row supplies transport data. No SQL transaction spans
    // SMTP, and the claim's version protects completion after supersession.
    try {
      await transport.deliver(messageFor(claim.entry));
    } catch (error) {
      const failedAt = isHealthNotice(claim.entry)
        ? await outbox.databaseTime()
        : currentTime();
      const retryDelay = retryDelayFor(claim.entry);
      const outcome =
        error instanceof MailTransportError ? error.outcome : "unknown";
      const retryAt =
        outcome === "permanent" || retryDelay === undefined
          ? null
          : failedAt + retryDelay;
      const changed = await outbox.markFailure(
        claim,
        failedAt,
        retryAt,
        outcome,
      );
      if (!changed || retryAt === null || retryAt >= expiresAt) return "failed";
      return "retry";
    }
    const deliveredAt = isHealthNotice(claim.entry)
      ? await outbox.databaseTime()
      : currentTime();
    if (!(await outbox.markDelivered(claim, deliveredAt))) {
      await outbox.expire(deliveredAt);
      return "failed";
    }
    return "delivered";
  }
  async function expireIfDue(
    entry: MailOutboxEntry,
    now: number,
  ): Promise<boolean> {
    if (now >= entry.expiresAt) {
      await outbox.expire(now);
      return true;
    }
    return false;
  }
  async function deliverHealthNotice(
    entry: MailOutboxEntry,
  ): Promise<boolean | null> {
    const now = await outbox.databaseTime();
    const claim = await outbox.claimAttempt(entry.id, workerId, leaseMs, now);
    if (!claim) return null;
    return (await sendClaim(claim, entry.expiresAt)) === "delivered";
  }
  async function deliverEntry(entry: MailOutboxEntry): Promise<boolean | null> {
    if (isHealthNotice(entry)) return deliverHealthNotice(entry);
    for (let attempt = entry.attemptCount; attempt < MAX_ATTEMPTS; attempt++) {
      if (await expireIfDue(entry, currentTime())) return false;
      const delay =
        attempt === entry.attemptCount ? 0 : (RETRY_DELAYS_MS[attempt] ?? 0);
      if (delay) await wait(delay);
      const attemptedAt = currentTime();
      if (await expireIfDue(entry, attemptedAt)) return false;
      const claim = await outbox.claimAttempt(
        entry.id,
        workerId,
        leaseMs,
        attemptedAt,
      );
      if (!claim) return null;
      const result = await sendClaim(claim, entry.expiresAt);
      if (result !== "retry") return result === "delivered";
    }
    return false;
  }

  async function queue(
    recipientValue: string,
    code: string,
    purpose: string,
    proofKind: "otp" | "token",
    proofToken?: string,
    branding?: OtpMailRequest["branding"],
  ): Promise<{ deliver(): Promise<void> }> {
    const recipient = validateMailAddress(recipientValue);
    const now = currentTime();
    const entry = createEntry(
      recipient,
      code,
      purpose,
      proofKind,
      proofToken,
      now,
      branding,
    );
    await outbox.enqueue(entry);
    return {
      async deliver() {
        if ((await deliverEntry(entry)) === true) return;
        const status = await outbox.status(entry.id);
        if (status?.state === "delivered") return;
        if (
          status &&
          ["queued", "sending"].includes(status.state) &&
          currentTime() < status.expiresAt
        )
          return;
        throw new MailDeliveryError();
      },
    };
  }

  async function prune(now: number): Promise<number> {
    return (await outbox.expire(now)) + (await outbox.pruneTerminal(now));
  }

  return {
    async sendAdmin({
      email,
      subject,
      text,
      html,
    }: {
      email: string;
      subject: string;
      text: string;
      html?: string;
    }) {
      const now = currentTime();
      const entry: MailOutboxEntry = {
        id: randomUUID(),
        recipient: validateMailAddress(email),
        purpose: "admin",
        payload: { kind: "admin", subject, text, ...(html ? { html } : {}) },
        createdAt: now,
        expiresAt: now + CODE_LIFETIME_MS,
        attemptCount: 0,
        nextAttemptAt: now,
        state: "queued",
      };
      try {
        await outbox.enqueue(entry);
        if ((await deliverEntry(entry)) === true) return true;
        return (await outbox.status(entry.id))?.state === "delivered";
      } catch {
        throw new MailDeliveryError();
      }
    },
    async sendOtp({ email, otp, type, branding }: OtpMailRequest) {
      await (
        await queue(email, otp, type, "otp", undefined, branding)
      ).deliver();
    },
    async sendProof({ email, token, purpose }: ProofMailRequest) {
      await (
        await queue(email, proofCode(token), purpose, "token", token)
      ).deliver();
    },
    async queueOtp({ email, otp, type, branding }: OtpMailRequest) {
      return queue(email, otp, type, "otp", undefined, branding);
    },
    /** Queue within the challenge transaction; invoke delivery only after commit.
     * The returned dispatcher cannot enqueue again or resurrect a superseded row. */
    async queueProof({ email, token, purpose }: ProofMailRequest) {
      return queue(email, proofCode(token), purpose, "token", token);
    },
    async supersedeOtp({ email, type }: { email: string; type: string }) {
      return await outbox.supersede(
        validateMailAddress(email),
        type,
        currentTime(),
      );
    },
    async retryHealthPending() {
      const entries = await outbox.listHealthRetryable(MAX_BATCH);
      for (const entry of entries) await deliverEntry(entry);
    },
    async retryPending() {
      const now = currentTime();
      const expired = await outbox.expire(now);
      await outbox.pruneTerminal(now);
      const entries = await outbox.listRetryable(now, MAX_BATCH);
      let delivered = 0;
      let failed = 0;
      for (const entry of entries) {
        const result = await deliverEntry(entry);
        if (result === true) delivered++;
        else if (result === false) failed++;
      }
      return { delivered, failed, expired };
    },
    async pruneExpired() {
      return await prune(currentTime());
    },
  };
}

export type MailDelivery = ReturnType<typeof createMailFeature>;
