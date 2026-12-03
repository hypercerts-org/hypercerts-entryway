import { test } from "@playwright/test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { cidForCbor } from "@atproto/common";
import * as plc from "@did-plc/lib";
import { httpsOrigin } from "../atmosphere/project-incoming-access.mjs";
import {
  call,
  errorName,
  json,
  pixel,
  snapshotPublicRepo,
} from "../support/helpers/incoming-journey.mjs";
import { waitForMailpitCode } from "../support/helpers/mailpit.mjs";
import {
  managedSourceForDid,
  outgoingGoatSandbox,
  stockGoatFailure,
} from "../support/helpers/outgoing-goat.mjs";

const execFileAsync = promisify(execFile);

async function checked(stage, perform) {
  try {
    const result = await perform();
    console.log(`outgoing-goat stage=${stage} status=passed`);
    return result;
  } catch {
    // Never print assertion diffs, browser failures, fetch causes or CLI errors.
    throw new Error(`outgoing-goat stage=${stage} status=failed`);
  }
}

function responseBody(response) {
  assert.equal(response.status, 200);
  return json(response);
}

function login(origin, did, password) {
  return call(origin, "com.atproto.server.createSession", {
    body: { identifier: did, password },
  });
}

function post(text) {
  return {
    $type: "app.bsky.feed.post",
    text,
    createdAt: new Date().toISOString(),
  };
}

function write(origin, did, token, rkey, value) {
  return call(origin, "com.atproto.repo.putRecord", {
    token,
    body: { repo: did, collection: value.$type, rkey, record: value },
  });
}

function recordReceipt(did, rkey, value, response) {
  const { uri, cid } = responseBody(response);
  assert.equal(uri, `at://${did}/${value.$type}/${rkey}`);
  assert.ok(typeof cid === "string" && cid.length > 0);
  return { uri, cid, value };
}

async function repoStatus(origin, did) {
  const response = await call(origin, "com.atproto.sync.getRepoStatus", {
    params: { did },
  });
  if (response.status !== 200) {
    if (response.status === 400 && errorName(response) === "RepoNotFound")
      return "not-found";
    return `http-${response.status}`;
  }
  const report = json(response);
  assert.equal(report.did, did);
  if (report.active === true) return "active";
  if (report.active === false && report.status === "deactivated")
    return "deactivated";
  return "not-active";
}

async function readPlc(origin, did, suffix = "") {
  const response = await fetch(new URL(`/${did}${suffix}`, origin), {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function observeDeparture({
  readIdentity,
  initial,
  initialCid,
  managedSource,
  independentDestination,
  did,
}) {
  const [head, document, source, destination] = await Promise.allSettled([
    (async () => {
      const operation = await readIdentity("/log/last");
      const cid = String(await cidForCbor(operation));
      let relation = cid === initialCid ? "unchanged" : "changed";
      if (operation.prev === initialCid) {
        await plc.assureValidSig(initial.rotationKeys, operation);
        relation = "signed-successor";
      }
      return { operation, cid, relation };
    })(),
    readIdentity(),
    repoStatus(managedSource.origin, did),
    repoStatus(independentDestination.origin, did),
  ]);
  const doc = document.status === "fulfilled" ? document.value : null;
  const matchingHost = (origin) =>
    doc?.id === did &&
    doc.service?.some(
      ({ id, type, serviceEndpoint }) =>
        (id === "#atproto_pds" || id === `${did}#atproto_pds`) &&
        type === "AtprotoPersonalDataServer" &&
        (serviceEndpoint === origin || serviceEndpoint === `${origin}/`),
    );
  const host = matchingHost(managedSource.origin)
    ? "source"
    : matchingHost(independentDestination.origin)
      ? "destination"
      : "unresolved";
  const headState = head.status === "fulfilled" ? head.value : null;
  const sourceStatus =
    source.status === "fulfilled" ? source.value : "unavailable";
  const destinationStatus =
    destination.status === "fulfilled" ? destination.value : "unavailable";
  console.log(
    `outgoing-goat observation=public head=${headState?.relation ?? "unavailable"} head-cid=${headState?.cid ?? "unavailable"} previous-cid=${initialCid} did-host=${host} source=${sourceStatus} destination=${destinationStatus}`,
  );
  return { doc, host, headState, sourceStatus, destinationStatus };
}

// Refusals are authentication/account-state results, not arbitrary non-2xx
// such as a missing route, rate-limiting or server failure.
function isAuthRefusal(response) {
  return (
    [400, 401, 403].includes(response.status) &&
    [
      "AccountDeactivated",
      "AccountUnavailable",
      "AuthRequired",
      "AuthenticationRequired",
      "ExpiredToken",
      "Forbidden",
      "InvalidToken",
    ].includes(errorName(response))
  );
}

function observeOldSession(kind, response, did, sourceEmail) {
  if (response.status === 200) {
    const session = json(response);
    console.log(
      `outgoing-goat observation=old-source-${kind} http=200 state=${session.active === false ? "inactive" : "not-inactive"}`,
    );
    assert.ok(
      session.did === did &&
        session.email === sourceEmail &&
        session.active === false,
    );
    if (kind !== "existing-access")
      assert.ok(session.accessJwt && session.refreshJwt);
    return session;
  }
  const refused = isAuthRefusal(response);
  console.log(
    `outgoing-goat observation=old-source-${kind} http=${response.status} state=${refused ? "denied" : "unexpected"}`,
  );
  assert.ok(refused);
  return null;
}

test("stock goat moves a populated managed account to the independent PDS", async () => {
  test.setTimeout(540_000);
  const { access, config, managed, independentDestination } = await checked(
    "sandbox-access",
    () => {
      const access = JSON.parse(
        readFileSync(process.env.OUTGOING_GOAT_ACCESS_PATH, "utf8"),
      );
      const config = JSON.parse(
        readFileSync(process.env.SERVICE_CONFIG_PATH, "utf8"),
      );
      return {
        access,
        config,
        ...outgoingGoatSandbox(access, config, {
          project: process.env.OUTGOING_GOAT_PROJECT,
          mailpitUrl: process.env.MAILPIT_URL,
        }),
      };
    },
  );
  const sourcePassword = `Outward-source-${randomUUID()}!`;
  const destinationPassword = `Outward-destination-${randomUUID()}!`;
  const destinationEmail = `outward-destination-${randomUUID()}@example.test`;
  const identity = await checked(
    "managed-browser-signup-and-account-password",
    async () => {
      const { createAccount } =
        await import("../support/helpers/browser-oauth.mjs");
      // Keep browser calls out of Playwright report steps; errors may contain a
      // rendered mailbox/OTP or credentials. Use the configured sandbox CA.
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage();
        const identity = await createAccount(page, "outward-source");
        await page.getByRole("link", { name: "Set account password" }).click();
        const form = page.locator('form[action="/account/password-set"]');
        await form
          .getByLabel("New account password")
          .evaluate((input, value) => {
            input.value = value;
          }, sourcePassword);
        const [submitted] = await Promise.all([
          page.waitForResponse(
            (candidate) =>
              candidate.url() ===
                new URL("/account/password-set", config.issuer).href &&
              candidate.request().method() === "POST",
          ),
          form.getByRole("button").click(),
        ]);
        assert.equal(submitted.status(), 200);
        await page
          .getByRole("heading", { name: "Account password updated" })
          .waitFor();
        return identity;
      } finally {
        await browser.close();
      }
    },
  );
  const { did, email: sourceEmail, handle: sourceHandle } = identity;
  const readIdentity = (suffix) => readPlc(access.plcUrl, did, suffix);
  const { managedSource, destinationHandle, initial, initialCid } =
    await checked("public-source-and-destination-identity", async () => {
      assert.ok(/^did:plc:[a-z2-7]{24}$/.test(did));
      assert.ok(
        sourceEmail !== destinationEmail &&
          sourcePassword !== destinationPassword,
      );
      const [doc, initial] = await Promise.all([
        readIdentity(),
        readIdentity("/log/last"),
      ]);
      const managedSource = managedSourceForDid(managed, doc, did);
      assert.ok(doc.alsoKnownAs.includes(`at://${sourceHandle}`));
      assert.equal(initial.type, "plc_operation");
      assert.equal(
        httpsOrigin(initial.services.atproto_pds.endpoint),
        managedSource.origin,
      );
      assert.ok(initial.rotationKeys.includes(config.plcRotationKeyDid));
      assert.ok(initial.rotationKeys.includes(config.plcRecoveryKeyDid));
      const describe = async ({ origin, did }) => {
        const details = responseBody(
          await call(origin, "com.atproto.server.describeServer"),
        );
        assert.equal(details.did, did);
        return details;
      };
      const [, destination] = await Promise.all([
        describe(managedSource),
        describe(independentDestination),
      ]);
      // This pinned standalone PDS is open. Do not reach for its admin secret or
      // bypass admission if the owned profile changes.
      assert.notEqual(destination.inviteCodeRequired, true);
      const domain = destination.availableUserDomains?.find(
        (value) =>
          value === `.${new URL(independentDestination.origin).hostname}`,
      );
      assert.ok(domain);
      // The 18-character bound is the destination PDS's own rule, not the
      // atproto limit: ensureHandleServiceConstraints refuses a leading label
      // over 18 characters as InvalidHandle ("Handle too long"), and the first
      // recorded stock run failed destination-create on a 24-character
      // `outward-` label for exactly that reason. With the 19-character
      // `.pds3.atmosbox.test` suffix the full handle stays far below the
      // 253-character atproto limit, so this service cap is what binds; the
      // asserts pin the `out-` + 14-hex construction (always exactly 18) so a
      // longer or malformed label fails here, not at the live stage.
      const destinationLabel = `out-${randomUUID().replaceAll("-", "").slice(0, 14)}`;
      assert.ok(destinationLabel.length <= 18);
      assert.match(destinationLabel, /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
      const destinationHandle = `${destinationLabel}${domain}`;
      assert.ok(destinationHandle !== sourceHandle);
      console.log(
        `outgoing-goat identity=source origin=${managedSource.origin} service-did=${managedSource.did}`,
      );
      console.log(
        `outgoing-goat identity=destination origin=${independentDestination.origin} service-did=${independentDestination.did}`,
      );
      return {
        managedSource,
        destinationHandle,
        initial,
        initialCid: String(await cidForCbor(initial)),
      };
    });
  const { origin: source } = managedSource;
  const { origin: destination } = independentDestination;
  const { sourceSession, inventory } = await checked(
    "seed-and-verify-public-source-inventory",
    async () => {
      const sourceSession = responseBody(
        await login(source, did, sourcePassword),
      );
      assert.ok(
        sourceSession.did === did &&
          sourceSession.email === sourceEmail &&
          sourceSession.active === true,
      );
      assert.ok(sourceSession.accessJwt && sourceSession.refreshJwt);
      assert.equal(await repoStatus(source, did), "active");
      const token = sourceSession.accessJwt;
      const { blob } = responseBody(
        await call(source, "com.atproto.repo.uploadBlob", {
          token,
          bytes: pixel,
          type: "image/png",
        }),
      );
      assert.ok(blob.mimeType === "image/png" && blob.size === pixel.length);
      assert.ok(
        typeof blob.ref.$link === "string" && blob.ref.$link.length > 0,
      );
      const profile = {
        $type: "app.bsky.actor.profile",
        displayName: "Outward migration",
        avatar: blob,
      };
      const second = post("Independent seed record");
      const records = [];
      for (const [rkey, value] of [
        ["self", profile],
        ["3mznesxxhic2e", second],
      ])
        records.push(
          recordReceipt(
            did,
            rkey,
            value,
            await write(source, did, token, rkey, value),
          ),
        );
      const inventory = {
        records,
        blobs: [{ cid: blob.ref.$link, bytes: pixel }],
      };
      assert.deepEqual(await snapshotPublicRepo(source, did), inventory);
      return { sourceSession, inventory };
    },
  );

  // Only this process's private session/config/cache and CA reach goat. No
  // user environment (including proxies, debug flags, tokens or .env) is passed.
  const home = await checked("stock-client-private-home", () =>
    mkdtempSync(join(tmpdir(), "goat-stock-")),
  );
  const goat = (args, env) =>
    execFileAsync("/usr/local/bin/goat-stock", args, {
      cwd: home,
      env: {
        HOME: home,
        XDG_STATE_HOME: join(home, "state"),
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_CACHE_HOME: join(home, "cache"),
        XDG_DATA_HOME: join(home, "data"),
        SSL_CERT_FILE: "/ca/root.crt",
        ATP_PLC_HOST: access.plcUrl,
        ...env,
      },
      timeout: 240_000,
      // Room for a verbose run: a buffer overrun would instead surface as a
      // spawn error classified exit=unavailable stage=unclassified, masking
      // the real stage below.
      maxBuffer: 16 * 1024 * 1024,
    });
  let failure;
  try {
    await checked("stock-client-source-login", async () => {
      try {
        await goat(
          ["account", "login", "--pds-host", source, "--username", did],
          { GOAT_PASSWORD: sourcePassword },
        );
      } catch (error) {
        console.log(
          `outgoing-goat command=login exit=${stockGoatFailure(error).exit}`,
        );
        throw error;
      }
      console.log("outgoing-goat command=login exit=0");
    });
    const confirmation = await checked(
      "fresh-source-plc-confirmation",
      async () => {
        const since = Date.now();
        assert.equal(
          (
            await call(
              source,
              "com.atproto.identity.requestPlcOperationSignature",
              { token: sourceSession.accessJwt },
            )
          ).status,
          200,
        );
        const { code } = await waitForMailpitCode({
          recipient: sourceEmail,
          since,
          baseUrl: access.mailpitUrl,
        });
        return code;
      },
    );
    try {
      await goat(
        [
          "account",
          "migrate",
          "--pds-host",
          destination,
          "--new-handle",
          destinationHandle,
          "--new-email",
          destinationEmail,
        ],
        {
          NEW_ACCOUNT_PASSWORD: destinationPassword,
          PLC_SIGN_TOKEN: confirmation,
        },
      );
    } catch (error) {
      failure = stockGoatFailure(error);
    }
    console.log(
      `outgoing-goat command=migrate exit=${failure?.exit ?? 0} reported-stage=${failure?.stage ?? "completed"}`,
    );
  } finally {
    await checked("stock-client-private-home-cleanup", () =>
      rmSync(home, { recursive: true, force: true }),
    );
  }

  const observations = await checked("public-cutover-observations", () =>
    observeDeparture({
      readIdentity,
      initial,
      initialCid,
      managedSource,
      independentDestination,
      did,
    }),
  );
  // Never rerun or finish the move for goat after an ambiguous side effect.
  await checked("stock-client-migration-exit", () => assert.ok(!failure));
  await checked("public-destination-activation", () =>
    assert.equal(observations.destinationStatus, "active"),
  );
  await checked("public-source-deactivation", () =>
    assert.equal(observations.sourceStatus, "deactivated"),
  );
  const destinationSession = await checked(
    "destination-credential-control",
    async () => {
      assert.ok(isAuthRefusal(await login(destination, did, sourcePassword)));
      const session = responseBody(
        await login(destination, did, destinationPassword),
      );
      assert.ok(
        session.did === did &&
          session.active === true &&
          session.email === destinationEmail &&
          session.handle === destinationHandle,
      );
      assert.ok(session.accessJwt);
      return session;
    },
  );
  const recommended = await checked("published-plc-custody", async () => {
    const settings = responseBody(
      await call(
        destination,
        "com.atproto.identity.getRecommendedDidCredentials",
        { token: destinationSession.accessJwt },
      ),
    );
    const { headState, doc, host } = observations;
    assert.equal(host, "destination");
    assert.ok(doc.alsoKnownAs.includes(`at://${destinationHandle}`));
    assert.equal(headState.relation, "signed-successor");
    const { operation: head, cid } = headState;
    assert.equal(head.type, "plc_operation");
    assert.deepEqual(head.rotationKeys, settings.rotationKeys);
    assert.ok(
      !head.rotationKeys.some((key) => initial.rotationKeys.includes(key)),
    );
    assert.deepEqual(head.verificationMethods, settings.verificationMethods);
    assert.notEqual(
      head.verificationMethods.atproto,
      initial.verificationMethods.atproto,
    );
    assert.deepEqual(head.alsoKnownAs, settings.alsoKnownAs);
    assert.ok(head.alsoKnownAs.includes(`at://${destinationHandle}`));
    assert.deepEqual(head.services, settings.services);
    assert.equal(httpsOrigin(head.services.atproto_pds.endpoint), destination);
    const audit = (await readIdentity("/log/audit")).filter(
      (entry) => entry.nullified === false,
    );
    assert.deepEqual(
      audit.slice(-2).map((entry) => entry.cid),
      [initialCid, cid],
    );
    const published = audit.at(-1);
    assert.equal(published.did, did);
    assert.deepEqual(published.operation, head);
    return settings;
  });
  await checked("destination-inventory-and-new-write", async () => {
    assert.deepEqual(await snapshotPublicRepo(destination, did), inventory);
    const rkey = "3mznesxxhic2f";
    const value = post("New authenticated write at destination");
    const receipt = recordReceipt(
      did,
      rkey,
      value,
      await write(destination, did, destinationSession.accessJwt, rkey, value),
    );
    assert.deepEqual(await snapshotPublicRepo(destination, did), {
      records: [...inventory.records, receipt],
      blobs: inventory.blobs,
    });
  });
  await checked("old-source-credentials-and-signing-refusal", async () => {
    observeOldSession(
      "existing-access",
      await call(source, "com.atproto.server.getSession", {
        token: sourceSession.accessJwt,
      }),
      did,
      sourceEmail,
    );
    const fresh = observeOldSession(
      "password-login",
      await login(source, did, sourcePassword),
      did,
      sourceEmail,
    );
    const refreshed = observeOldSession(
      "refresh",
      await call(source, "com.atproto.server.refreshSession", {
        token: sourceSession.refreshJwt,
      }),
      did,
      sourceEmail,
    );
    for (const [kind, token] of [
      ["existing", sourceSession.accessJwt],
      ["password-login", fresh?.accessJwt],
      ["refresh", refreshed?.accessJwt],
    ]) {
      if (!token) continue;
      const attempt = await write(
        source,
        did,
        token,
        "3mznesxxhic2g",
        post("Old source must not be writable"),
      );
      console.log(
        `outgoing-goat observation=old-source-write credential=${kind} http=${attempt.status}`,
      );
      assert.ok(isAuthRefusal(attempt));
    }
    const refused = await call(
      source,
      "com.atproto.identity.signPlcOperation",
      {
        token:
          fresh?.accessJwt ?? refreshed?.accessJwt ?? sourceSession.accessJwt,
        body: { ...recommended, token: "deliberately-not-a-proof" },
      },
    );
    const authorityRefusal =
      refused.status === 400 && errorName(refused) === "InvalidPlcOperation";
    console.log(
      `outgoing-goat observation=old-source-sign http=${refused.status} boundary=${authorityRefusal ? "authority" : "authentication"}`,
    );
    // Refusal at either boundary passes: an authority refusal from any
    // retained credential, or an authentication/deactivation refusal even
    // when a session still answers 200 with active:false.
    assert.ok(authorityRefusal || isAuthRefusal(refused));
  });
});
