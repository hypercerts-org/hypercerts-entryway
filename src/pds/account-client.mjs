import { cidForCbor } from "@atproto/common";
import { noExternalResult } from "../accounts/operation-ownership.js";
import { randomBytes } from "node:crypto";
import { importJWK, SignJWT } from "jose";

import { registryXrpc } from "./client.mjs";
import { authorizeRegistryAttempt } from "./registry-policy.mjs";
import { registryPdsTarget, registryPdsFetch } from "./registry-transport.mjs";
import { rejectedPlcSubmission } from "./xrpc-response.js";

export async function createPdsAccountClient({
  db,
  config,
  accounts,
  registryTransport = registryPdsFetch,
}) {
  const jwtKey = await importJWK(config.jwtJwk, "ES256K");
  const internalAccess = async (row, audience) => {
    const aud = audience ?? (await accounts.pdsFor(row)).did;
    const issuedAt = Math.floor(Date.now() / 1000);
    return new SignJWT({ scope: "com.atproto.access" })
      .setProtectedHeader({ alg: "ES256K", typ: "at+jwt" })
      .setSubject(row.did)
      .setAudience(aud)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + 30)
      .setJti(randomBytes(16).toString("hex"))
      .sign(jwtKey);
  };
  const pdsCall = async (row, nsid, body) => {
    const pds = await accounts.pdsFor(row);
    registryPdsTarget(
      new URL(`/xrpc/${nsid}`, pds.internalUrl),
      accounts.registryVerifier,
      1024 * 1024,
    );
    const send = async () => {
      await accounts.pdsFor(row);
      return registryXrpc(
        pds.internalUrl,
        nsid,
        body,
        `Bearer ${await internalAccess(row, pds.did)}`,
        accounts.registryVerifier,
        registryTransport,
      );
    };
    if (body === undefined) return send();
    const dispatch =
      nsid === "com.atproto.identity.submitPlcOperation"
        ? accounts.ownership.dispatchPlcSubmission
        : (input, callbacks) =>
            accounts.ownership.dispatch(
              { ...input, step: nsid, method: nsid },
              callbacks,
            );
    return dispatch(
      {
        target: pds.url ?? pds.internalUrl,
        intent: body,
        authorizeAttempt: authorizeRegistryAttempt(
          db,
          accounts.placement,
          accounts.registryVerifier,
          pds,
        ),
      },
      {
        ...noExternalResult,
        send,
        rejection: (error) =>
          rejectedPlcSubmission(error, pds.internalUrl, body.operation),
        observe: async () => {
          if (nsid !== "com.atproto.identity.submitPlcOperation")
            return { state: "diverged" };
          const current = (
            await cidForCbor(await accounts.plcClient.getLastOp(row.did))
          ).toString();
          const expected = (await cidForCbor(body.operation)).toString();
          return {
            state:
              current === expected
                ? "applied"
                : current === body.operation.prev
                  ? "unapplied"
                  : "diverged",
            result: {},
          };
        },
      },
    );
  };
  return { pdsCall, internalAccess };
}
