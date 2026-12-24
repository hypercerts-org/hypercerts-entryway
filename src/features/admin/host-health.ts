import type { AdminPdsHostStatus } from "./types.js";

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
