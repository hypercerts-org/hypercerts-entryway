import { registryAccountResources } from "../support/registry-fixture.mjs";
import { createLegacy } from "../../dist/src/oauth/legacy-credentials.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import {
  did,
  fixture,
  hash,
  hosts,
  hotKey,
  otherDid,
  persistedVersion,
} from "../support/incoming-arrival-storage-fixture.mjs";

import { createArrivalAdmission } from "../../dist/src/database/arrival-admission.js";
import { composeIncomingArrival } from "../../dist/src/compose-incoming-arrival.mjs";
import { createInvites } from "../../dist/src/features/account-registration/invites.mjs";

async function admissionFixture(required = true, arrivalOverrides = {}) {
  const f = await fixture();
  const config = {
    inviteCodeRequired: required,
    jwtJwk: {
      ...generateKeyPairSync("ec", {
        namedCurve: "secp256k1",
      }).privateKey.export({ format: "jwk" }),
      alg: "ES256K",
    },
  };
  const accounts = {
    ...registryAccountResources(f.registryFixture.placement),
    storage: f.accounts,
    registryVerifier: f.registryFixture.seeded.verifier,
    get: (value) => f.accounts.get(value),
    assertArrivalHandle: async () => {},
    plcSigner: { publicKey: () => hotKey.did() },
  };
  const invites = await createInvites({ db: f.db, config, accounts });
  const admission = await composeIncomingArrival({
    db: f.db,
    arrivals: f.arrivals,
    config,
    accounts,
    legacy: await createLegacy({ db: f.db, config, accounts }),
    browserFlow: { checkCsrf() {}, loadBrowser() {} },
  });
  const prepared = await f.prepareUnclaimed(arrivalOverrides);
  // Creation admission needs the claim that handoff admission takes.
  const claimed = await f.arrivals.claimArrival(f.claim, prepared.version, {
    operationId: prepared.operationId,
    did,
  });
  const arrival = { ...prepared, version: claimed.version };
  const facts = {
    operationId: arrival.operationId,
    did,
    method: "com.atproto.server.createAccount",
    requestDigest: hash("d"),
    credentialIssuer: did,
    credentialJti: "creation-jti",
  };
  const proof = { codeHash: hash("a"), codeGeneration: 1 };
  const admit = (inviteCode, overrides = {}) =>
    admission.admitCreation(f.claim, arrival.version, {
      ownerUserId: "user-a",
      facts,
      proof,
      inviteCode,
      ...overrides,
    });
  return { ...f, invites, admission, facts, proof, admit };
}

for (const required of [true, false]) {
  test(`creation invitation policy (required: ${required}) and accepted retry`, async () => {
    const f = await admissionFixture(required);
    try {
      await assert.rejects(f.admit("invalid"), { error: "InvalidInviteCode" });
      assert.equal((await f.db.read("arrival_replay")).length, 0);
      if (required)
        await assert.rejects(f.admit(undefined), {
          error: "InvalidInviteCode",
        });
      else {
        await f.admit(undefined);
        assert.equal((await f.db.read("arrival_replay")).length, 1);
        return;
      }
      const { code } = await f.invites.createInviteCode({ useCount: 1 });
      await f.admit(code);
      await f.admit(undefined, {
        proof: { codeHash: "expired", codeGeneration: 0 },
      });
      assert.equal((await f.db.get("entryway:invites", code)).remaining, 0);
      assert.equal((await f.db.read("arrival_replay")).length, 1);
      assert.equal(await persistedVersion(f.db, "op-1"), 3);
      await assert.rejects(
        f.admit(code, { facts: { ...f.facts, requestDigest: hash("e") } }),
        { code: "OperationConflict" },
      );
    } finally {
      await f.db.close();
    }
  });
}

test("a bound code admits only an arrival for its host", async () => {
  for (const [host, admitted] of [
    [hosts[0], false],
    [hosts[1], true],
  ]) {
    const f = await admissionFixture(true, {
      pdsId: host.id,
      endpoint: host.url,
    });
    try {
      const { codes } = await f.invites.createInviteCodes({
        useCount: 1,
        hostId: hosts[1].id,
        actor: { did: null, role: "fleet-admin" },
      });
      const [code] = codes[0].codes;
      if (admitted) await f.admit(code);
      else
        await assert.rejects(f.admit(code), {
          error: "InvalidInviteCode",
          message: "Invite code is invalid",
        });
      assert.equal(
        (await f.db.get("entryway:invites", code)).remaining,
        admitted ? 0 : 1,
      );
      assert.equal(
        (await f.db.read("arrival_replay")).length,
        admitted ? 1 : 0,
      );
    } finally {
      await f.db.close();
    }
  }
});

test("an accepted arrival keeps its disabled code; one that is not accepted replaces a leftover", async () => {
  const f = await admissionFixture();
  const email = "dest@example.test";
  const remaining = async (code) =>
    (await f.db.get("entryway:invites", code)).remaining;
  const held = () => f.db.get("entryway:invite-reservations", email);
  const create = async () =>
    (await f.invites.createInviteCode({ useCount: 1 })).code;
  const disable = (code) =>
    f.invites.disableInviteCodes({
      codes: [code],
      actor: { did: null, role: "fleet-admin" },
    });
  try {
    const [leftover, own, other] = [
      await create(),
      await create(),
      await create(),
    ];
    // Left by a sign-up that has ended.
    await f.invites.reserveInvite(leftover, email);
    await disable(leftover);
    await assert.rejects(f.admit(undefined), { error: "InvalidInviteCode" });
    await f.admit(own);
    assert.equal((await held()).code, own);
    assert.deepEqual([await remaining(leftover), await remaining(own)], [1, 0]);

    await disable(own);
    await assert.rejects(
      f.invites.reserveInvite(other, email, {
        hostId: "pds1",
        operationId: "a-sign-up",
      }),
      { error: "InvalidInviteCode" },
    );
    assert.equal((await held()).code, own);
    assert.deepEqual([await remaining(own), await remaining(other)], [0, 1]);
  } finally {
    await f.db.close();
  }
});

for (const write of ["arrival_replay", "capacity", "reservation"]) {
  test(`creation rolls back admission and invite after ${write} failure`, async () => {
    const f = await admissionFixture();
    try {
      const { code } = await f.invites.createInviteCode({ useCount: 1 });
      const originalInsert = f.db.insert;
      const originalSet = f.db.set;
      f.db.insert = async (...args) => {
        await originalInsert(...args);
        if (write === "arrival_replay" && args[0] === "arrival_replay")
          throw Error("InjectedAdmissionFailure");
      };
      f.db.set = async (...args) => {
        await originalSet(...args);
        if (
          (write === "capacity" && args[0] === "entryway:invites") ||
          (write === "reservation" &&
            args[0] === "entryway:invite-reservations")
        )
          throw Error("InjectedInviteFailure");
      };
      await assert.rejects(f.admit(code), /Injected/);
      assert.equal((await f.db.read("arrival_replay")).length, 0);
      assert.equal((await f.db.get("entryway:invites", code)).remaining, 1);
      assert.equal(
        await f.db.get("entryway:invite-reservations", "dest@example.test"),
        null,
      );
      assert.equal(await persistedVersion(f.db, "op-1"), 2);
    } finally {
      await f.db.close();
    }
  });
}

test("pending binding and real invite completion roll back together, then complete once", async () => {
  const f = await admissionFixture();
  try {
    const { code } = await f.invites.createInviteCode({ useCount: 1 });
    await f.admit(code);
    const version = await f.allocate(3);
    const input = {
      owner: f.claim,
      expectedVersion: version,
      operationId: "op-1",
      did,
      userId: "user-a",
      email: "dest@example.test",
      handle: "dest.entryway.test",
      pdsId: "pds1",
      placement: { provisioned: true, deactivationObserved: true },
    };
    const originalSet = f.db.set;
    f.db.set = async (...args) => {
      await originalSet(...args);
      if (args[0] === "entryway:invite-reservations")
        throw Error("InjectedCompletionFailure");
    };
    await assert.rejects(
      f.admission.bindPending(input),
      /InjectedCompletionFailure/,
    );
    assert.equal(await f.accounts.getByDid(did), null);
    assert.equal((await f.arrivals.readArrivalAccess(did)).bound, false);
    assert.equal((await f.db.get("entryway:invites", code)).uses.length, 0);
    f.db.set = originalSet;
    let completionCalls = 0;
    const bindingAdmission = createArrivalAdmission({
      db: f.db,
      arrivals: f.arrivals,
      invitation: {
        reserveInvite: (...args) => f.invites.reserveInvite(...args),
        completeInvite: async (...args) => {
          completionCalls += 1;
          return f.invites.completeInvite(...args);
        },
      },
    });
    const bound = await bindingAdmission.bindPending(input);
    assert.deepEqual(bound, { kind: "applied", version: version + 1 });
    const beforeRetry = await f.db.read("arrivals");
    let retryWrites = 0;
    const originalUpdate = f.db.update;
    f.db.update = async (...args) => {
      retryWrites += 1;
      return originalUpdate(...args);
    };
    f.db.set = async (...args) => {
      retryWrites += 1;
      return originalSet(...args);
    };
    for (const expectedVersion of [version, bound.version])
      assert.deepEqual(
        await bindingAdmission.bindPending({ ...input, expectedVersion }),
        { kind: "already-settled", version: bound.version },
      );
    assert.equal(completionCalls, 1);
    assert.equal(retryWrites, 0);
    assert.deepEqual(await f.db.read("arrivals"), beforeRetry);
    assert.equal((await f.arrivals.readArrivalAccess(did)).complete, false);
    f.db.update = originalUpdate;
    f.db.set = originalSet;
    await f.invites.completeInvite({ email: input.email, did });
    assert.equal((await f.db.get("entryway:invites", code)).uses.length, 1);
    await assert.rejects(
      f.invites.completeInvite({ email: input.email, did: otherDid }),
      { error: "InvalidInviteCode" },
    );
    assert.equal(
      (await f.db.get("entryway:invite-reservations", input.email)).did,
      did,
    );
  } finally {
    await f.db.close();
  }
});

test("real invite capacity contention reserves only one email", async () => {
  const f = await admissionFixture();
  try {
    const { code } = await f.invites.createInviteCode({ useCount: 1 });
    const results = await Promise.allSettled([
      f.invites.reserveInvite(code, "one@example.test"),
      f.invites.reserveInvite(code, "two@example.test"),
    ]);
    assert.equal(
      results.filter((item) => item.status === "fulfilled").length,
      1,
    );
    assert.equal((await f.db.list("entryway:invite-reservations")).length, 1);
    assert.equal((await f.db.get("entryway:invites", code)).remaining, 0);
  } finally {
    await f.db.close();
  }
});
