import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { call, errorName, json } from "./incoming-journey.mjs";
import {
  destinationRepoStatus,
  inviteFields,
  plcData,
} from "./incoming-failures.mjs";
import { waitForMailpitCode } from "./mailpit.mjs";

// Shared by the registry gates (placement and mode change). Nothing here reads
// the sandbox at import time. Only statuses and error names are returned for a
// refused call, never a body.

/** A unique account label: lower-case letters and digits; a handle label is at most 18 characters, so keep the prefix to 10. */
export const accountLabel = (prefix) =>
  `${prefix}${randomUUID().replaceAll("-", "").slice(0, 8)}`;

/**
 * An emailed signup code requested and read, ready to be spent by one XRPC
 * `createAccount`. Without `pdsId` the service chooses the host (implicit
 * placement, as the browser form always does); with one it must use exactly
 * that host or refuse. `headers` are added to every request to the
 * issuer (the two-node ingress reads its pinning headers from them). `submit`
 * returns the status, the error name and, on success, the new account's DID
 * and session. `email` and `handle` default to ones derived from `label`; pass
 * them when a browser journey must sign in as that address afterwards.
 */
export async function prepareXrpcSignup(
  config,
  access,
  {
    label,
    email = `${label}@example.com`,
    handle = `${label}${config.handleDomains[0]}`,
    headers = {},
  },
) {
  const password = `Placement-${randomUUID()}`;
  const since = Date.now();
  const requested = await fetch(
    new URL("/xrpc/org.hypercerts.entryway.signup.requestCode", config.issuer),
    {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ email }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  expect(requested.status, "signup code request status").toBe(200);
  const { code } = await waitForMailpitCode({
    recipient: email,
    since,
    baseUrl: access?.mailpitUrl,
  });
  const inviteForm = await inviteFields(config);
  return {
    email,
    handle,
    password,
    async submit({ pdsId, inviteCode } = {}) {
      const response = await fetch(
        new URL("/xrpc/com.atproto.server.createAccount", config.issuer),
        {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            email,
            handle,
            password,
            verificationCode: code,
            ...(pdsId === undefined ? {} : { pdsId }),
            ...inviteForm,
            ...(inviteCode === undefined ? {} : { inviteCode }),
          }),
          redirect: "error",
          signal: AbortSignal.timeout(60_000),
        },
      );
      const content = Buffer.from(await response.arrayBuffer());
      return {
        status: response.status,
        error: errorName({ content }),
        email,
        handle,
        password,
        body: response.ok ? json({ content }) : undefined,
      };
    },
  };
}

/** An XRPC `createAccount` after an emailed signup code (see prepareXrpcSignup). */
export async function xrpcSignup(config, access, { label, pdsId, headers }) {
  const prepared = await prepareXrpcSignup(config, access, { label, headers });
  return prepared.submit({ pdsId });
}

const hostUrl = (config, hostId) => {
  const host = config.pds.find((item) => item.id === hostId);
  expect(host, `fixture host ${hostId}`).toBeTruthy();
  return host.url;
};

/**
 * Which fixture hosts hold a repository for the DID (status 200 of
 * `getRepoStatus`), by host id. Hosts named in `skip` are not asked (a stopped
 * host cannot answer).
 */
export async function hostsHolding(config, did, { skip = [] } = {}) {
  const holding = [];
  for (const { id } of config.pds) {
    if (skip.includes(id)) continue;
    const { status } = await destinationRepoStatus(hostUrl(config, id), did);
    if (status === 200) holding.push(id);
  }
  return holding;
}

/** The DID's PLC `atproto_pds` endpoint is the given host's public URL. */
export async function expectPlcHost(config, access, did, hostId) {
  const data = await plcData(access, did);
  expect(data.services.atproto_pds.endpoint).toBe(hostUrl(config, hostId));
}

/** No fixture host named in `hosts` answers for this handle's repository. */
export async function expectNoRepositoryForHandle(config, handle, hosts) {
  for (const id of hosts) {
    const response = await call(
      hostUrl(config, id),
      "com.atproto.repo.describeRepo",
      { params: { repo: handle } },
    );
    expect(response.status, `${id} describeRepo for a refused handle`).not.toBe(
      200,
    );
  }
}

/** A session at Entryway with the saved handle and password (a new token each call). */
export async function createSession(config, { handle, password }) {
  const response = await call(
    config.issuer,
    "com.atproto.server.createSession",
    {
      body: { identifier: handle, password },
    },
  );
  const session = json(response);
  return {
    status: response.status,
    did: session.did,
    accessJwt: session.accessJwt,
  };
}
