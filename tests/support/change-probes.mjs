import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { eq } from "drizzle-orm";

/** What the tests of administrators' changes ask of a protocol world: what a
 * change left behind, what it sent, and what happens when something else comes
 * between its transactions. */
export function createChangeProbes(world) {
  /** Entryway counts requests by address, and all of this file have one. */
  const forgetRequests = async () => {
    const limits = await world.db.list("entryway:limits");
    await world.db.deleteMany(
      "entryway:limits",
      limits.map(({ key }) => key),
    );
    // And those with a delegated key by PDS.
    for (const key of ["127.0.0.1", ...world.hosts.map(({ id }) => id)])
      for (const { route } of world.app._router.stack)
        await route?.stack[0].handle.resetKey?.(key);
  };

  /** The audit records about an account, without their time. */
  const auditOf = async (did) =>
    (await world.db.list("security:events"))
      .map(({ value }) => value)
      .filter((event) => event.did === did)
      .sort((left, right) => left.type.localeCompare(right.type))
      .map(({ at, ...event }) => {
        assert.ok(at instanceof Date);
        return event;
      });

  const STATE = [
    "accounts",
    "account_bindings",
    "active_did_transfers",
    "backup_emails",
    "email_claims",
    "external_operation_attempts",
    "key_value_state",
    "mail_outbox",
    "operation_admissions",
    "pds_placement_reservations",
    "session",
  ];
  /** Everything that a refused change must leave as it was: what Entryway keeps
   * of its accounts, and what it sent to anyone. */
  const everything = async () => {
    const state = {};
    for (const table of STATE)
      state[table] = (await world.db.read(table))
        // That a signed request was used is kept, also when it is refused.
        .filter(({ namespace }) => namespace !== "oauth:replay")
        .map((row) => JSON.stringify(row))
        .sort((left, right) => left.localeCompare(right));
    return {
      ...state,
      mails: world.mails.length,
      stock: JSON.stringify([...world.stock.accounts]),
    };
  };
  /** The requests that a PDS gets from now on, without `reads`. */
  const watchPds = (t, reads = []) => {
    const { answer } = world.stock;
    const seen = [];
    world.stock.answer = (request) => {
      if (!reads.includes(request.method)) seen.push(request.method);
      return answer(request);
    };
    t.after(() => {
      world.stock.answer = answer;
    });
    return seen;
  };
  const place = (did, pds_id) =>
    world.db.update(
      "accounts",
      { pds_id },
      eq(world.db.tables.accounts.did, did),
    );

  /** Sends one request and runs `interrupt` just before the top-level transaction
   * at `position`, counted from 1. Answers undefined when the request had no such
   * transaction. */
  async function interrupted(position, interrupt, request) {
    // So that none of the transactions counted is a renewal by the test world.
    await world.renewHealth(5_000);
    const { transact } = world.db;
    const inside = new AsyncLocalStorage();
    let count = 0;
    world.db.transact = async (operation) => {
      if (!inside.getStore() && (count += 1) === position)
        await inside.run(true, interrupt);
      return inside.run(true, () => transact.call(world.db, operation));
    };
    try {
      const answer = await request();
      return count < position ? undefined : answer;
    } finally {
      world.db.transact = transact;
    }
  }

  return { forgetRequests, auditOf, everything, watchPds, place, interrupted };
}
