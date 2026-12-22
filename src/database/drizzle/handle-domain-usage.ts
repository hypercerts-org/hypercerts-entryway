import { and, asc, notInArray, sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../executor.js";
import type { HandleDomainUsage } from "../handle-domain-usage.port.js";

const escapeLike = (text: string) =>
  text.replaceAll(/[\\%_]/g, String.raw`\$&`);

export function createHandleDomainUsage(
  db: DatabaseExecutor,
): HandleDomainUsage {
  return {
    read: (domain, listBelow) =>
      db.snapshot(async () => {
        const { accounts, handle_claims: claims } = db.tables;
        const suffix = escapeLike(domain.toLowerCase());
        // A nested domain such as `.users.example.org` also ends with
        // `.example.org`; a second dot before the suffix leaves those out.
        const likeSuffix = `%${suffix}`;
        const nested = `%.%${suffix}`;
        const claimed = (alias: typeof claims) =>
          sql`lower(${alias.handle}) LIKE ${likeSuffix} ESCAPE '\\'
            AND lower(${alias.handle}) NOT LIKE ${nested} ESCAPE '\\'`;
        const live = notInArray(accounts.status, ["deleted", "departed"]);
        const where = and(
          live,
          sql`EXISTS (SELECT 1 FROM ${claims} WHERE ${claims.did} = ${accounts.did}
            AND ${claimed(claims)})`,
        );
        const perHost = await db.countBy("accounts", accounts.pds_id, where);
        const total = [...perHost.values()].reduce((sum, n) => sum + n, 0);
        const hostIds = [...perHost.keys()]
          .map(String)
          .sort((left, right) => left.localeCompare(right, "en"));
        if (total === 0 || total >= listBelow)
          return { total, hostIds, handles: [] };
        const rows = await db.read("handle_claims", {
          where: and(
            claimed(claims),
            sql`EXISTS (SELECT 1 FROM ${accounts} WHERE ${accounts.did} = ${claims.did}
              AND ${live})`,
          ),
          orderBy: [asc(claims.handle)],
        });
        return { total, hostIds, handles: rows.map((row) => row.handle) };
      }),
  };
}
