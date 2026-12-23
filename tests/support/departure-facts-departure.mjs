// The departure steps of the TECH-690 B0 driver, in MOOver's call order at
// 6272819 (helpers/departure-facts-steps.mjs holds the traced table): destination
// preparation, the PLC cutover, and the read-back that reports each account's
// stage. Used by the build (A and B depart there) and by leg X (W, F4ii and
// F4iii cut over there). Requests go through the transport only; failures are
// fixed-token stage errors that carry no response and no identifier.
import { randomBytes } from "node:crypto";
import { checked } from "./helpers/departure-facts.mjs";
import {
  countMailpitMessages,
  waitForMailpitCode,
} from "./helpers/mailpit.mjs";
import { bearer } from "./departure-facts-transport.mjs";

export class StageFailedError extends Error {
  constructor(stage) {
    super(`departure-facts stage=${stage} status=failed`);
    this.name = "StageFailedError";
  }
}

const quiet = () => {};

async function runStage(log, name, perform) {
  try {
    return await checked(name, perform, log);
  } catch {
    throw new StageFailedError(name);
  }
}

// An accepted response, or the stage fails. Bodies are never inspected for
// anything but the fields a step needs.
function accepted(result) {
  if (result.status !== 200) throw new Error("not accepted");
  return result;
}

const DESTINATION_HANDLE_SUFFIX = /^\.[a-z0-9.-]+$/;

/**
 * Creates the account at pds3 and copies the repository and blobs, as MOOver's
 * `migrate()` does for a new destination account. Returns the pds3 session and
 * fixed counts only.
 */
export async function prepareDestination({
  transport,
  account,
  identity,
  o,
  log = quiet,
}) {
  const { did, destination } = identity;
  const send = (fields) =>
    transport.send({ purpose: "departure", account, ...fields });
  const source = () => o.credential();

  const server = await runStage(log, "describe-destination", async () => {
    const result = accepted(
      await send({
        role: "destination-pds",
        nsid: "com.atproto.server.describeServer",
      }),
    );
    const domain = result.body?.availableUserDomains?.[0];
    if (
      typeof result.body?.did !== "string" ||
      !DESTINATION_HANDLE_SUFFIX.test(domain ?? "")
    )
      throw new Error("describeServer");
    return { did: result.body.did, domain };
  });

  await runStage(log, "destination-exists", async () => {
    const result = await send({
      role: "destination-pds",
      nsid: "com.atproto.repo.describeRepo",
      query: { repo: did },
    });
    // The destination must not hold the account yet: a 4xx answer says so.
    if (result.status === null || result.status < 400 || result.status >= 500)
      throw new Error("destination account exists or is unreachable");
  });

  const handle =
    destination.handle ??
    `${account.toLowerCase()}-${randomBytes(4).toString("hex")}${server.domain}`;

  const serviceToken = await runStage(log, "service-auth", async () => {
    const result = accepted(
      await send({
        role: "managed-pds",
        nsid: "com.atproto.server.getServiceAuth",
        query: { aud: server.did, lxm: "com.atproto.server.createAccount" },
        auth: await source(),
      }),
    );
    if (typeof result.body?.token !== "string") throw new Error("token");
    return result.body.token;
  });

  await runStage(log, "create-account", async () => {
    const result = accepted(
      await send({
        role: "destination-pds",
        nsid: "com.atproto.server.createAccount",
        json: {
          did,
          handle,
          email: destination.email,
          password: destination.password,
        },
        auth: bearer(serviceToken),
      }),
    );
    if (result.body?.did !== did) throw new Error("did");
  });

  const session = await runStage(log, "login-destination", async () => {
    const result = accepted(
      await send({
        role: "destination-pds",
        nsid: "com.atproto.server.createSession",
        json: { identifier: did, password: destination.password },
      }),
    );
    if (typeof result.body?.accessJwt !== "string") throw new Error("session");
    return {
      accessJwt: result.body.accessJwt,
      refreshJwt: result.body.refreshJwt,
    };
  });
  const dest = bearer(session.accessJwt);

  const repository = await runStage(log, "export-source-repo", async () => {
    const result = accepted(
      await send({
        role: "managed-pds",
        nsid: "com.atproto.sync.getRepo",
        query: { did },
        auth: await source(),
      }),
    );
    if (!result.bytes?.length) throw new Error("empty repository");
    return result.bytes;
  });

  await runStage(log, "import-repo", async () => {
    accepted(
      await send({
        role: "destination-pds",
        nsid: "com.atproto.repo.importRepo",
        bytes: repository,
        contentType: "application/vnd.ipld.car",
        auth: dest,
      }),
    );
  });

  await runStage(log, "transfer-blobs", async () => {
    const listed = accepted(
      await send({
        role: "managed-pds",
        nsid: "com.atproto.sync.listBlobs",
        query: { did, limit: 100 },
        auth: await source(),
      }),
    );
    if (!Array.isArray(listed.body?.cids)) throw new Error("cids");
    for (const cid of listed.body.cids) {
      const blob = accepted(
        await send({
          role: "managed-pds",
          nsid: "com.atproto.sync.getBlob",
          query: { did, cid },
          auth: await source(),
        }),
      );
      accepted(
        await send({
          role: "destination-pds",
          nsid: "com.atproto.repo.uploadBlob",
          bytes: blob.bytes ?? Buffer.alloc(0),
          contentType: blob.contentType ?? "application/octet-stream",
          auth: dest,
        }),
      );
    }
  });

  const summary = await runStage(log, "destination-status", async () => {
    const missing = accepted(
      await send({
        role: "destination-pds",
        nsid: "com.atproto.repo.listMissingBlobs",
        query: { limit: 100 },
        auth: dest,
      }),
    );
    const status = accepted(
      await send({
        role: "destination-pds",
        nsid: "com.atproto.server.checkAccountStatus",
        auth: dest,
      }),
    );
    const counts = {
      indexedRecords: status.body?.indexedRecords,
      expectedBlobs: status.body?.expectedBlobs,
      importedBlobs: status.body?.importedBlobs,
      missingBlobs: Array.isArray(missing.body?.blobs)
        ? missing.body.blobs.length
        : undefined,
    };
    if (!Object.values(counts).every(Number.isInteger))
      throw new Error("counts");
    return counts;
  });

  return { session, handle, summary };
}

/**
 * The PLC cutover, as MOOver's `requestPlcToken` and `signPlcOperation` do it:
 * the old PDS signs with O, pds3's recommended credentials are forwarded whole,
 * pds3 submits the operation and activates the account.
 */
export async function cutover({
  transport,
  account,
  identity,
  o,
  session,
  clock,
  readPlcToken,
  log = quiet,
}) {
  const send = (fields) =>
    transport.send({ purpose: "departure", account, ...fields });
  const dest = bearer(session.accessJwt);

  const since = clock.now() - 2000;
  await runStage(log, "request-plc-signature", async () => {
    accepted(
      await send({
        role: "managed-pds",
        nsid: "com.atproto.identity.requestPlcOperationSignature",
        method: "POST",
        auth: await o.credential(),
      }),
    );
  });
  const token = await runStage(log, "plc-token", async () => {
    const value = await readPlcToken({ recipient: identity.email, since });
    if (typeof value !== "string" || value === "") throw new Error("token");
    return value;
  });
  const recommended = await runStage(
    log,
    "recommended-credentials",
    async () => {
      const result = accepted(
        await send({
          role: "destination-pds",
          nsid: "com.atproto.identity.getRecommendedDidCredentials",
          auth: dest,
        }),
      );
      if (result.body === null) throw new Error("credentials");
      return result.body;
    },
  );
  const operation = await runStage(log, "sign-plc", async () => {
    const result = accepted(
      await send({
        role: "managed-pds",
        nsid: "com.atproto.identity.signPlcOperation",
        json: { token, ...recommended },
        auth: await o.credential(),
      }),
    );
    if (result.body?.operation === undefined) throw new Error("operation");
    return result.body.operation;
  });
  await runStage(log, "submit-plc", async () => {
    accepted(
      await send({
        role: "destination-pds",
        nsid: "com.atproto.identity.submitPlcOperation",
        json: { operation },
        auth: dest,
      }),
    );
  });
  await runStage(log, "activate-destination", async () => {
    accepted(
      await send({
        role: "destination-pds",
        nsid: "com.atproto.server.activateAccount",
        method: "POST",
        auth: dest,
        purpose: "cutover",
      }),
    );
  });
  return { completedAtMs: clock.now() };
}

/**
 * The user's own mailbox, read through the sandbox Mailpit. The source is a
 * managed PDS: it forwards `requestPlcOperationSignature` to Entryway, which
 * mails its own eight-digit code ("Your Certified verification code") and
 * consumes it as the `token` of `signPlcOperation`. The stock PDS message
 * ("Your <service> PLC update code is <code>") never arrives. The message is bound to
 * the request by uniqueness, not by wording: it must be for the recipient,
 * newer than `since`, not one this reader returned before, and the only such
 * message. Otherwise the read is ambiguous and fails without a code, so a
 * wrong code is never sent to be signed.
 */
export function createMailboxReader({ transport }) {
  const returned = new Set();
  return async ({ recipient, since }) => {
    const excludeIds = [...returned];
    const { code, messageId } = await waitForMailpitCode({
      recipient,
      since,
      excludeIds,
      baseUrl: transport.origins.mailpit,
    });
    const matching = await countMailpitMessages({
      recipient,
      since,
      excludeIds,
      baseUrl: transport.origins.mailpit,
    });
    if (matching !== 1) throw new Error("plc-mail-ambiguous");
    returned.add(messageId);
    return code;
  };
}

/**
 * The canonical PLC data of a DID: the signing and KEM key tokens, the PDS
 * endpoint and the CID of the latest, not-nullified operation.
 */
export async function readPlcData({ transport, did }) {
  const [data, audit] = [
    await transport.send({
      role: "plc",
      path: `/${did}/data`,
      purpose: "observe",
    }),
    await transport.send({
      role: "plc",
      path: `/${did}/log/audit`,
      purpose: "observe",
    }),
  ];
  const entries = audit.body;
  const head = Array.isArray(entries)
    ? entries.filter((entry) => entry?.nullified === false).at(-1)
    : undefined;
  if (data.status !== 200 || audit.status !== 200 || !head?.cid)
    throw new Error("plc read");
  return {
    atproto: data.body?.verificationMethods?.atproto ?? null,
    atprotoKem: data.body?.verificationMethods?.atproto_kem ?? null,
    endpoint: data.body?.services?.atproto_pds?.endpoint ?? null,
    headCid: head.cid,
  };
}

/**
 * Reports each account's stage, PLC head and repository head from the running
 * project itself, as fixed tokens (`facts.json` and `observed.json`). A stage
 * that matches none of the three is `unknown`, never a guess.
 */
export async function observeAccounts({ transport, accounts, log = quiet }) {
  const accountStages = {};
  const dids = {};
  for (const [key, { did }] of Object.entries(accounts)) {
    const facts = await runStage(
      log,
      `observe-${key.toLowerCase()}`,
      async () => {
        const plc = await readPlcData({ transport, did });
        const source = await transport.send({
          role: "managed-pds",
          nsid: "com.atproto.sync.getLatestCommit",
          query: { did },
          purpose: "observe",
          account: key,
        });
        const destination = await transport.send({
          role: "destination-pds",
          nsid: "com.atproto.sync.getRepoStatus",
          query: { did },
          purpose: "observe",
          account: key,
        });
        if (source.status !== 200) throw new Error("source commit");
        return { plc, source: source.body, destination };
      },
    );
    const onDestination =
      facts.plc.endpoint === transport.origins["destination-pds"];
    const onManaged = facts.plc.endpoint === transport.origins["managed-pds"];
    const status = facts.destination;
    let stage = "unknown";
    if (onDestination && status.status === 200 && status.body?.active === true)
      stage = "departed";
    else if (
      onManaged &&
      status.status === 200 &&
      status.body?.active === false
    )
      stage = "destination-prepared";
    else if (
      onManaged &&
      status.status === 400 &&
      status.body?.error === "RepoNotFound"
    )
      stage = "active";
    accountStages[key] = stage;
    dids[key] = {
      plcHeadCid: facts.plc.headCid,
      repoCid: facts.source?.cid,
      repoRev: facts.source?.rev,
    };
  }
  return { accountStages, dids };
}
