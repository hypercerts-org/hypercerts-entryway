import { test, expect } from "@playwright/test";
import { access, writeFile } from "node:fs/promises";
import { openSandboxDatabase } from "../support/sandbox-registry.mjs";
import { loadConfig } from "../../dist/src/config.mjs";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";
import { createAccount } from "../support/helpers/browser-oauth.mjs";
import { nodeRouting } from "../support/helpers/incoming-nodes.mjs";
import {
  assertOAuthSubjectAndWrite,
  beginAuthorization,
  chooserRow,
  consentForm,
  finishConsent,
  requestVisibleCode,
  verifyVisibleCode,
} from "./support/oauth-client.mjs";
import { refresh, write } from "./support/dpop-session.mjs";

// Process configuration (database selection) plus the fixture sandbox hosts.
const config = {
  ...(await loadConfig()),
  pds: (await readSandboxConfig()).pds,
};
const names = ["entryway", "entryway-replica"];
const nodes = nodeRouting(config.issuer, names);

async function waitMarker(name, bound = 30_000) {
  const deadline = Date.now() + bound;
  while (Date.now() < deadline) {
    try {
      await access(`/app/artifacts/${name}`);
      return;
    } catch {
      // The controller answers within its bounded deadline.
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw Error(`Missing rolling-restart controller marker: ${name}`);
}
async function marker(name, value = { status: "ready" }) {
  await writeFile(`/app/artifacts/${name}`, JSON.stringify(value));
}
// Instance ID and configuration digest of one node; the credentials and the
// response body never leave this function.
async function fingerprintOf(role) {
  const response = await fetch(`${config.issuer}/_ready`, {
    headers: {
      "x-profile-node": names[role],
      authorization: `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
  expect(response.status, `/_ready on ${names[role]}`).toBe(200);
  const body = await response.json();
  return {
    instanceId: body.instance.instanceId,
    digest: body.fingerprint.digest,
  };
}
async function restart(label) {
  await marker(`rolling-restart-${label}-requested.json`);
  await waitMarker(`rolling-restart-${label}-done.json`, 240_000);
  await nodes.load();
}

test("sign-in, authorization and refresh survive a staggered restart of both nodes", async ({
  page,
  browser,
}) => {
  test.setTimeout(600_000);
  await nodes.load();
  const db = await openSandboxDatabase(config.database);
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const visitor = await context.newPage();
  try {
    // 1. Both nodes, before any restart.
    const [startA, startB] = [await fingerprintOf(0), await fingerprintOf(1)];
    expect(startA.digest).toBe(startB.digest);
    const before = { a: startA.instanceId, b: startB.instanceId };
    const digest = startA.digest;

    // 2. Account.
    let identity;
    await nodes.stage(
      "sign up",
      0,
      "new account",
      async () => {
        identity = await createAccount(page, "rolling");
      },
      { page },
    );

    // 3. A session to refresh.
    await beginAuthorization(page, {
      client: "secondary",
      identifier: config.issuer,
      prompt: "consent",
    });
    // This browser remembers the account, so the picker comes before consent.
    await chooserRow(page, identity.did).click();
    await finishConsent(page, identity.did);
    const session = await db.get("client:secondary:sessions", identity.did);

    // 4. An authorization left waiting.
    await beginAuthorization(page, {
      client: "primary",
      identifier: config.issuer,
      prompt: "consent",
    });
    await chooserRow(page, identity.did).click();
    await expect(consentForm(page, identity.did)).toBeVisible();
    const opened = Date.now();

    // 5. A sign-in code left unused.
    let code;
    await nodes.stage(
      "request code",
      0,
      identity.did,
      async () => {
        await visitor.goto(`${config.issuer}/login`);
        code = await requestVisibleCode(visitor, identity.email);
      },
      { page: visitor },
    );

    // 6. First restart: node A.
    await restart("first");
    const afterFirstA = await fingerprintOf(0);
    const afterFirstB = await fingerprintOf(1);
    expect(afterFirstA.instanceId).not.toBe(before.a);
    expect(afterFirstB.instanceId).toBe(before.b);
    expect(afterFirstA.digest).toBe(digest);
    expect(afterFirstB.digest).toBe(digest);

    // 7. The code, on the node that did not issue it.
    await nodes.stage(
      "verify code",
      1,
      identity.did,
      async () => {
        await verifyVisibleCode(visitor, code.code);
        await expect(
          visitor.getByRole("heading", { name: "Home" }),
        ).toBeVisible();
        await expect(visitor.getByTestId("account-did")).toHaveText(
          identity.did,
        );
      },
      { page: visitor },
    );

    // 8. Refresh on the replacement. The spent token is replayed last.
    const spent = structuredClone(session);
    await nodes.stage("refresh on replaced node", 0, identity.did, async () => {
      const { response, body } = await refresh({
        config,
        nodes,
        db,
        client: "secondary",
        session,
        role: 0,
      });
      expect(response.status).toBe(200);
      expect(body.sub).toBe(identity.did);
      session.tokenSet = body;
    });

    // 9. Second restart: node B.
    await restart("second");
    const afterSecondA = await fingerprintOf(0);
    const afterSecondB = await fingerprintOf(1);
    expect(afterSecondB.instanceId).not.toBe(before.b);
    expect(afterSecondA.instanceId).toBe(afterFirstA.instanceId);
    expect(
      new Set([
        before.a,
        before.b,
        afterSecondA.instanceId,
        afterSecondB.instanceId,
      ]).size,
    ).toBe(4);
    expect(afterSecondA.digest).toBe(digest);
    expect(afterSecondB.digest).toBe(digest);

    // 10. The waiting authorization, after both processes were replaced.
    expect(Date.now() - opened).toBeLessThan(240_000);
    await nodes.stage(
      "approve",
      1,
      identity.did,
      async () => {
        await consentForm(page, identity.did)
          .getByRole("button", { name: "Authorize", exact: true })
          .click();
      },
      { page },
    );
    await expect(page.getByTestId("signed-in-did")).toHaveText(identity.did);
    await assertOAuthSubjectAndWrite(
      page,
      { did: identity.did, pdsId: config.pds[0].id },
      { text: "after rolling restart" },
    );

    // 11. Refresh on the second replacement.
    await nodes.stage("refresh after both", 1, identity.did, async () => {
      const { response, body } = await refresh({
        config,
        nodes,
        db,
        client: "secondary",
        session,
        role: 1,
      });
      expect(response.status).toBe(200);
      session.tokenSet = body;
      const written = await write({
        config,
        session,
        did: identity.did,
        token: body.access_token,
        label: "after rolling restart",
      });
      expect(written.status).toBe(200);
    });

    // 12. The visitor's session, created by a process that is gone.
    await nodes.stage(
      "session survives",
      0,
      identity.did,
      async () => {
        await visitor.goto(`${config.issuer}/account`);
        await expect(visitor.getByTestId("account-did")).toHaveText(
          identity.did,
        );
      },
      { page: visitor },
    );

    // 13. The spent token, last: the provider revokes the whole session.
    await nodes.stage("replay", 0, identity.did, async () => {
      const { response, body } = await refresh({
        config,
        nodes,
        db,
        client: "secondary",
        session: spent,
        role: 0,
      });
      expect(response.status).toBe(400);
      expect(body.error).toBe("invalid_grant");
    });
    await nodes.stage("family revoked", 1, identity.did, async () => {
      const { response, body } = await refresh({
        config,
        nodes,
        db,
        client: "secondary",
        session,
        role: 1,
      });
      expect(response.status).toBe(400);
      expect(body.error).toBe("invalid_grant");
    });

    // 14. Instance IDs, node names, stage names and paths only.
    await writeFile(
      "/app/artifacts/rolling-restart-report.json",
      JSON.stringify({
        initial: [before.a, before.b],
        restarts: [
          {
            node: names[0],
            replaced: before.a,
            replacement: afterFirstA.instanceId,
          },
          {
            node: names[1],
            replaced: before.b,
            replacement: afterSecondB.instanceId,
          },
        ],
        digest,
        stages: nodes.report().stages,
      }),
    );
  } finally {
    await context.close();
    await db.close();
  }
});
