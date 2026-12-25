import { parseSpacesMigrationHealthObject } from "../database/pds-health.port.js";
import { getPdsJson } from "./registry-http.mjs";

export function parseSpacesMigrationHealth(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return parseSpacesMigrationHealthObject(raw.spacesMigration);
}

export async function probePdsHealth(revision, verifier, deadlineMs) {
  const probe = async (origin) => {
    const result = await getPdsJson(
      origin,
      "/xrpc/_health",
      verifier,
      undefined,
      deadlineMs,
    );
    const ok = !result.reason;
    return {
      ok,
      spacesMigration: ok ? parseSpacesMigrationHealth(result.value) : null,
    };
  };
  if (revision.publicUrl === revision.internalUrl) {
    const { ok, spacesMigration } = await probe(revision.publicUrl);
    return {
      publicOk: ok,
      internalOk: ok,
      ...(spacesMigration ? { spacesMigration } : {}),
    };
  }
  const [publicProbe, internalProbe] = await Promise.all([
    probe(revision.publicUrl),
    probe(revision.internalUrl),
  ]);
  const spacesMigration =
    internalProbe.spacesMigration ?? publicProbe.spacesMigration;
  return {
    publicOk: publicProbe.ok,
    internalOk: internalProbe.ok,
    ...(spacesMigration ? { spacesMigration } : {}),
  };
}
