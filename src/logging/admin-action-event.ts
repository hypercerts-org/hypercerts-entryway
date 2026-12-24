import type { AdminRole } from "../accounts/admin-audit.js";
import { requestFailureEvent } from "./request-event.js";

export interface AdminActionEvent {
  event: "admin.action";
  action: string;
  actorDid: string | null;
  actorRole: AdminRole;
  keyId?: string;
  operationId: string;
  outcome: string;
}

/** The log line of one administrative change, made or refused. It names who
 * acted and never what was sent: no account, address or other posted value. */
export function adminActionEvent(input: {
  /** The XRPC method name, or the route pattern of the page. */
  action: string;
  /** Null for the shared administrator password. */
  actorDid: string | null;
  actorRole: AdminRole;
  /** The public id of a delegated key. */
  keyId?: string;
  operationId: string;
  /** `ok`, or the error code; an unknown code is logged as `RequestFailed`. */
  outcome: string;
}): AdminActionEvent {
  const { action, actorDid, actorRole, keyId, operationId, outcome } = input;
  return {
    event: "admin.action",
    action,
    actorDid,
    actorRole,
    ...(keyId === undefined ? {} : { keyId }),
    operationId,
    outcome:
      outcome === "ok"
        ? outcome
        : requestFailureEvent(400, { error: outcome }, operationId).code,
  };
}
