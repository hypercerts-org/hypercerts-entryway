import { and, asc, eq, sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../executor.js";
import type { DeviceAccountMemberships } from "../oauth-state.port.js";

export function createDeviceAccountMemberships(
  db: DatabaseExecutor,
): DeviceAccountMemberships {
  const table = db.tables.key_value_state;
  const did =
    db.backend === "sqlite"
      ? sql`json_extract(${table.value},'$.did')`
      : sql`(CASE WHEN jsonb_typeof(${table.value}::jsonb -> 'did') = 'string' THEN ${table.value}::jsonb ->> 'did' END)`;
  const deviceId =
    db.backend === "sqlite"
      ? sql`json_extract(${table.value},'$.deviceId')`
      : sql`(CASE WHEN jsonb_typeof(${table.value}::jsonb -> 'deviceId') = 'string' THEN ${table.value}::jsonb ->> 'deviceId' END)`;
  return {
    async remove(device, accountDid) {
      const count = await db.remove(
        "key_value_state",
        and(
          eq(table.namespace, "oauth:device-accounts"),
          eq(table.key, `${device}/${accountDid}`),
          eq(did, accountDid),
          eq(deviceId, device),
        )!,
      );
      return count === 1;
    },
    async findKeys(filter) {
      const rows = await db.read("key_value_state", {
        where: and(
          eq(table.namespace, "oauth:device-accounts"),
          filter.did ? eq(did, filter.did) : undefined,
          filter.deviceId ? eq(deviceId, filter.deviceId) : undefined,
        ),
        orderBy: [asc(table.key)],
      });
      return rows.map(({ key }) => key);
    },
  };
}
