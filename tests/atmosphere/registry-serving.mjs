import {
  adminAuthorization,
  registryRequest,
  validateRegistryOrigin,
} from "./registry-http.mjs";
import { openRegistryCli } from "../support/registry-cli.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";

const config = JSON.parse(await readFile("/config/bootstrap.json", "utf8"));
validateRegistryOrigin(config.issuer);
const source = JSON.parse(await readFile("/config/outbound-pds1.json", "utf8"));
const host = source.pds.find((item) => item.id === "pds1");
const auth = adminAuthorization(config.adminPassword);
const hostId = "pds-serving";
const hostPath = `/admin/pds-registry/hosts/${hostId}`;
const request = async (node, path, body, authorization = auth) => {
  const response = await registryRequest(config.issuer, path, {
    method: body ? "POST" : "GET",
    headers: {
      "x-bootstrap-node": node,
      ...(authorization ? { authorization } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(5000),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  return { status: response.status, body: data };
};
const cli = await openRegistryCli({
  issuer: config.issuer,
  adminPassword: config.adminPassword,
});
try {
  if (process.argv[2] === "activate") {
    const writer = new pg.Client({
      connectionString: process.env.REGISTRY_TEST_DATABASE_URL,
    });
    await writer.connect();
    try {
      await writer.query("BEGIN");
      await writer.query(
        "SELECT pg_advisory_xact_lock(727014682, hashtext(coalesce(current_schema(), '')))",
      );
      const started = performance.now();
      assert.equal((await request("bootstrap-a", "/_readyz")).status, 200);
      assert.ok(performance.now() - started < 1500);
    } finally {
      await writer.query("ROLLBACK");
      await writer.end();
    }
    assert.equal(
      (
        await request("bootstrap-a", "/admin/pds-registry/activate", {
          expectedGeneration: 1,
          commandKey: "empty",
        })
      ).status,
      409,
    );
    const inbound = randomBytes(32).toString("base64url");
    const staged = await request("bootstrap-a", "/admin/pds-registry/hosts", {
      host: {
        hostId,
        serviceDid: host.did,
        publicUrl: host.url,
        internalUrl: host.url,
        order: 1,
      },
      credentials: {
        outboundPassword: host.adminPassword,
        inboundToken: inbound,
      },
      expectedRevision: 0,
      idempotencyKey: "stage",
    });
    assert.equal(staged.status, 200);
    const checked = await request("bootstrap-a", `${hostPath}/check`, {
      expectedRevision: 1,
    });
    assert.equal(checked.status, 200);
    assert.equal(checked.body.outbound.last.reason, "ok");
    const attested = await request("bootstrap-a", `${hostPath}/attest`, {
      revision: 1,
      receiptId: checked.body.outbound.last.receiptId,
      idempotencyKey: "attest",
      emptyStock: true,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    });
    assert.equal(attested.status, 200);
    assert.equal(
      (
        await request("bootstrap-a", `${hostPath}/associate`, {
          revision: 1,
          attestationId: attested.body.attestationId,
          idempotencyKey: "associate",
        })
      ).status,
      200,
    );
    const input = { expectedGeneration: 1, commandKey: "activate" };
    assert.equal(
      (
        await request(
          "bootstrap-a",
          "/admin/pds-registry/activate",
          input,
          adminAuthorization(inbound),
        )
      ).status,
      401,
    );
    const activated = await cli.run("activate", { body: input });
    assert.deepEqual(activated, {
      phase: "registry-serving",
      generation: 2,
    });
    for (const node of ["bootstrap-a", "bootstrap-b"]) {
      assert.equal(
        (await request(node, "/_health")).body.role,
        "registry-bootstrap",
      );
      assert.equal((await request(node, "/_readyz")).status, 503);
      assert.equal((await request(node, "/login")).status, 404);
    }
    console.log(
      "activation: stock outbound check, explicit CLI activation and old-node isolation passed",
    );
  } else if (process.argv[2] === "verify") {
    for (const node of ["bootstrap-a", "bootstrap-b"]) {
      assert.equal((await request(node, "/_health")).body.role, "entryway");
      assert.equal((await request(node, "/_readyz")).status, 200);
      assert.equal((await request(node, "/login")).status, 200);
      const metadata = await request(
        node,
        "/.well-known/oauth-authorization-server",
      );
      assert.equal(metadata.status, 200);
      assert.deepEqual(metadata.body.protected_resources, [
        new URL(host.url).origin,
      ]);
      assert.deepEqual(
        (await request(node, "/admin/pds-registry/phase")).body,
        { phase: "registry-serving", generation: 2 },
      );
    }
    assert.equal(
      (
        await request(
          "bootstrap-b",
          `${hostPath}/lifecycle`,
          {
            command: "enable",
            revision: 1,
            expectedLifecycleVersion: 0,
            commandKey: "enable",
          },
          "",
        )
      ).status,
      401,
    );
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const status = await request("bootstrap-a", hostPath);
      if (status.body.health?.state === "healthy" && status.body.health?.fresh)
        break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const enabled = await cli.run("lifecycle", {
      host: hostId,
      body: {
        command: "enable",
        revision: 1,
        expectedLifecycleVersion: 0,
        commandKey: "enable",
      },
    });
    assert.equal(enabled.lifecycle, "enabled");
    console.log(
      "serving: two restarted nodes, discovery and global-only XRPC enable passed",
    );
  } else throw new Error("InvalidTestPhase");
} finally {
  await cli.close();
}
