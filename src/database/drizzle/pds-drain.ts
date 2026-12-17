import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  notExists,
  notInArray,
  sql,
} from "drizzle-orm";
import type { DatabaseExecutor, NewRow, StoredRow } from "../executor.js";
import type { PdsLifecycleStore } from "../pds-lifecycle.port.js";
import type {
  PdsDrain,
  PdsDrainItem,
  PdsDrainItemState,
  PdsDrainOpenItem,
  PdsDrainStartRequest,
  PdsDrainState,
  PdsDrainStore,
} from "../pds-drain.port.js";

const maxReportedErrors = 50;
const inArrayChunkSize = 500;
/** Rows per item insert. A row binds five values (`drain_id`, `did`, `state`,
 * `created_at`, `updated_at`), so one statement binds 2,500: within SQLite's
 * 32,766 and PostgreSQL's 65,535. */
const itemInsertChunkSize = 500;
const outcomeStates: readonly string[] = [
  "pending",
  "admitted",
  "complete",
  "abandoned",
];

async function readInChunks<T, R>(
  list: readonly T[],
  query: (chunk: T[]) => Promise<R[]>,
): Promise<R[]> {
  const results: R[] = [];
  for (let offset = 0; offset < list.length; offset += inArrayChunkSize) {
    results.push(
      ...(await query(list.slice(offset, offset + inArrayChunkSize))),
    );
  }
  return results;
}

async function forEachChunk<T>(
  list: readonly T[],
  action: (chunk: T[]) => Promise<void>,
): Promise<void> {
  for (let offset = 0; offset < list.length; offset += inArrayChunkSize) {
    await action(list.slice(offset, offset + inArrayChunkSize));
  }
}

/** Account rows a drain treats as gone from the host: they get no item, and
 * an item they still have is released. */
const goneStatuses: string[] = ["deleted", "departed"];

const validText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 128;

/** The account write path (`assertAccountShape`, accounts/rules.ts) accepts any
 * DID that starts with `did:` and bounds its length nowhere; items are copied
 * from account rows, so the same rule applies here. */
const validDid = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith("did:");

function validStart(hostId: unknown, request: PdsDrainStartRequest): boolean {
  return (
    typeof hostId === "string" &&
    hostId.length > 0 &&
    validText(request.commandKey) &&
    Number.isSafeInteger(request.revision) &&
    request.revision >= 1 &&
    Number.isSafeInteger(request.expectedLifecycleVersion) &&
    request.expectedLifecycleVersion >= 0 &&
    request.expectedLifecycleVersion < Number.MAX_SAFE_INTEGER &&
    (request.targetHostId === undefined ||
      (typeof request.targetHostId === "string" &&
        request.targetHostId.length > 0))
  );
}

export function createPdsDrainStore(
  db: DatabaseExecutor,
  lifecycle: PdsLifecycleStore,
): PdsDrainStore {
  const hosts = db.tables.pds_hosts,
    drains = db.tables.pds_host_drains,
    items = db.tables.pds_host_drain_items,
    accounts = db.tables.accounts,
    holds = db.tables.account_departure_holds,
    journal = db.tables.key_value_state;

  async function hasActiveHold(
    did: string,
    hostingGeneration: number,
  ): Promise<boolean> {
    const rows = await db.read("account_departure_holds", {
      where: and(
        eq(holds.did, did),
        eq(holds.hosting_generation, hostingGeneration),
      ),
      limit: 1,
    });
    return rows.length > 0;
  }

  async function isHeldAccount(did: string): Promise<boolean> {
    const [account] = await db.read("accounts", {
      where: eq(accounts.did, did),
      limit: 1,
    });
    if (!account) return false;
    return hasActiveHold(account.did, account.hosting_generation);
  }

  /** Cancels every candidate item whose move has not started (no row in
   * `migration:history` under its transfer id). Both reads and updates are
   * chunked to stay within SQL bind-parameter limits. */
  async function cancelUnstartedItems(
    run: StoredRow<"pds_host_drains">,
    candidates: readonly StoredRow<"pds_host_drain_items">[],
    updatedAt?: number,
  ): Promise<void> {
    if (candidates.length === 0) return;
    const withTransfer = candidates
      .map((item) => item.transfer_id)
      .filter((id): id is string => id !== null);
    const started = new Set(
      (
        await readInChunks(withTransfer, (chunk) =>
          db.read("key_value_state", {
            where: and(
              eq(journal.namespace, "migration:history"),
              inArray(journal.key, chunk),
            ),
          }),
        )
      ).map((row) => row.key),
    );
    const unstartedDids = candidates
      .filter(
        (item) => item.transfer_id === null || !started.has(item.transfer_id),
      )
      .map((item) => item.did);
    if (unstartedDids.length === 0) return;
    const closed = {
      state: "cancelled",
      last_error_code: null,
      updated_at: updatedAt ?? (await db.databaseTime()),
    };
    await forEachChunk(unstartedDids, async (chunk) => {
      await db.update(
        "pds_host_drain_items",
        closed,
        and(
          eq(items.drain_id, run.id),
          inArray(items.did, chunk),
          inArray(items.state, ["pending", "admitted"]),
        )!,
      );
    });
  }

  /** Cancels any unstarted open item whose account now carries a departure
   * hold on its current hosting generation. Items whose move already started
   * (a row exists in `migration:history`) are left to reconciliation. */
  async function releaseHeldUnstarted(
    run: StoredRow<"pds_host_drains">,
  ): Promise<void> {
    const open = await db.read("pds_host_drain_items", {
      where: and(
        eq(items.drain_id, run.id),
        inArray(items.state, ["pending", "admitted"]),
      ),
    });
    if (open.length === 0) return;
    const openDids = open.map((item) => item.did);
    const heldRows = await readInChunks(openDids, (chunk) =>
      db.read("account_departure_holds", {
        where: inArray(holds.did, chunk),
      }),
    );
    if (heldRows.length === 0) return;
    const heldKeys = new Set(
      heldRows.map((hold) => `${hold.did}\0${hold.hosting_generation}`),
    );
    const accountRows = await readInChunks(openDids, (chunk) =>
      db.read("accounts", {
        where: inArray(accounts.did, chunk),
      }),
    );
    const heldDids = new Set(
      accountRows
        .filter((account) =>
          heldKeys.has(`${account.did}\0${account.hosting_generation}`),
        )
        .map((account) => account.did),
    );
    if (heldDids.size === 0) return;
    await cancelUnstartedItems(
      run,
      open.filter((item) => heldDids.has(item.did)),
    );
  }

  async function summarize(
    run: StoredRow<"pds_host_drains">,
    rows?: StoredRow<"pds_host_drain_items">[],
  ): Promise<PdsDrain> {
    const counts: Record<PdsDrainItemState, number> = {
      pending: 0,
      admitted: 0,
      complete: 0,
      cancelled: 0,
      abandoned: 0,
    };
    for (const item of rows ??
      (await db.read("pds_host_drain_items", {
        where: eq(items.drain_id, run.id),
      })))
      counts[item.state as PdsDrainItemState]++;
    return {
      id: run.id,
      hostId: run.host_id,
      targetHostId: run.target_host_id,
      state: run.state as PdsDrainState,
      version: run.version,
      createdAt: run.created_at,
      updatedAt: run.updated_at,
      endedAt: run.ended_at,
      counts,
      // Moves a cancel left to finish: only a cancelled run has them.
      finishing: run.state === "cancelled" ? counts.admitted : 0,
    };
  }
  async function readRun(drainId: string) {
    const [run] = await db.read("pds_host_drains", {
      where: eq(drains.id, drainId),
    });
    return run;
  }
  async function activeRun(drainId: string) {
    const run = await readRun(drainId);
    if (run?.state !== "active") throw new Error("PdsDrainConflict");
    return run;
  }
  /** The state an outcome is stored under. Only `pending` and `abandoned`
   * depend on the run. A run that is no longer active starts nothing again,
   * so a pending item ends cancelled. An abandoned move was given up by a
   * cancel, so an active run refuses that outcome. */
  async function settledOutcome(
    drainId: string,
    state: PdsDrainItemState,
  ): Promise<PdsDrainItemState> {
    if (state !== "pending" && state !== "abandoned") return state;
    const run = await readRun(drainId);
    if (state === "pending" && run?.state !== "active") return "cancelled";
    if (state === "abandoned" && run?.state === "active")
      throw new Error("PdsDrainConflict");
    return state;
  }
  /** The host's current run: what every question about "the host's run" asks,
   * as the status read and the worker do. It is the host's active run if it
   * has one, whatever the clock says of an earlier run; otherwise the run
   * created last, and of two made in one millisecond the one that ended
   * last. */
  async function currentRun(hostId: string) {
    const ofHost = eq(drains.host_id, hostId);
    const [running] = await db.read("pds_host_drains", {
      where: and(ofHost, eq(drains.state, "active")),
      limit: 1,
    });
    if (running) return running;
    const [last] = await db.read("pds_host_drains", {
      where: ofHost,
      orderBy: [
        desc(drains.created_at),
        desc(drains.ended_at),
        desc(drains.id),
      ],
      limit: 1,
    });
    return last;
  }
  /** Live, unheld accounts on the run's host that have no item for the run,
   * in `sequence` order: `deleted` and `departed` rows are left out, and so
   * is an account whose current hosting generation carries a departure hold
   * recorded for this host. One query with the same text on both dialects;
   * its two `not exists` probes use the primary keys of the items and of the
   * holds. `addMissingItems` and `complete` both ask it, so what blocks a
   * completion is what the next top-up adds. */
  async function untrackedAccounts(
    run: StoredRow<"pds_host_drains">,
  ): Promise<StoredRow<"accounts">[]> {
    return db.read("accounts", {
      where: and(
        eq(accounts.pds_id, run.host_id),
        notInArray(accounts.status, goneStatuses),
        notExists(
          sql`(select 1 from ${items} where ${and(
            eq(items.drain_id, run.id),
            eq(items.did, accounts.did),
          )})`,
        ),
        notExists(
          sql`(select 1 from ${holds} where ${and(
            eq(holds.source_host_id, run.host_id),
            eq(holds.did, accounts.did),
            eq(holds.hosting_generation, accounts.hosting_generation),
          )})`,
        ),
      ),
      orderBy: [asc(accounts.sequence)],
    });
  }
  /** Pending item for every live account on the host that has none, written
   * in statements of at most `itemInsertChunkSize` rows, in the order
   * `untrackedAccounts` returns them. The count is exact: callers run inside
   * a serialized top-level transaction, so no other writer adds items between
   * the snapshot read and the inserts. A failed statement fails that
   * transaction, so nothing of an earlier chunk is kept. */
  async function addMissingItems(
    run: StoredRow<"pds_host_drains">,
  ): Promise<number> {
    const missing = await untrackedAccounts(run);
    if (missing.length === 0) return 0;
    const now = await db.databaseTime();
    for (
      let offset = 0;
      offset < missing.length;
      offset += itemInsertChunkSize
    ) {
      const rows: NewRow<"pds_host_drain_items">[] = missing
        .slice(offset, offset + itemInsertChunkSize)
        .map((account) => ({
          drain_id: run.id,
          did: account.did,
          state: "pending",
          created_at: now,
          updated_at: now,
        }));
      await db.insert("pds_host_drain_items", rows, { ignoreConflict: true });
    }
    return missing.length;
  }

  /** Cancels every item of a run whose move has not started: each `pending`
   * item, and each `admitted` item that has no move under its id. An admitted
   * item whose move has started is left to finish. A move exists under an id
   * once the move journal holds a row for it, as `releaseDeparted` reads it;
   * only the row is read. An item without an id has no move to look up. */
  async function closeUnstarted(run: StoredRow<"pds_host_drains">) {
    const now = await db.databaseTime();
    await db.update(
      "pds_host_drain_items",
      {
        state: "cancelled",
        last_error_code: null,
        updated_at: now,
      },
      and(eq(items.drain_id, run.id), eq(items.state, "pending"))!,
    );
    const admitted = await db.read("pds_host_drain_items", {
      where: and(eq(items.drain_id, run.id), eq(items.state, "admitted")),
    });
    await cancelUnstartedItems(run, admitted, now);
  }

  return {
    async start(hostId, request) {
      if (!validStart(hostId, request))
        throw new Error("InvalidPdsDrainRequest");
      const { revision, expectedLifecycleVersion, commandKey } = request;
      const targetHostId = request.targetHostId ?? null;
      const stored = JSON.stringify([
        revision,
        expectedLifecycleVersion,
        targetHostId,
      ]);
      return db.transact(async () => {
        const [prior] = await db.read("pds_host_drains", {
          where: and(
            eq(drains.host_id, hostId),
            eq(drains.command_key, commandKey),
          ),
        });
        if (prior) {
          if (prior.request !== stored) throw new Error("PdsDrainConflict");
          return summarize(prior);
        }
        const phases = await db.read("authority_phase");
        if (
          phases.length !== 1 ||
          phases[0]?.id !== 1 ||
          phases[0].phase !== "registry-serving" ||
          phases[0].generation !== 2
        )
          throw new Error("PdsLifecycleModeConflict");
        const [host] = await db.read("pds_hosts", {
          where: eq(hosts.id, hostId),
        });
        if (
          host?.association !== "associated" ||
          host.active_revision !== revision ||
          !["enabled", "draining"].includes(host.lifecycle) ||
          host.lifecycle_version !== expectedLifecycleVersion
        )
          throw new Error("PdsLifecycleConflict");
        if (targetHostId !== null) {
          if (targetHostId === hostId) throw new Error("PdsDrainConflict");
          await lifecycle.candidates(targetHostId);
        }
        const [running] = await db.read("pds_host_drains", {
          where: and(eq(drains.host_id, hostId), eq(drains.state, "active")),
          limit: 1,
        });
        if (running) throw new Error("PdsDrainConflict");
        if (host.lifecycle === "enabled")
          await lifecycle.transition(
            hostId,
            "drain",
            revision,
            expectedLifecycleVersion,
            commandKey,
          );
        const now = await db.databaseTime();
        // Top-level transactions serialize (SQLite BEGIN IMMEDIATE; PostgreSQL
        // advisory lock), so a racing start reads this one's committed run and
        // is refused at the active-run read above. The partial unique index on
        // the active run is the backstop, and a plain insert lets any violated
        // uniqueness surface instead of being folded into a domain code.
        const run = {
          id: randomUUID(),
          host_id: hostId,
          target_host_id: targetHostId,
          state: "active",
          version: 1,
          command_key: commandKey,
          request: stored,
          created_at: now,
          updated_at: now,
          ended_at: null,
        };
        await db.insert("pds_host_drains", run);
        await addMissingItems(run);
        return summarize(run);
      });
    },
    async topUp(drainId) {
      return db.transact(async () => {
        const run = await activeRun(drainId);
        await releaseHeldUnstarted(run);
        return addMissingItems(run);
      });
    },
    async read(hostId) {
      return db.transact(async () => {
        const run = await currentRun(hostId);
        if (!run) return null;
        const rows = await db.read("pds_host_drain_items", {
          where: eq(items.drain_id, run.id),
          orderBy: [asc(items.did)],
        });
        const errors = [];
        for (const item of rows) {
          if (item.last_error_code === null) continue;
          errors.push({ did: item.did, errorCode: item.last_error_code });
          if (errors.length === maxReportedErrors) break;
        }
        return { ...(await summarize(run, rows)), errors };
      });
    },
    async cancelledWithAdmitted(hostId) {
      return db.transact(async () => {
        const cancelled = await db.read("pds_host_drains", {
          where: and(eq(drains.host_id, hostId), eq(drains.state, "cancelled")),
          orderBy: [asc(drains.created_at), asc(drains.id)],
        });
        if (cancelled.length === 0) return [];
        const admitted = await readInChunks(
          cancelled.map((run) => run.id),
          (chunk) =>
            db.read("pds_host_drain_items", {
              where: and(
                inArray(items.drain_id, chunk),
                eq(items.state, "admitted"),
              ),
            }),
        );
        const withAdmitted = new Set(admitted.map((item) => item.drain_id));
        return Promise.all(
          cancelled
            .filter((run) => withAdmitted.has(run.id))
            .map((run) => summarize(run)),
        );
      });
    },
    async listPending(drainId, limit) {
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new Error("InvalidPdsDrainRequest");
      const rows = await db.read("pds_host_drain_items", {
        where: and(eq(items.drain_id, drainId), eq(items.state, "pending")),
        orderBy: [asc(items.created_at), asc(items.did)],
        limit,
      });
      return rows.map(
        (row): PdsDrainItem => ({
          did: row.did,
          state: row.state as PdsDrainItemState,
          transferId: row.transfer_id,
          lastErrorCode: row.last_error_code,
        }),
      );
    },
    async listOpen(drainId, limit) {
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new Error("InvalidPdsDrainRequest");
      const rows = await db.read("pds_host_drain_items", {
        where: and(
          eq(items.drain_id, drainId),
          inArray(items.state, ["pending", "admitted"]),
        ),
        orderBy: [asc(items.updated_at), asc(items.did)],
        limit,
      });
      return rows.map(
        (row): PdsDrainOpenItem => ({
          did: row.did,
          state: row.state as "pending" | "admitted",
          transferId: row.transfer_id,
          lastErrorCode: row.last_error_code,
          updatedAt: row.updated_at,
        }),
      );
    },
    async recordAdmitted(drainId, did, transferId) {
      if (!validDid(did) || !validText(transferId))
        throw new Error("InvalidPdsDrainRequest");
      await db.transact(async () => {
        await activeRun(drainId);
        if (await isHeldAccount(did)) throw new Error("PdsDrainConflict");
        const [holder] = await db.read("pds_host_drain_items", {
          where: eq(items.transfer_id, transferId),
        });
        if (holder && (holder.drain_id !== drainId || holder.did !== did))
          throw new Error("PdsDrainConflict");
        // One move at a time per run, across the deployment: the authority
        // lock serializes this read with every other admission. A new item is
        // admitted only while no other item of the run is under a move that
        // is progressing. An item that carries an error code waits for
        // reconciliation or an operator and does not hold the run.
        const [progressing] = await db.read("pds_host_drain_items", {
          where: and(
            eq(items.drain_id, drainId),
            eq(items.state, "admitted"),
            isNull(items.last_error_code),
            ne(items.did, did),
          ),
          limit: 1,
        });
        if (progressing) throw new Error("PdsDrainConflict");
        const changed = await db.update(
          "pds_host_drain_items",
          {
            state: "admitted",
            transfer_id: transferId,
            last_error_code: null,
            updated_at: await db.databaseTime(),
          },
          and(
            eq(items.drain_id, drainId),
            eq(items.did, did),
            eq(items.state, "pending"),
          )!,
        );
        if (changed === 1) return;
        const [item] = await db.read("pds_host_drain_items", {
          where: and(eq(items.drain_id, drainId), eq(items.did, did)),
        });
        if (item?.state !== "admitted" || item.transfer_id !== transferId)
          throw new Error("PdsDrainConflict");
        // Called again under the item's own id. An item with no error code is
        // the progressing move itself: nothing changes. One with a code is
        // restarted, so the code goes.
        if (item.last_error_code === null) return;
        await db.update(
          "pds_host_drain_items",
          { last_error_code: null, updated_at: await db.databaseTime() },
          and(
            eq(items.drain_id, drainId),
            eq(items.did, did),
            eq(items.transfer_id, transferId),
            eq(items.state, "admitted"),
          )!,
        );
      });
    },
    async recordOutcome(drainId, did, transferId, outcome) {
      if (
        !validDid(did) ||
        !validText(transferId) ||
        !outcomeStates.includes(outcome.state) ||
        (outcome.errorCode !== null && !validText(outcome.errorCode)) ||
        ((outcome.state === "complete" || outcome.state === "abandoned") &&
          outcome.errorCode !== null)
      )
        throw new Error("InvalidPdsDrainRequest");
      await db.transact(async () => {
        const state = await settledOutcome(drainId, outcome.state);
        // Fenced by the transfer that holds the item: an outcome from a
        // superseded transfer matches nothing.
        const changed = await db.update(
          "pds_host_drain_items",
          {
            state,
            last_error_code: outcome.errorCode,
            updated_at: await db.databaseTime(),
          },
          and(
            eq(items.drain_id, drainId),
            eq(items.did, did),
            eq(items.transfer_id, transferId),
            inArray(items.state, ["pending", "admitted"]),
          )!,
        );
        if (changed === 1) return;
        // An exact replay of an outcome already recorded is a no-op.
        const [item] = await db.read("pds_host_drain_items", {
          where: and(eq(items.drain_id, drainId), eq(items.did, did)),
        });
        if (
          item?.transfer_id !== transferId ||
          item.state !== state ||
          item.last_error_code !== outcome.errorCode
        )
          throw new Error("PdsDrainConflict");
      });
    },
    async releaseDeparted(drainId, did, transferId) {
      if (!validDid(did) || !validText(transferId))
        throw new Error("InvalidPdsDrainRequest");
      return db.transact(async () => {
        const run = await activeRun(drainId);
        const [item] = await db.read("pds_host_drain_items", {
          where: and(eq(items.drain_id, drainId), eq(items.did, did)),
        });
        // Fenced by the transfer that holds the item, as an outcome is.
        if (item?.transfer_id !== transferId)
          throw new Error("PdsDrainConflict");
        // A move exists under the id once its journal holds a row for it. It
        // may be the one carrying the account off the host, so its item is
        // never released. Only the row's existence is read.
        const moves = await db.read("key_value_state", {
          where: and(
            eq(journal.namespace, "migration:history"),
            eq(journal.key, transferId),
          ),
          limit: 1,
        });
        if (moves.length > 0) return false;
        if (item.state === "cancelled" && item.last_error_code === null)
          return true;
        const [liveAccount] = await db.read("accounts", {
          where: and(
            eq(accounts.did, did),
            eq(accounts.pds_id, run.host_id),
            notInArray(accounts.status, goneStatuses),
          ),
          limit: 1,
        });
        if (
          liveAccount &&
          !(await hasActiveHold(
            liveAccount.did,
            liveAccount.hosting_generation,
          ))
        )
          return false;
        const changed = await db.update(
          "pds_host_drain_items",
          {
            state: "cancelled",
            last_error_code: null,
            updated_at: await db.databaseTime(),
          },
          and(
            eq(items.drain_id, drainId),
            eq(items.did, did),
            eq(items.transfer_id, transferId),
            inArray(items.state, ["pending", "admitted"]),
          )!,
        );
        if (changed !== 1) throw new Error("PdsDrainConflict");
        return true;
      });
    },
    async complete(drainId, expectedVersion) {
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
        throw new Error("InvalidPdsDrainRequest");
      return db.transact(async () => {
        const run = await activeRun(drainId);
        const [open] = await db.read("pds_host_drain_items", {
          where: and(
            eq(items.drain_id, drainId),
            inArray(items.state, ["pending", "admitted"]),
          ),
          limit: 1,
        });
        // Nothing is inserted here: the refusal is a lost race, and the next
        // top-up gives the account its item.
        if (
          open ||
          run.version !== expectedVersion ||
          (await untrackedAccounts(run)).length > 0
        )
          throw new Error("PdsDrainConflict");
        const now = await db.databaseTime();
        const changed = await db.update(
          "pds_host_drains",
          {
            state: "complete",
            version: expectedVersion + 1,
            updated_at: now,
            ended_at: now,
          },
          and(
            eq(drains.id, drainId),
            eq(drains.state, "active"),
            eq(drains.version, expectedVersion),
          )!,
        );
        if (changed !== 1) throw new Error("PdsDrainConflict");
        const updated = await readRun(drainId);
        if (!updated) throw new Error("PdsDrainConflict");
        return summarize(updated);
      });
    },
    async assertAdmitted(drainId, did, transferId) {
      if (!validDid(did) || !validText(transferId))
        throw new Error("InvalidPdsDrainRequest");
      // Read inside the move's admission transaction, as the port says: a
      // cancel cannot land between these reads and the journal's first row.
      const run = await readRun(drainId);
      if (run?.state !== "active") throw new Error("PdsDrainConflict");
      const [item] = await db.read("pds_host_drain_items", {
        where: and(eq(items.drain_id, drainId), eq(items.did, did)),
      });
      if (item?.state !== "admitted" || item.transfer_id !== transferId)
        throw new Error("PdsDrainConflict");
      if (await isHeldAccount(did)) throw new Error("PdsDrainConflict");
    },
    async cancel(hostId, drainId, expectedVersion) {
      if (
        !validText(drainId) ||
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 1
      )
        throw new Error("InvalidPdsDrainRequest");
      return db.transact(async () => {
        // The request names its run, so a retry can never reach another one.
        const run = await readRun(drainId);
        if (run?.host_id !== hostId) throw new Error("PdsDrainConflict");
        // The same cancel again finds the run it ended and answers it.
        if (run.state === "cancelled" && run.version === expectedVersion + 1)
          return summarize(run);
        if (run.state !== "active" || run.version !== expectedVersion)
          throw new Error("PdsDrainConflict");
        const now = await db.databaseTime();
        // The run ends first, fenced by its version: nothing is admitted for
        // it from here on.
        const ended = await db.update(
          "pds_host_drains",
          {
            state: "cancelled",
            version: expectedVersion + 1,
            updated_at: now,
            ended_at: now,
          },
          and(
            eq(drains.id, run.id),
            eq(drains.state, "active"),
            eq(drains.version, expectedVersion),
          )!,
        );
        if (ended !== 1) throw new Error("PdsDrainConflict");
        await closeUnstarted(run);
        const updated = await readRun(run.id);
        if (!updated) throw new Error("PdsDrainConflict");
        return summarize(updated);
      });
    },
  };
}
