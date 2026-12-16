// One Entryway node's periodic workers in their own process, driven over IPC
// by `multi-node-process.mjs`. Each worker is composed as production composes
// it; only its outermost I/O (the PDS probe, the SMTP transport and the
// migration move) is replaced by a report to the parent, and the parent
// decides when a reported move ends.
import { openDatabase } from "../../dist/src/database/connection.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsHealthIncidents } from "../../dist/src/database/drizzle/pds-health-incidents.js";
import { createPdsHealthSweep } from "../../dist/src/database/drizzle/pds-health-sweep.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import { createHostDrainer } from "../../dist/src/features/pds-registry/drain-hosts.js";
import { createMailFeature } from "../../dist/src/mail/delivery.js";
import { createPdsHealthSampler } from "../../dist/src/pds/registry-health-sampler.mjs";
import { snapshotPdsRegistryVerifier } from "../../dist/src/pds/registry-targets.mjs";
import pg from "pg";
import { query } from "./database-inspection.mjs";

/** The namespace the real move journals under; the drain store reads it. */
const journal = "migration:history";
let db, sample, sweep, mail, drainHosts;
let nextAnswer = 0;
// Statements this process sends that take the authority lock. Counted at the
// driver, so the measured code stays as production runs it.
let lockStatements = 0;
const send = pg.Client.prototype.query;
pg.Client.prototype.query = function (statement, ...rest) {
  const text = typeof statement === "string" ? statement : statement?.text;
  if (text?.includes("pg_advisory_xact_lock")) lockStatements++;
  return send.call(this, statement, ...rest);
};
const answers = new Map();

/** Reports an event and resolves once the parent answers it. */
function ask(event) {
  const answer = ++nextAnswer;
  return new Promise((resolve) => {
    answers.set(answer, resolve);
    process.send({ ...event, answer });
  });
}

/** The migration move's journal and admission, without the transfer itself.
 * A move exists once its journal row does. That row is written only while the
 * drain store admits the move, inside one transaction, as the real move asks
 * the store inside its admission. A call under an id whose move exists
 * resumes that move, and one whose move has ended replays it. */
function journalledMove(drains) {
  return {
    async move({ did, transferId, drainId }) {
      const admitted = await db.transact(async () => {
        if (await db.get(journal, transferId)) return false;
        await drains.assertAdmitted(drainId, did, transferId);
        await db.set(journal, transferId, { did, phase: "source-frozen" });
        return true;
      });
      if ((await db.get(journal, transferId)).phase === "complete") return;
      await ask({ event: "move", phase: "start", did, transferId, admitted });
      await db.set(journal, transferId, { did, phase: "complete" });
      await ask({ event: "move", phase: "end", did, transferId });
    },
    async transferStatus(transferId) {
      const saved = await db.get(journal, transferId);
      return saved
        ? { phase: saved.phase, lastError: null, abandoned: false }
        : null;
    },
    abandon: async () => "kept",
  };
}

/** The registry's sampler and drain worker over one connection, rebuilt from
 * the fixture registry context the parent seeded. */
function registryWorkers(context) {
  const trust = () => context.trust;
  const verifier = snapshotPdsRegistryVerifier({
    targets: new Map(context.verifier.targets),
    ca: Buffer.from(context.verifier.ca, "base64"),
  });
  const registry = createPdsRegistry(
    db,
    parsePdsRegistryKeyring(context.keyring),
    trust,
  );
  const health = createPdsHealthStore(db);
  sweep = createPdsHealthSweep(
    db,
    createPdsHealthIncidents(db, createMailOutbox(db), { hosts: {} }),
  );
  const drains = createPdsDrainStore(
    db,
    createPdsLifecycle(db, registry, health, trust, verifier.policyFor),
  );
  sample = createPdsHealthSampler({
    registry,
    health,
    verifier,
    // Long enough that a sampled host stays not due for the whole test.
    intervalMs: 60_000,
    timeoutMs: 5_000,
    async probe(revision) {
      process.send({ event: "probe", hostId: revision.hostId });
      return { publicOk: true, internalOk: true };
    },
    onError: ({ code }) => process.send({ event: "sample-failed", code }),
  });
  drainHosts = createHostDrainer({
    hosts: () => registry.listHosts(),
    drains,
    ...journalledMove(drains),
    // The host gates read health freshness, which is not what is measured
    // here; both stay open, as in the single-process drain worker contract.
    sourceReadable: async () => true,
    destinationEligible: async () => true,
  });
}

process.on("message", async (message) => {
  if (message.answer !== undefined) {
    answers.get(message.answer)();
    answers.delete(message.answer);
    return;
  }
  const { id, command, args } = message;
  try {
    let result = null;
    switch (command) {
      case "open":
        db = await openDatabase(args.configuration);
        mail = createMailFeature({
          workerId: `mail-process-${process.pid}`,
          outbox: createMailOutbox(db),
          transport: {
            async deliver({ recipient }) {
              process.send({ event: "deliver", recipient });
            },
          },
        });
        if (args.registry) registryWorkers(args.registry);
        result = {
          processId: process.pid,
          backendId: (
            await query(db, "SELECT pg_backend_pid() AS id", [], "get")
          ).id,
        };
        break;
      case "sample":
        await sample();
        break;
      case "mail":
        result = await mail.retryPending();
        break;
      case "drain":
        await drainHosts();
        break;
      case "loop":
        // One round is one pass of each periodic worker a node runs on its
        // timers, back to back, so the work done does not depend on speed.
        lockStatements = 0;
        for (let round = 0; round < args.rounds; round++) {
          await sample();
          await sweep.run();
          await mail.retryPending();
          await drainHosts();
        }
        result = { lockTransactions: lockStatements };
        break;
      case "close":
        await db.close();
        break;
      default:
        throw new Error("InvalidWorkerCommand");
    }
    process.send({ id, ok: true, result });
  } catch (error) {
    process.send({ id, ok: false, code: codesOf(error) });
  }
});

/** Only stable codes cross to the parent, never query parameters or free
 * text: an error's code, or its message when that is an identifier, as the
 * stores throw. A failed drain pass reports the code of each failure. */
function codesOf(error) {
  if (error instanceof AggregateError)
    return error.errors.map((inner) => codesOf(inner)).join(",");
  const code = error?.code ?? error?.error;
  if (typeof code === "string") return code;
  return /^[A-Za-z][A-Za-z0-9]{0,127}$/.test(error?.message)
    ? error.message
    : "WorkerCommandFailed";
}
