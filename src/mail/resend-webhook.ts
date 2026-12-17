/**
 * Optional Resend email-event receiver.
 *
 * Operators who send Entryway mail through Resend can have it deliver signed
 * webhooks here. The route verifies the Svix signature over the untouched
 * request body, keeps only events for this instance's sender address and writes
 * one structured log line per event. The line carries the recipient's domain
 * but never the recipient address or the subject, which can hold a sign-in
 * code. Nothing is persisted. Resend may retry an event (same `eventId`) and
 * deliver one message's events out of order, so log readers deduplicate by
 * `eventId` and order by `occurredAt`.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import express from "express";
import type {
  Express,
  NextFunction,
  Request,
  RequestHandler,
  Response,
} from "express";
import { rateLimit } from "express-rate-limit";
import { HttpError } from "../http/http-error.mjs";
import { decodeResendWebhookSecret } from "./resend-webhook-secret.js";

export const RESEND_WEBHOOK_PATH = "/webhooks/resend";

/** Svix rejects signatures whose timestamp is further than this from now. */
const TOLERANCE_SECONDS = 5 * 60;
const MAX_BODY = "64kb";
const REQUESTS_PER_MINUTE = 300;

const NORMALIZED_EVENT_TYPES = {
  "email.sent": "sent",
  "email.delivered": "delivered",
  "email.delivery_delayed": "delayed",
  "email.opened": "opened",
  "email.bounced": "bounced",
  "email.failed": "failed",
  "email.complained": "complained",
  "email.suppressed": "suppressed",
  "email.scheduled": "scheduled",
} as const;
type ResendLoggedType = keyof typeof NORMALIZED_EVENT_TYPES;
export type EmailEventType = (typeof NORMALIZED_EVENT_TYPES)[ResendLoggedType];

const WARNING_EVENT_TYPES: readonly EmailEventType[] = [
  "delayed",
  "complained",
  "suppressed",
];

/** The mailbox of `Name <user@host>` or `user@host`, lower-cased. */
export function mailboxAddress(value: string): string | undefined {
  const trimmed = value.trim();
  const bracketed = /<([^<>\s@,"]+@[^<>\s@,"]+)>$/.exec(trimmed);
  const bare = /^[^<>\s@,"]+@[^<>\s@,"]+$/.exec(trimmed);
  const address = bracketed?.[1] ?? bare?.[0];
  return address?.toLowerCase();
}

/** The lower-cased domain of a recipient, or undefined if it is not one. */
export function recipientDomain(recipient: string): string | undefined {
  const domain = mailboxAddress(recipient)?.split("@")[1];
  return domain && /^[a-z0-9.-]{1,253}$/.test(domain) ? domain : undefined;
}

type Verification = "valid" | "invalid" | "stale";

/**
 * Svix v1: the signature is base64(HMAC-SHA256(key, `${id}.${timestamp}.${body}`))
 * and the header lists `v1,<signature>` entries separated by spaces (several
 * while a secret rotates). Any one matching entry accepts the request.
 */
export function verifySvixSignature(input: {
  key: Buffer;
  id: string;
  timestamp: string;
  signatures: string;
  body: Buffer;
  nowSeconds: number;
}): Verification {
  if (!/^\d{1,12}$/.test(input.timestamp)) return "invalid";
  if (Math.abs(input.nowSeconds - Number(input.timestamp)) > TOLERANCE_SECONDS)
    return "stale";
  const expected = createHmac("sha256", input.key)
    .update(`${input.id}.${input.timestamp}.`)
    .update(input.body)
    .digest();
  let matched = false;
  for (const entry of input.signatures.split(" ")) {
    const [version, encoded] = entry.split(",");
    if (version !== "v1" || !encoded) continue;
    const candidate = Buffer.from(encoded, "base64");
    // Compare every entry so timing does not reveal which one matched.
    if (
      candidate.length === expected.length &&
      timingSafeEqual(candidate, expected)
    )
      matched = true;
  }
  return matched ? "valid" : "invalid";
}

/** A parsed webhook body; every field is checked before it is used. */
interface ParsedEvent {
  type: string;
  created_at?: unknown;
  data?: {
    email_id?: unknown;
    from?: unknown;
    to?: unknown;
  } | null;
}

/** The fields worth logging, or undefined when the payload is not one. */
function loggedFields(event: ParsedEvent):
  | {
      eventType: EmailEventType;
      occurredAt: string;
      messageId: string;
      from: string;
      recipientDomain: string | undefined;
    }
  | undefined {
  const eventType =
    NORMALIZED_EVENT_TYPES[event.type as ResendLoggedType] ?? undefined;
  const data = event.data;
  if (
    !eventType ||
    typeof event.created_at !== "string" ||
    !Number.isFinite(Date.parse(event.created_at)) ||
    typeof data !== "object" ||
    data === null ||
    typeof data.email_id !== "string" ||
    typeof data.from !== "string" ||
    !Array.isArray(data.to) ||
    typeof data.to[0] !== "string"
  )
    return undefined;
  return {
    eventType,
    occurredAt: event.created_at,
    messageId: data.email_id,
    from: data.from,
    recipientDomain: recipientDomain(data.to[0]),
  };
}

export interface ResendWebhookOptions {
  app: Pick<Express, "post">;
  /** Called per request: the live signing secret, or undefined while the
   * webhook is disabled or unconfigured (the route then answers 404). */
  readSecret: () => Promise<string | undefined>;
  /** MAIL_FROM. Only events from this mailbox are logged. It is read when a
   * request is handled, so composing the app never depends on it. */
  sender: string | undefined;
  /** One structured event per call; the default writes a JSON line, `warn` to
   * stderr and `info` to stdout, like the service's other structured events. */
  log?: (level: "info" | "warn", fields: Record<string, unknown>) => void;
  now?: () => number;
}

export function mountResendWebhook(options: ResendWebhookOptions): void {
  const {
    app,
    readSecret,
    log = (level, fields) => {
      const line = JSON.stringify(fields);
      if (level === "warn") console.warn(line);
      else console.info(line);
    },
  } = options;
  const now = options.now ?? Date.now;

  const limiter = rateLimit({
    windowMs: 60_000,
    limit: REQUESTS_PER_MINUTE,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, _res, next) =>
      next(
        new HttpError(429, "RateLimitExceeded", "Too many webhook requests"),
      ),
  });
  const reject = (
    res: Response,
    status: number,
    error: string,
    message: string,
    reason: string,
    eventId?: string,
  ) => {
    // The id is sender-controlled; log it only when it has the Svix shape.
    const safeId =
      eventId && /^[A-Za-z0-9_-]{1,128}$/.test(eventId) ? eventId : undefined;
    log("warn", {
      event: "mail.provider-event.rejected",
      provider: "resend",
      reason,
      ...(safeId ? { eventId: safeId } : {}),
    });
    res.status(status).json({ error, message });
  };

  const readBody = express.raw({ type: "application/json", limit: MAX_BODY });

  const receive = (
    req: Request,
    res: Response,
    next: NextFunction,
    secret: string,
  ) => {
    const key = decodeResendWebhookSecret(secret);
    if (!key) return next(new Error("InvalidResendWebhookSecret"));
    const id = req.get("svix-id");
    const timestamp = req.get("svix-timestamp");
    const signatures = req.get("svix-signature");
    if (!id || !timestamp || !signatures)
      return reject(
        res,
        401,
        "InvalidSignature",
        "Missing webhook signature headers",
        "missing-headers",
      );
    if (!Buffer.isBuffer(req.body))
      return reject(
        res,
        400,
        "InvalidRequest",
        "Expected a JSON webhook body",
        "unsupported-body",
        id,
      );
    const verdict = verifySvixSignature({
      key,
      id,
      timestamp,
      signatures,
      body: req.body,
      nowSeconds: Math.floor(now() / 1000),
    });
    if (verdict !== "valid")
      return reject(
        res,
        401,
        "InvalidSignature",
        "Invalid webhook signature",
        verdict === "stale" ? "stale-timestamp" : "bad-signature",
        id,
      );

    let payload: unknown;
    try {
      payload = JSON.parse(req.body.toString("utf8"));
    } catch {
      payload = undefined;
    }
    const event = payload as Partial<ParsedEvent> | null | undefined;
    if (
      typeof event !== "object" ||
      event === null ||
      typeof event.type !== "string"
    )
      return reject(
        res,
        400,
        "InvalidRequest",
        "Invalid webhook payload",
        "invalid-payload",
        id,
      );

    // Types this receiver does not log (clicks, inbound mail, future types)
    // are acknowledged so Resend does not retry them.
    if (!Object.hasOwn(NORMALIZED_EVENT_TYPES, event.type))
      return void res.status(200).json({ received: true, ignored: true });
    const fields = loggedFields(event as ParsedEvent);
    if (!fields)
      return reject(
        res,
        400,
        "InvalidRequest",
        "Invalid webhook payload",
        "invalid-payload",
        id,
      );
    const senderAddress = options.sender
      ? mailboxAddress(options.sender)
      : undefined;
    if (!senderAddress || mailboxAddress(fields.from) !== senderAddress)
      return void res.status(200).json({ received: true, ignored: true });

    log(WARNING_EVENT_TYPES.includes(fields.eventType) ? "warn" : "info", {
      event: "mail.provider-event",
      provider: "resend",
      eventId: id,
      eventType: fields.eventType,
      occurredAt: fields.occurredAt,
      messageId: fields.messageId,
      // A recipient whose domain is not a plain host name (letters, digits, dots, hyphens) is logged without it, not refused.
      ...(fields.recipientDomain
        ? { recipientDomain: fields.recipientDomain }
        : {}),
    });
    res.status(200).json({ received: true });
  };

  // The limiter runs first so a flood of unauthenticated requests cannot
  // reach the database read and decryption behind the gate; the price is that
  // a flood sees 429 even while the receiver is disabled. Within the limit, a
  // disabled receiver reads the live setting before the body and falls through
  // to the app's ordinary 404.
  app.post(RESEND_WEBHOOK_PATH, limiter, ((req, res, next) => {
    readSecret().then((secret) => {
      if (secret === undefined) return next("route");
      readBody(req, res, (error?: unknown) =>
        error ? next(error) : receive(req, res, next, secret),
      );
    }, next);
  }) satisfies RequestHandler);
}
