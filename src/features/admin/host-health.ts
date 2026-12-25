import type {
  AdminPdsHostStatus,
  AdminSpacesMigrationHealth,
} from "./types.js";

/** The health of a host in a few words, for the pages that list hosts. */
export function healthLabel({
  association,
  health,
}: Pick<AdminPdsHostStatus, "association" | "health">): {
  text: string;
  tone: "ok" | "warn" | "error" | "muted";
} {
  if (association !== "associated")
    return { text: "Not associated", tone: "muted" };
  if (!health) return { text: "No samples", tone: "muted" };
  if (health.state === "unhealthy") return { text: "Unhealthy", tone: "error" };
  if (health.split) return { text: "Split probe", tone: "warn" };
  if (health.state === "healthy" && !health.fresh)
    return { text: "Stale", tone: "warn" };
  if (health.state === "healthy") return { text: "Healthy", tone: "ok" };
  return { text: "Unknown", tone: "muted" };
}

export function isSpacesMigrationComplete(
  migration: AdminSpacesMigrationHealth | null | undefined,
): boolean {
  return (
    migration !== null &&
    migration !== undefined &&
    migration.publisher === "entryway" &&
    migration.total === undefined
  );
}

export function unpublishedKemCount(
  migration: AdminSpacesMigrationHealth,
): number | null {
  if (migration.total === undefined || migration.keysPublished === undefined)
    return null;
  const accounted =
    migration.keysPublished +
    (migration.unpublishable ?? 0) +
    (migration.deactivated ?? 0);
  return Math.max(0, migration.total - accounted);
}

function hasSpacesMigrationFailure(
  migration: AdminSpacesMigrationHealth,
): boolean {
  return (migration.failing ?? 0) > 0 || (migration.sweepFailing ?? 0) > 0;
}

export function spacesMigrationBadge(
  migration: AdminSpacesMigrationHealth | null | undefined,
): { text: string; tone: "ok" | "warn" | "error" | "muted" } | null {
  if (!migration) return null;
  if (isSpacesMigrationComplete(migration))
    return { text: "Spaces: Complete", tone: "ok" };
  const unpublished = unpublishedKemCount(migration);
  if (hasSpacesMigrationFailure(migration)) {
    const text =
      unpublished !== null && unpublished > 0
        ? `Spaces: ${unpublished} unpublished (failing)`
        : "Spaces: Failing";
    return { text, tone: "error" };
  }
  if (unpublished !== null && unpublished > 0)
    return { text: `Spaces: ${unpublished} unpublished`, tone: "warn" };
  if (
    migration.total !== undefined &&
    migration.storesMigrated !== undefined &&
    migration.storesMigrated < migration.total
  )
    return {
      text: `Spaces: ${migration.storesMigrated}/${migration.total} stores`,
      tone: "warn",
    };
  if (migration.total !== undefined)
    return { text: "Spaces: Ready for complete", tone: "ok" };
  return { text: `Spaces: ${migration.publisher}`, tone: "muted" };
}
