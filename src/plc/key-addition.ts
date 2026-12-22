import * as plc from "@did-plc/lib";
import { matchesManagedPlcEndpoint } from "./departure-key-policy.js";

const MAX_ROTATION_KEYS = 5;

export type KeyAddition =
  | { kind: "verified" }
  | { kind: "excluded"; reason: string }
  | { kind: "sign"; listed: readonly string[]; rotationKeys: string[] };

/** What an account hosted at `endpoint` needs so that both Entryway keys are
 * listed. Existing keys keep their order. The recovery key outranks the hot key,
 * as in Entryway's own genesis operations. */
export function keyAdditionFor(
  head: plc.CompatibleOpOrTombstone,
  input: { endpoint: string; hotKey: string; recoveryKey: string },
): KeyAddition {
  if (head.type === "plc_tombstone")
    return { kind: "excluded", reason: "tombstoned" };
  const { rotationKeys: listed, services } = plc.normalizeOp(head);
  if (
    !matchesManagedPlcEndpoint(services.atproto_pds?.endpoint, input.endpoint)
  )
    return { kind: "excluded", reason: "points-elsewhere" };
  const rotationKeys = [...listed];
  if (!rotationKeys.includes(input.recoveryKey)) {
    const hot = rotationKeys.indexOf(input.hotKey);
    rotationKeys.splice(
      hot < 0 ? rotationKeys.length : hot,
      0,
      input.recoveryKey,
    );
  }
  if (!rotationKeys.includes(input.hotKey)) rotationKeys.push(input.hotKey);
  if (rotationKeys.length === listed.length) return { kind: "verified" };
  if (rotationKeys.length > MAX_ROTATION_KEYS)
    return { kind: "excluded", reason: "too-many-rotation-keys" };
  return { kind: "sign", listed, rotationKeys };
}
