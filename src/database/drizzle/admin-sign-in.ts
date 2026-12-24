import { and, eq, exists, ne, notInArray, sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../executor.js";

/** Whether Entryway holds the account of the DID. An arrival can still be at its
 * old PDS, and an account that left is at another one, so neither counts. A
 * deleted account does: its DID document can still name the PDS it was on, and
 * no server may sign it in. */
export async function holdsAccount(
  db: DatabaseExecutor,
  did: string,
): Promise<boolean> {
  const { accounts } = db.tables;
  const [held] = await db.read("accounts", {
    where: and(
      eq(accounts.did, did),
      notInArray(accounts.status, ["provisioning", "departed"]),
    )!,
    limit: 1,
  });
  return held !== undefined;
}

/** Whether the URL is that of a PDS that Entryway signs people in for. Before
 * its association a PDS does so itself, and after its retirement it may again. */
async function isFleetPds(
  db: DatabaseExecutor,
  pdsUrl: string,
): Promise<boolean> {
  const { pds_hosts: hosts, pds_host_revisions: revisions } = db.tables;
  // The hosts of `associatedResources` in `pds-placement.ts`; keep the two the
  // same. Only the active revision, which a host has from its association on: one
  // staged before can name a PDS of somebody else, and every later one keeps the
  // public URL.
  const serving = await db.read("pds_host_revisions", {
    where: exists(
      sql`(select 1 from ${hosts} where ${and(
        eq(hosts.id, revisions.host_id),
        eq(hosts.active_revision, revisions.revision),
        ne(hosts.lifecycle, "retired"),
      )})`,
    ),
  });
  const { origin } = new URL(pdsUrl);
  return serving.some(
    ({ public_url }) => new URL(public_url).origin === origin,
  );
}

/** Whether only Entryway may sign the DID in to the console. The account that
 * Entryway holds decides first, because its DID document can be changed without
 * Entryway. For any other DID the PDS that the document names decides. */
export async function mustSignInHere(
  db: DatabaseExecutor,
  did: string,
  pdsUrl: string,
): Promise<boolean> {
  return (await holdsAccount(db, did)) || (await isFleetPds(db, pdsUrl));
}
