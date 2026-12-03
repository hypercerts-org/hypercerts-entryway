// Test-only coordination for one managed destination createAccount request.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const createPath = "/xrpc/com.atproto.server.createAccount";

async function waitForFile(path, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      await readFile(path);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (Date.now() >= deadline)
      throw new Error("Managed create barrier timed out");
    await sleep(Math.min(10, Math.max(1, deadline - Date.now())));
  }
}

// The owner must keep the directory private and dispose it after the request settles.
export async function createManagedCreateBarrier({ timeoutMs = 30_000 } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "managed-create-barrier-"));
  return {
    directory,
    reached: () => waitForFile(join(directory, "reached"), timeoutMs),
    release: () => writeFile(join(directory, "release"), "", { flag: "wx" }),
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

// A browser writes the expected DID before triggering the managed create.
// Only that exact request on the approved HTTPS registry origin is held.
export function managedCreateBarrierDecision({
  origin,
  directory,
  timeoutMs = 30_000,
}) {
  const expectedOrigin = new URL(origin);
  if (expectedOrigin.protocol !== "https:" || expectedOrigin.origin !== origin)
    throw new Error("Expected an exact HTTPS origin");
  let armed = true;
  return async ({ url, method, body }) => {
    const target = new URL(url);
    if (
      !armed ||
      target.origin !== origin ||
      target.pathname !== createPath ||
      target.search ||
      method !== "POST"
    )
      return;
    let input;
    try {
      input = JSON.parse(body);
    } catch {
      return;
    }
    let expectedDid;
    try {
      expectedDid = await readFile(join(directory, "expected-did"), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (!armed || !expectedDid || input?.did !== expectedDid) return;
    armed = false;
    await writeFile(join(directory, "reached"), "", { flag: "wx" });
    await waitForFile(join(directory, "release"), timeoutMs);
  };
}
