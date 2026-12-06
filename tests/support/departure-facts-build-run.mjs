// The non-browser part of the departure-facts build (plan 013a §4.2 steps 2-6),
// run by tests/browser/departure-facts.spec.mjs after the browser has signed the
// seven accounts up and collected their OAuth grants. Order: preconditions,
// seeding, the build cells (F7 and F9 (c), before any destination account
// exists), destination preparation for A, B, W, F4ii and F4iii, the cutover of A
// and B only, then the read-back that becomes `facts.json`.
//
// Output (fixed tokens, except the sidecar):
//   <bundle>/facts.json         { accountStages, dids }, read from the project
//   <bundle>/pre-departure.json public key tokens of A and B before they depart
//   <bundle>/build-summary.json departure status and counts
//   <bundle>/sidecar.json       passwords, app passwords, grants (mode 0600)
//   <receipts>/rows-build.json  the banked build rows, written before any departure
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACCOUNTS, ACCOUNT_STAGES } from "./helpers/departure-facts.mjs";
import {
  DEACTIVATE_SCOPE,
  MIGRATION_REQUIRED_SCOPE,
  O_PLUS_SCOPE,
  SPACES_SCOPE,
  grantCoversScope,
  scopeTokens,
} from "./helpers/departure-facts-steps.mjs";
import {
  bearer,
  createGrantHolder,
  issueSession,
} from "./departure-facts-transport.mjs";
import {
  StageFailedError,
  cutover,
  observeAccounts,
  prepareDestination,
  readPlcData,
} from "./departure-facts-departure.mjs";
import { runBuildCells } from "./departure-facts-legs.mjs";

export class BuildPreconditionError extends Error {
  constructor(token) {
    super(`departure-facts build precondition=${token}`);
    this.name = "BuildPreconditionError";
  }
}

export class BuildDepartureFailedError extends Error {
  constructor() {
    super("departure-facts build departure=failed");
    this.name = "BuildDepartureFailedError";
  }
}

const DEPARTING = Object.freeze(["A", "B"]);
const PREPARED = Object.freeze(["A", "B", "W", "F4ii", "F4iii"]);
const quiet = () => {};

// What the grants must carry (decision D-1 condition 4, plan 013 §7): O is
// MOOver's set, and its two optional scopes are needed here because F4 needs the
// deactivation scope; O+ is the wider set. The Spaces scope is asked for and may
// be dropped by a provider that does not know it; that is recorded, not fatal.
const O_REQUIRED = `${MIGRATION_REQUIRED_SCOPE} ${DEACTIVATE_SCOPE}`;
const O_PLUS_REQUIRED = scopeTokens(O_PLUS_SCOPE)
  .filter((token) => token !== SPACES_SCOPE)
  .join(" ");

// Which grants each account needs (plan 013a §4.2 step 2): O is MOOver's scope
// set exactly, O+ a separate, wider grant. C never departs and needs neither.
// The browser part collects these labels; the build checks them before any
// request, so a missing one is a precondition and not a crash after seeding.
export const REQUIRED_GRANTS = Object.freeze({
  A: ["O", "O+"],
  B: ["O", "O+"],
  W: ["O", "O+"],
  F4i: ["O"],
  F4ii: ["O"],
  F4iii: ["O"],
  C: [],
});

const wellFormedGrant = (grant) =>
  typeof grant?.refreshToken === "string" &&
  grant.refreshToken !== "" &&
  typeof grant.issuer === "string" &&
  typeof grant.scope === "string" &&
  typeof grant.dpopJwk === "object" &&
  grant.dpopJwk !== null;

const yesNo = (value) => (value ? "yes" : "no");

function grantNotes(identities) {
  const grants = (label) =>
    Object.values(identities)
      .map((identity) => identity.grants?.[label])
      .filter(Boolean);
  const all = (label, test) => {
    const list = grants(label);
    return list.length > 0 && list.every((grant) => test(grant));
  };
  return {
    O: {
      "covers-required": yesNo(
        all("O", (grant) => grantCoversScope(grant.scope, O_REQUIRED)),
      ),
      "spaces-scope-granted": yesNo(
        all("O", (grant) => grantCoversScope(grant.scope, SPACES_SCOPE)),
      ),
    },
    "O+": {
      "covers-requested": yesNo(
        all("O+", (grant) => grantCoversScope(grant.scope, O_PLUS_REQUIRED)),
      ),
    },
  };
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

async function seedAccount({ transport, account, identity, log }) {
  const send = (fields) =>
    transport.send({ purpose: "seed", account, ...fields });
  const must = (result) => {
    if (result.status !== 200) throw new Error("seed");
    return result.body;
  };
  const session = await issueSession({
    transport,
    role: "entryway",
    identifier: identity.did,
    password: identity.password,
    account,
    purpose: "seed",
  });
  const auth = bearer(session.accessJwt);
  let appPassword;
  if (DEPARTING.includes(account)) {
    const created = must(
      await send({
        role: "entryway",
        nsid: "com.atproto.server.createAppPassword",
        json: { name: `departure-facts-${account.toLowerCase()}` },
        auth,
      }),
    );
    if (typeof created?.password !== "string") throw new Error("app password");
    appPassword = created.password;
  }
  const uploaded = must(
    await send({
      role: "managed-pds",
      nsid: "com.atproto.repo.uploadBlob",
      bytes: PNG_1X1,
      contentType: "image/png",
      auth,
    }),
  );
  const records = [
    [
      "app.bsky.actor.profile",
      "self",
      {
        $type: "app.bsky.actor.profile",
        displayName: `departure-facts ${account}`,
        avatar: uploaded?.blob,
      },
    ],
    [
      "app.bsky.feed.post",
      "3mznesxxhic2e",
      {
        $type: "app.bsky.feed.post",
        text: "departure-facts seed record",
        createdAt: new Date().toISOString(),
      },
    ],
  ];
  for (const [collection, rkey, record] of records)
    must(
      await send({
        role: "managed-pds",
        nsid: "com.atproto.repo.putRecord",
        json: { repo: identity.did, collection, rkey, record },
        auth,
      }),
    );
  log(`departure-facts build seeded account=${account.toLowerCase()}`);
  return appPassword;
}

function writeJson(path, value, mode = 0o600) {
  writeFileSync(path, JSON.stringify(value, null, 2), { mode });
  chmodSync(path, mode);
}

/**
 * Runs the build. `identities` is `{ [account]: { did, email, handle, password,
 * grants: { O?, "O+"? } } }` as the browser part produced it. Throws a fixed
 * error for a failed precondition or a failed departure; the banked build rows
 * are on disk by then.
 */
export async function runBuild({
  transport,
  identities,
  clock,
  readPlcToken,
  randomSecret,
  bundleDir,
  receiptsDir,
  log = quiet,
}) {
  mkdirSync(bundleDir, { recursive: true, mode: 0o700 });
  mkdirSync(receiptsDir, { recursive: true });

  // Preconditions that need no request: a missing grant fails the build before
  // any departure step, not as a finding.
  for (const account of ACCOUNTS)
    for (const label of REQUIRED_GRANTS[account]) {
      const grant = identities[account]?.grants?.[label];
      if (!grant) throw new BuildPreconditionError("grant-missing");
      if (!wellFormedGrant(grant))
        throw new BuildPreconditionError("grant-malformed");
    }
  const notes = grantNotes(identities);
  if (
    notes.O["covers-required"] !== "yes" ||
    notes["O+"]["covers-requested"] !== "yes"
  )
    throw new BuildPreconditionError("grant-scope");
  for (const account of ACCOUNTS)
    if (!identities[account]?.did || !identities[account]?.password)
      throw new BuildPreconditionError("account-identity");
  for (const account of ACCOUNTS) {
    let plc;
    try {
      plc = await readPlcData({ transport, did: identities[account].did });
    } catch {
      throw new BuildPreconditionError("account-placement");
    }
    if (plc.endpoint !== transport.origins["managed-pds"])
      throw new BuildPreconditionError("account-placement");
  }

  // One holder per grant for the whole build, so rotation is tracked.
  const holders = new Map();
  const holderOf = (account, label) => {
    const key = `${account}|${label}`;
    if (!holders.has(key))
      holders.set(
        key,
        createGrantHolder({
          transport,
          grant: identities[account].grants[label],
          clock,
          account,
        }),
      );
    return holders.get(key);
  };

  const appPasswords = {};
  for (const account of ACCOUNTS)
    appPasswords[account] = await seedAccount({
      transport,
      account,
      identity: identities[account],
      log,
    });

  // The build cells, before any destination account exists (decision D-2d).
  const sidecarShape = Object.fromEntries(
    ACCOUNTS.map((account) => [account, { ...identities[account] }]),
  );
  const built = await runBuildCells({
    identities: sidecarShape,
    transport,
    clock,
    holders,
    log,
  });
  const bankRows = (departure) =>
    writeJson(
      join(receiptsDir, "rows-build.json"),
      {
        group: "build",
        rows: built.rows,
        notes: { spacesEmpty: built.spacesEmpty, grants: notes, departure },
      },
      0o644,
    );
  bankRows("not-reached");

  // The identity material of A and B as it is before they depart (F8, F9 (a)).
  const preDeparture = {};
  for (const account of DEPARTING) {
    const plc = await readPlcData({ transport, did: identities[account].did });
    preDeparture[account] = {
      atproto: plc.atproto,
      atprotoKem: plc.atprotoKem,
      endpoint: plc.endpoint,
    };
  }
  writeJson(join(bundleDir, "pre-departure.json"), preDeparture);

  const summaryBase = { departed: [], spacesEmpty: built.spacesEmpty };
  const destinations = {};
  const counts = {};
  // The files a leg loads: the sidecar (the only file that holds passwords, app
  // passwords and grants, each grant with the refresh token the server holds
  // now) and facts.json. A failed departure writes them too, so the bundle can
  // be captured, restored and loaded by leg X (plan 013a §4.2).
  const writeBundleFiles = (facts) => {
    const sidecar = {
      version: 1,
      accounts: Object.fromEntries(
        ACCOUNTS.map((account) => [
          account,
          {
            did: identities[account].did,
            email: identities[account].email,
            handle: identities[account].handle,
            password: identities[account].password,
            ...(appPasswords[account]
              ? { appPassword: appPasswords[account] }
              : {}),
            destination: destinations[account] ?? null,
            grants: Object.fromEntries(
              Object.keys(identities[account].grants ?? {}).map((label) => [
                label,
                holders.has(`${account}|${label}`)
                  ? holders.get(`${account}|${label}`).exportGrant()
                  : identities[account].grants[label],
              ]),
            ),
          },
        ]),
      ),
    };
    writeJson(join(bundleDir, "sidecar.json"), sidecar);
    writeJson(join(bundleDir, "facts.json"), facts, 0o600);
  };
  // A failed departure is a finding. The stages observed now are kept; if they
  // cannot be observed either, nothing more is written and the build fails.
  const fail = async (account, observed) => {
    const facts =
      observed ??
      (await observeAccounts({ transport, accounts: identities, log }));
    writeBundleFiles(facts);
    writeJson(join(bundleDir, "build-summary.json"), {
      ...summaryBase,
      departure: "failed",
      failedAccount: account,
    });
    bankRows("failed");
    throw new BuildDepartureFailedError();
  };

  // Destination preparation for the five, then the cutover of A and B only.
  const sessions = {};
  for (const account of PREPARED) {
    const local = identities[account].email.split("@")[0];
    const destination = {
      email: `${local}-pds3@example.test`,
      password: randomSecret(),
    };
    try {
      const prepared = await prepareDestination({
        transport,
        account,
        identity: { did: identities[account].did, destination },
        o: holderOf(account, "O"),
        log,
      });
      sessions[account] = prepared.session;
      destinations[account] = { ...destination, handle: prepared.handle };
      counts[account] = prepared.summary;
    } catch (error) {
      if (error instanceof StageFailedError) await fail(account);
      throw error;
    }
  }
  const departed = [];
  for (const account of DEPARTING) {
    try {
      await cutover({
        transport,
        account,
        identity: { email: identities[account].email },
        o: holderOf(account, "O"),
        session: sessions[account],
        clock,
        readPlcToken,
        log,
      });
      departed.push(account);
    } catch (error) {
      if (error instanceof StageFailedError) {
        summaryBase.departed = departed;
        await fail(account);
      }
      throw error;
    }
  }
  summaryBase.departed = departed;

  // The stages come from the project, not from the table; a mismatch is a
  // failed departure (or a failed preparation), never a pass.
  const facts = await observeAccounts({
    transport,
    accounts: identities,
    log,
  });
  for (const account of ACCOUNTS)
    if (facts.accountStages[account] !== ACCOUNT_STAGES[account].stage)
      await fail(account, facts);

  writeBundleFiles(facts);
  writeJson(join(bundleDir, "build-summary.json"), {
    ...summaryBase,
    departure: "ok",
    destinations: counts,
  });
  bankRows("ok");
  log("departure-facts build status=written");
  return { facts, departed };
}
