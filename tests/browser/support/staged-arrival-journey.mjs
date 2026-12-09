import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { Secp256k1Keypair } from "@atproto/crypto";
import {
  call,
  createSourceAccount,
  expectDestinationServes,
  json,
  ok,
} from "../../support/helpers/incoming-journey.mjs";
import {
  creationMethod,
  incomingCall,
  inviteFields,
  plcAudit,
  prepareIncoming,
  refreshAtEntryway,
  serviceAuth,
  signAtSource,
} from "../../support/helpers/incoming-failures.mjs";
import { createSession } from "../../support/helpers/registry-gates.mjs";

/**
 * Create a source account, prepare a staged arrival on the configured Entryway,
 * claim it with `createAccount` (`active: false`), and import its repository
 * while stopping before PLC cutover.
 */
export async function claimStagedArrival(browser, config, access, label) {
  const unique = randomUUID().replaceAll("-", "").slice(0, 14);
  const arrival = {
    sourceEmail: `${label}-source-${unique}@example.com`,
    destinationEmail: `${label}-arrival-${unique}@example.com`,
    destinationHandle: `d${unique}${config.handleDomains[0]}`,
    password: `Arrive-${randomUUID()}-${randomUUID()}`,
  };
  const created = await createSourceAccount(access, {
    unique,
    email: arrival.sourceEmail,
    password: randomUUID(),
    displayName: `Staged ${label}`,
    shape: "blob-free",
  });
  expect(created.inventory.blobs).toEqual([]);
  arrival.source = created.source;
  arrival.records = created.inventory.records;

  const context = await browser.newContext();
  try {
    arrival.prepared = await prepareIncoming(await context.newPage(), config, {
      did: arrival.source.did,
      handle: arrival.destinationHandle,
      email: arrival.destinationEmail,
    });
  } finally {
    await context.close();
  }
  expect(arrival.prepared.migrationMode).toBe("staged");
  expect(arrival.prepared.handoff).toBeUndefined();

  arrival.recoveryKey = (await Secp256k1Keypair.create()).did();
  const claimed = await incomingCall(config, creationMethod, {
    jwt: await serviceAuth(access, config, arrival.source, creationMethod),
    code: arrival.prepared.arrivalCode,
    body: {
      did: arrival.source.did,
      handle: arrival.destinationHandle,
      password: arrival.password,
      recoveryKey: arrival.recoveryKey,
      ...(await inviteFields(config)),
    },
  });
  expect({ status: claimed.status, error: claimed.error }).toEqual({
    status: 200,
    error: null,
  });
  expect(claimed.body.did).toBe(arrival.source.did);
  expect(claimed.body.active).toBe(false);
  arrival.refreshJwt = claimed.body.refreshJwt;

  const endpoint = arrival.prepared.destinationEndpoint;
  const exported = await call(access.sourceUrl, "com.atproto.sync.getRepo", {
    params: { did: arrival.source.did },
  });
  expect(exported.status, "source export status").toBe(200);
  ok(
    await call(endpoint, "com.atproto.repo.importRepo", {
      token: claimed.body.accessJwt,
      bytes: exported.content,
      type: "application/vnd.ipld.car",
    }),
    "destination import",
  );
  const status = json(
    await call(endpoint, "com.atproto.server.checkAccountStatus", {
      token: claimed.body.accessJwt,
    }),
  );
  expect(status.activated).toBe(false);
  expect((await plcAudit(access, arrival.source.did)).at(-1).cid).toBe(
    arrival.prepared.expectedPlcHead,
  );
  return arrival;
}

/**
 * Resume a claimed staged arrival under its saved contract (session refresh,
 * PLC cutover built on the saved head, activation, and source deactivation).
 */
export async function finishStagedArrival(config, access, arrival) {
  const {
    source,
    prepared,
    sourceEmail,
    destinationHandle,
    password,
    recoveryKey,
    records,
  } = arrival;
  const endpoint = prepared.destinationEndpoint;
  const refreshed = await refreshAtEntryway(config, arrival.refreshJwt);
  expect(refreshed.status).toBe(200);
  const token = refreshed.body.accessJwt;
  expect(
    json(
      await call(endpoint, "com.atproto.server.checkAccountStatus", { token }),
    ).activated,
  ).toBe(false);

  const history = await plcAudit(access, source.did);
  expect(history.at(-1).cid).toBe(prepared.expectedPlcHead);
  const recommended = json(
    await call(endpoint, "com.atproto.identity.getRecommendedDidCredentials", {
      token,
    }),
  );
  expect(recommended.services.atproto_pds.endpoint).toBe(endpoint);
  const sourceIdentity = history.at(-1).operation;
  const primaryHandle = sourceIdentity.alsoKnownAs.findIndex((alias) =>
    alias.startsWith("at://"),
  );
  // The staged move names the destination's reserved KEM key, never the source's.
  const { atproto_kem: sourceKemKey, ...retainedMethods } =
    sourceIdentity.verificationMethods;
  const destinationKemKey = recommended.verificationMethods.atproto_kem;
  if (destinationKemKey) {
    expect(destinationKemKey).toMatch(/^did:key:/);
    expect(destinationKemKey).not.toBe(sourceKemKey);
  }
  const rotationKeys = [recoveryKey, ...prepared.approvedRotationKeys];
  const operation = await signAtSource(access, {
    source,
    sourceEmail,
    fields: {
      ...recommended,
      alsoKnownAs: [
        `at://${destinationHandle}`,
        ...sourceIdentity.alsoKnownAs.filter(
          (_, index) => index !== primaryHandle,
        ),
      ],
      verificationMethods: {
        ...retainedMethods,
        atproto: recommended.verificationMethods.atproto,
        ...(destinationKemKey ? { atproto_kem: destinationKemKey } : {}),
      },
      services: { ...sourceIdentity.services, ...recommended.services },
      rotationKeys,
    },
  });
  expect(operation.prev).toBe(prepared.expectedPlcHead);
  ok(
    await call(endpoint, "com.atproto.identity.submitPlcOperation", {
      token,
      body: { operation },
    }),
    "destination submitPlcOperation",
  );
  ok(
    await call(endpoint, "com.atproto.server.activateAccount", { token }),
    "destination activateAccount",
  );
  expect(
    json(
      await call(endpoint, "com.atproto.server.checkAccountStatus", { token }),
    ).activated,
  ).toBe(true);
  await expectDestinationServes(access, {
    endpoint,
    did: source.did,
    inventory: { records, blobs: [] },
    handle: destinationHandle,
  });
  const session = await createSession(config, {
    handle: destinationHandle,
    password,
  });
  expect({ status: session.status, did: session.did }).toEqual({
    status: 200,
    did: source.did,
  });
  ok(
    await call(access.sourceUrl, "com.atproto.server.deactivateAccount", {
      token: source.accessJwt,
      body: {},
    }),
    "source deactivation",
  );
}
