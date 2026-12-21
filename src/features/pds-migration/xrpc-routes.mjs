import { HttpError } from "../../http/http-error.mjs";

export function mountPdsMigrationXrpc({
  migration,
  migrationPrincipal,
  entrywayRoute,
}) {
  entrywayRoute(
    "post",
    "migration.requestMigration",
    async (req) =>
      await migration.requestMigration(await migrationPrincipal(req), req.body),
  );
  entrywayRoute("post", "migration.getStatus", async (req) => {
    const operation = await migration.status(await migrationPrincipal(req), {
      did: req.body?.did,
    });
    if (!operation)
      throw new HttpError(404, "NotFound", "No migration for this account");
    return operation;
  });
}
