import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { Secp256k1Keypair } from "@atproto/crypto";
import { createServiceJwt } from "@atproto/xrpc-server";
import * as plc from "@did-plc/lib";
import { cidForCbor } from "@atproto/common";
import { decodeJwt } from "jose";
import { CustodyPlcClient } from "../../dist/src/plc/observations.js";
import {
  applicationIssuer,
  assembleApplication,
} from "./application-fixture.mjs";
import { stubDomainRecords } from "./domain-records.mjs";
import { loadProtocolLexicons } from "./lexicons.mjs";

export const protocol = await loadProtocolLexicons();

const issuer = applicationIssuer;
const adminBasic = (secret) => {
  const credentials = Buffer.from(`admin:${secret}`).toString("base64");
  return `Basic ${credentials}`;
};

export const bearer = (token) => `Bearer ${token}`;
export const password = "correct horse battery staple";
export const asSession = (session) => ({
  authorization: bearer(session.accessJwt),
});
export const otpIn = (text) => text.match(/\b\d{8}\b/)[0];
export const tokenIn = (text) => text.match(/token is ([\w-]+\.\d{8})\./)[1];

/**
 * The real application assembly over a real database, served on a free port.
 * Its PDS hosts answer through a replaced `https.request` underneath the real
 * registry transport, and the PLC directory through the directory client's
 * four reads and its one write; nothing else is stubbed but outbound mail
 * delivery. `conformance` (optional) is the lexicon check of the caller;
 * `configuration` overrides application settings, and `adminUcanSigner` lets
 * administrators make keys for a `did:key`.
 */
export async function createProtocolWorld(options = {}) {
  const closers = [];
  const closeAll = async () => {
    let firstError;
    for (const close of closers.splice(0).reverse()) {
      try {
        await close();
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
  };
  try {
    return await assembleWorld(options, closers, closeAll);
  } catch (error) {
    await closeAll();
    throw error;
  }
}

async function assembleWorld(
  { conformance, configuration, adminUcanSigner },
  closers,
  closeAll,
) {
  // Outbound mail: every message is kept so a test can read its code.
  const mails = [];
  const { app, config, hosts, db, seeded, mail, lifecycle, listen, startNode } =
    await assembleApplication({
      cleanup: (close) => closers.push(close),
      configuration,
      adminUcanSigner,
      transport: {
        async deliver(message) {
          mails.push(message);
        },
      },
    });
  const server = await listen(app);

  const directory = new Map();

  // The PDS hosts.
  const originalRequest = https.request;
  const domains = stubDomainRecords();
  closers.push(domains.restore);
  const stock = createStockPds(directory, domains);
  https.request = (input, options, callback) => {
    const request = new EventEmitter();
    const chunks = [];
    request.write = (chunk) => chunks.push(Buffer.from(chunk));
    request.destroy = () => {};
    request.end = () => {
      const url = new URL(input);
      stock
        .answer({
          host: url.hostname.split(".")[0],
          method: url.pathname.split("/").at(-1),
          query: url.searchParams,
          headers: options.headers,
          body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined,
        })
        .then(
          ({ status = 200, body = {}, type = "application/json" }) => {
            const content = Buffer.isBuffer(body)
              ? body
              : Buffer.from(JSON.stringify(body));
            const response = Readable.from([content]);
            response.statusCode = status;
            response.headers = {
              "content-type": type,
              "content-length": String(content.length),
            };
            callback(response);
          },
          (error) => request.emit("error", error),
        );
    };
    return request;
  };
  closers.push(() => {
    https.request = originalRequest;
  });

  // The PLC directory.
  const patched = [
    "getDocument",
    "getLastOp",
    "getAuditableLog",
    "sendOperation",
  ];
  const originals = Object.fromEntries(
    patched.map((name) => [name, CustodyPlcClient.prototype[name]]),
  );
  const last = (did) => directory.get(did).at(-1);
  Object.assign(CustodyPlcClient.prototype, {
    async getDocument(did) {
      return plc.formatDidDoc({
        did,
        ...plc.normalizeOp(last(did)),
      });
    },
    async getLastOp(did) {
      return last(did);
    },
    async getAuditableLog(did) {
      return Promise.all(
        directory.get(did).map(async (operation) => ({
          did,
          operation,
          cid: String(await cidForCbor(operation)),
          nullified: false,
          createdAt: new Date().toISOString(),
        })),
      );
    },
    async sendOperation(did, operation) {
      directory.set(did, [...(directory.get(did) ?? []), operation]);
    },
  });
  closers.push(() => Object.assign(CustodyPlcClient.prototype, originals));

  /** Records samples that make every host healthy or unhealthy. */
  const setHostHealth = async (healthy) => {
    const observation = () => ({ publicOk: healthy, internalOk: healthy });
    // As many as the health rules need: two passes, or three failures.
    for (const { id } of hosts)
      await seeded.sampleHealth(id, observation, healthy ? 2 : 3);
  };

  /** The hosts that take health samples: not one that is retired or has no
   * active revision. */
  const sampledHosts = async () =>
    new Set(
      (await db.read("pds_hosts"))
        .filter((host) => host.lifecycle !== "retired" && host.active_revision)
        .map(({ id }) => id),
    );

  // No health worker runs here, and an observation counts for 45 seconds, which
  // the tests of one file can outlast. So a request first renews observations
  // that are getting old, except those of a host that takes no samples. A host
  // with a failed sample is left as the test made it.
  let renewal;
  const renewHealth = async () => {
    const now = await db.databaseTime();
    const sampled = await sampledHosts();
    for (const row of await db.read("pds_host_health"))
      if (
        sampled.has(row.host_id) &&
        row.state === "healthy" &&
        row.failures === 0 &&
        row.observed_at < now - 15_000
      )
        await seeded.sampleHealth(
          row.host_id,
          () => ({ publicOk: true, internalOk: true }),
          2,
        );
  };

  /** One HTTP request to the application, with a string body. `port` is that of
   * another node. */
  const request = async (
    path,
    {
      method = "GET",
      headers = {},
      body,
      port = server.address().port,
      signal = AbortSignal.timeout(15_000),
    } = {},
  ) => {
    // Shared, because a host takes one sample at a time.
    renewal ??= renewHealth().finally(() => {
      renewal = undefined;
    });
    await renewal;
    return new Promise((resolve, reject) => {
      const outgoing = http.request(
        {
          host: "127.0.0.1",
          port,
          path,
          method,
          headers: { host: new URL(issuer).host, ...headers },
          signal,
        },
        (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () =>
            resolve({
              status: response.statusCode,
              headers: response.headers,
              text: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  };

  // Seeded hosts expire from placement after FRESHNESS_MS (45 s) because this
  // offline harness does not run the background health sampler. Refresh them
  // before placement calls once half that window has elapsed so slower
  // PostgreSQL runs stay healthy without background timers or touching
  // unrelated mocked DB paths.
  let healthRefreshedAt = Date.now();
  let healthRefresh;
  const refreshHealth = async () => {
    if (Date.now() - healthRefreshedAt < 20_000) return;
    healthRefresh ??= (async () => {
      for (const id of await sampledHosts()) {
        const revision = await seeded.registry.readHostRevision(id, 1);
        const policy = seeded.policyFor(revision);
        const sample = async () =>
          seeded.health.complete(
            await seeded.health.claim(id, 1, 30_000, 0, policy),
            { publicOk: true, internalOk: true },
          );
        // If >= 45 s elapsed before this lazy refresh, the first sample resets
        // prior state to "unknown" (successes = 1); take a second sample to
        // reach RECOVERY_THRESHOLD (2) and restore "healthy".
        const status = await sample();
        if (status.state !== "healthy") await sample();
      }
      healthRefreshedAt = Date.now();
    })().finally(() => {
      healthRefresh = undefined;
    });
    await healthRefresh;
  };

  const call = async (
    nsid,
    { method, query, body, authorization, port, headers = {} } = {},
  ) => {
    if (
      nsid === "com.atproto.server.createAccount" ||
      nsid === "com.atproto.server.reserveSigningKey"
    )
      await refreshHealth();
    const search = query ? `?${new URLSearchParams(query)}` : "";
    const { text, ...response } = await request(`/xrpc/${nsid}${search}`, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(authorization ? { authorization } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      port,
    });
    return { ...response, body: text ? JSON.parse(text) : undefined };
  };

  /** The text of the mail to `email` sent after `since` messages had been
   * sent. A request may leave its mail queued, as the mail worker sends it
   * later. */
  const mailAfter = async (since, email) => {
    await mail.retryPending();
    const message = mails.slice(since).find((m) => m.recipient === email);
    assert.ok(message, `no mail to ${email}`);
    return message.text;
  };

  /** A success answer: the request is made, must be HTTP 200 and is returned. */
  const succeeds = async (nsid, options) => {
    const seen = conformance?.violations.length;
    const response = await call(nsid, options);
    assert.equal(
      response.status,
      200,
      `${nsid}: ${response.body?.error} ${response.body?.message}`,
    );
    if (conformance) assert.deepEqual(conformance.violations.slice(seen), []);
    return response.body;
  };

  /** A refusal: the status and error name the client receives. */
  const refused = async (nsid, options) => {
    const { status, body } = await call(nsid, options);
    return { status, error: body?.error };
  };

  /** Signs up through the emailed code, as a client of the stock API does. */
  const signUp = async (label) => {
    const email = `${label}@example.com`;
    const handle = `${label}.example.test`;
    const since = mails.length;
    await succeeds("org.hypercerts.entryway.signup.requestCode", {
      body: { email },
    });
    const session = await succeeds("com.atproto.server.createAccount", {
      body: {
        email,
        handle,
        password,
        verificationCode: otpIn(await mailAfter(since, email)),
      },
    });
    return { ...session, email, handle };
  };

  const signIn = (account, pass = password) =>
    succeeds("com.atproto.server.createSession", {
      body: { identifier: account.email, password: pass },
    });

  const asAdmin = () => ({ authorization: adminBasic(config.adminPassword) });

  /** Ends the life of the challenge a mailed token names. */
  const expire = async (token) => {
    const id = token.split(".")[0];
    await db.set("security:challenges", id, {
      ...(await db.get("security:challenges", id)),
      expiresAt: Date.now() - 1,
    });
  };

  /** The token the stock PDS signs when it forwards `nsid` for this account. */
  const serviceToken = (did, nsid, overrides = {}) =>
    createServiceJwt({
      iss: did,
      aud: config.serviceDid,
      lxm: nsid,
      keypair: stock.accounts.get(did).keypair,
      ...overrides,
    });

  return {
    app,
    config,
    hosts,
    db,
    seeded,
    lifecycle,
    port: server.address().port,
    /** Serves the application from another node, and answers with its port. */
    addNode: async () => {
      const node = await startNode();
      return (await listen(node.app)).address().port;
    },
    mail,
    mails,
    stock,
    directory,
    setHostHealth,
    request,
    call,
    succeeds,
    refused,
    signUp,
    signIn,
    mailAfter,
    domains,
    expire,
    asAdmin,
    serviceToken,
    close: closeAll,
  };
}

/**
 * A PDS that answers as the reference PDS does, from the state its methods
 * leave behind. Every request Entryway sends it and every answer it gives is
 * checked against the reference lexicon, so a relayed body or a request
 * Entryway builds cannot drift unnoticed; `violations` collects the findings.
 * It keeps the repository key of each account, so a test can sign what the
 * PDS would sign. An account has the records and blobs that a test puts in
 * `content`, by URI or by CID, and their takedowns.
 */
function createStockPds(directory, domains) {
  // Domains whose record this PDS cannot see yet, though Entryway can.
  const hiddenDomains = new Set();
  const accounts = new Map();
  const keys = new Map();
  const violations = [];
  const unavailable = new Map();
  const lostReply = new Set();
  const verify = (what, nsid, check) => {
    try {
      check();
    } catch (error) {
      violations.push(`${what} ${nsid}: ${error.message}`);
    }
  };
  // Behind an Entryway a PDS holds no address, unless the account was imported:
  // a test sets `email` and `emailConfirmedAt` for that.
  const accountView = ({ did, handle, email, emailConfirmedAt, active }) => ({
    did,
    handle,
    indexedAt: "2026-01-01T00:00:00.000Z",
    email,
    emailConfirmedAt,
    deactivatedAt: active ? undefined : "2026-01-02T00:00:00.000Z",
  });
  const contentAt = (did, name) => accounts.get(did)?.content?.[name];
  const ownerOf = (uri) => uri.split("/").find((part) => /^did:/.test(part));
  const statusOf = ({ takedown }) => ({
    applied: takedown?.applied === true,
    ...(takedown?.applied ? { ref: takedown.ref ?? "set-by-the-pds" } : {}),
  });
  const subjectNotFound = {
    status: 400,
    body: { error: "NotFound", message: "Subject not found" },
  };
  async function reply({ host, method, query, headers, body }) {
    const account = (did) => accounts.get(did);
    switch (method) {
      case "com.atproto.server.reserveSigningKey": {
        const keypair = await Secp256k1Keypair.create();
        keys.set(keypair.did(), keypair);
        return { body: { signingKey: keypair.did() } };
      }
      case "com.atproto.server.createAccount":
        directory.set(body.did, [body.plcOp]);
        accounts.set(body.did, {
          did: body.did,
          handle: body.handle,
          host,
          active: true,
          keypair: keys.get(body.plcOp.verificationMethods.atproto),
        });
        return {
          body: {
            did: body.did,
            handle: body.handle,
            accessJwt: "pds-access",
            refreshJwt: "pds-refresh",
          },
        };
      case "com.atproto.admin.updateSubjectStatus": {
        const { uri, did, cid } = body.subject;
        // The reference PDS says nothing of content that it does not have.
        if (cid) {
          const found = uri
            ? contentAt(ownerOf(uri), uri)
            : contentAt(did, cid);
          if (found) found.takedown = body.takedown;
          return { body: { subject: body.subject, takedown: body.takedown } };
        }
        const row = account(did);
        if (body.deactivated) row.active = !body.deactivated.applied;
        if (body.takedown) row.takedown = body.takedown;
        return { body: { subject: body.subject } };
      }
      case "com.atproto.admin.getSubjectStatus": {
        const [did, uri, blob] = ["did", "uri", "blob"].map((name) =>
          query.get(name),
        );
        if (uri || blob) {
          const found = blob
            ? contentAt(did, blob)
            : contentAt(ownerOf(uri), uri);
          if (!found) return subjectNotFound;
          const subject = blob
            ? { $type: "com.atproto.admin.defs#repoBlobRef", did, cid: blob }
            : { $type: "com.atproto.repo.strongRef", uri, cid: found.cid };
          return { body: { subject, takedown: statusOf(found) } };
        }
        const row = account(did);
        return {
          body: {
            subject: {
              $type: "com.atproto.admin.defs#repoRef",
              did: row.did,
            },
            takedown: { applied: row.takedown?.applied === true },
            deactivated: { applied: !row.active },
          },
        };
      }
      case "com.atproto.identity.resolveHandle": {
        const handle = query.get("handle");
        const did = hiddenDomains.has(handle)
          ? undefined
          : domains.records.get(handle);
        if (!did)
          return {
            status: 400,
            body: {
              error: "InvalidRequest",
              message: "Unable to resolve handle",
            },
          };
        return { body: { did } };
      }
      case "com.atproto.admin.updateAccountHandle": {
        // The reference PDS's own checks and messages, in its order.
        const { did, handle } = body;
        const refuse = (message) => ({
          status: 400,
          body: { error: "InvalidRequest", message },
        });
        if (
          !handle.endsWith(".example.test") &&
          (hiddenDomains.has(handle) || domains.records.get(handle) !== did)
        )
          return refuse("External handle did not resolve to DID");
        if (directory.get(did).at(-1).alsoKnownAs[0] !== `at://${handle}`)
          return refuse("Handle does not match DID doc");
        account(did).handle = handle;
        return {};
      }
      case "com.atproto.admin.deleteAccount":
        accounts.delete(body.did);
        return {};
      case "com.atproto.admin.getAccountInfo": {
        const row = account(query.get("did"));
        if (!row)
          return {
            status: 400,
            body: { error: "NotFound", message: "Account not found" },
          };
        return { body: accountView(row) };
      }
      case "com.atproto.admin.getAccountInfos":
        return {
          body: {
            infos: query
              .getAll("dids")
              .flatMap((did) => account(did) ?? [])
              .map(accountView),
          },
        };
      case "com.atproto.server.checkAccountStatus":
        return {
          body: {
            activated: true,
            validDid: true,
            repoCommit:
              "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
            repoRev: "3jzfcijpj2z2a",
            repoBlocks: 3,
            indexedRecords: 0,
            privateStateValues: 0,
            expectedBlobs: 0,
            importedBlobs: 0,
          },
        };
      case "com.atproto.identity.submitPlcOperation": {
        // The PDS itself submits the operation to the directory.
        const did = decodeJwt(headers.authorization.slice(7)).sub;
        directory.set(did, [...directory.get(did), body.operation]);
        return {};
      }
      default:
        return {};
    }
  }
  return {
    accounts,
    violations,
    hiddenDomains,
    failNext: (method, answer) =>
      unavailable.set(
        method,
        answer ?? { status: 503, body: { error: "UpstreamFailure" } },
      ),
    /** The next call takes effect, but the caller gets a 503. */
    loseReply: (method) => lostReply.add(method),
    async answer(request) {
      const { method, query, body } = request;
      verify("request", method, () =>
        body === undefined
          ? protocol.assertValidXrpcParams(method, Object.fromEntries(query))
          : protocol.assertValidXrpcInput(method, body),
      );
      // A method made unavailable answers once as a PDS that is down would.
      if (unavailable.has(method)) {
        const refusal = unavailable.get(method);
        unavailable.delete(method);
        return refusal;
      }
      const answer = await reply(request);
      if (lostReply.delete(method))
        return { status: 503, body: { error: "UpstreamFailure" } };
      if ((answer.status ?? 200) < 400)
        verify("answer", method, () =>
          protocol.assertValidXrpcOutput(method, answer.body ?? {}),
        );
      return answer;
    },
  };
}
