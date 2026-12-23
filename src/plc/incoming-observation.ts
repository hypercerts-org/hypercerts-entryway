import { cidForCbor } from "@atproto/common";
import * as plc from "@did-plc/lib";
import {
  validateAuditObservation,
  readAuditedCustodyObservation,
  readCustodyObservation,
} from "./observations.js";

/** Publication evidence is derived exclusively from validated configured history. */
export async function observeIncomingHandoff(
  client: plc.Client,
  did: string,
  cid: string,
  predecessor: string,
) {
  const observation = await readCustodyObservation(client, did);
  const current = await client.getLastOp(did);
  if (String(await cidForCbor(current)) !== observation.snapshot.headCid)
    throw new PlcError(
      "InvalidCustodyObservation",
      "Directory head changed during observation",
    );
  return {
    canonical:
      !observation.snapshot.tombstone && observation.snapshot.headCid === cid,
    diverged:
      observation.snapshot.tombstone ||
      ![cid, predecessor].includes(observation.snapshot.headCid),
    tombstone: observation.snapshot.tombstone,
  };
}
import { PlcError } from "./errors.js";
import {
  canDisplace,
  sameSignedOperation,
  validateUnsignedOperation,
} from "./policy.js";

/** Whether the directory can never accept this handoff: it is absent from the
 * whole audit log, nullified entries included, and the operation that now
 * follows its predecessor was signed by a key of equal or higher priority. PLC's
 * 72-hour recovery window is deliberately ignored, as for staged moves. */
export async function isHandoffSuperseded(
  client: plc.Client,
  did: string,
  handoff: { cid: string; operation: unknown },
) {
  const { observation, signedOperations } = await readAuditedCustodyObservation(
    client,
    did,
  );
  if (signedOperations.has(handoff.cid)) return false;
  const operation = plc.def.compatibleOp.parse(handoff.operation);
  const { chain } = observation.snapshot;
  const index = operation.prev === null ? -1 : chain.indexOf(operation.prev);
  const predecessor = signedOperations.get(operation.prev ?? "");
  const next = signedOperations.get(chain[index + 1] ?? "");
  if (
    index === -1 ||
    !predecessor ||
    !next ||
    predecessor.type === "plc_tombstone"
  )
    return false;
  return !(await canDisplace(
    plc.normalizeOp(predecessor).rotationKeys,
    operation,
    next,
  ));
}

/** For incoming-migration orchestration: retain the signed predecessor, not the
 * unsigned custody projection. History establishes identity state, not ownership. */
export async function readIncomingObservation(
  client: plc.Client,
  did: string,
  afterHead?: string,
) {
  const audit = await client.getAuditableLog(did);
  const observation = await validateAuditObservation(
    did,
    audit,
    null,
    client.url,
  );
  const canonical = audit.filter((entry) => !entry.nullified);
  const head = canonical.at(-1);
  const current = await client.getLastOp(did);
  if (
    !head ||
    observation.snapshot.tombstone ||
    head.operation.type === "plc_tombstone" ||
    String(await cidForCbor(current)) !== observation.snapshot.headCid
  )
    throw new PlcError(
      "InvalidCustodyObservation",
      "The incoming identity head changed or is unavailable",
    );
  const parsed = plc.def.compatibleOp.parse(head.operation);
  if (!sameSignedOperation(parsed, head.operation))
    throw new PlcError(
      "InvalidCustodyObservation",
      "Unexpected signed operation fields",
    );
  const predecessor = structuredClone(head.operation);
  const { sig: _signature, ...unsigned } = plc.normalizeOp(predecessor);
  const facts = validateUnsignedOperation(unsigned);
  const start =
    afterHead === undefined
      ? -1
      : canonical.findIndex((entry) => entry.cid === afterHead);
  if (afterHead !== undefined && start === -1)
    throw new PlcError(
      "InvalidCustodyObservation",
      "The saved predecessor is no longer canonical",
    );
  return {
    observedCids:
      afterHead === undefined ? [] : audit.map((entry) => entry.cid),
    updates:
      afterHead === undefined
        ? []
        : canonical.slice(start + 1).map((entry) => entry.operation),
    sourcePredecessor: predecessor,
    sourcePlcHead: head.cid,
    rotationKeys: facts.rotationKeys,
    source: {
      services: facts.services,
      verificationMethods: facts.verificationMethods,
      alsoKnownAs: facts.alsoKnownAs,
    },
  };
}
