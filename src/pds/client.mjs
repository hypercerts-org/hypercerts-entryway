import { registryPdsFetch } from "./registry-transport.mjs";
import { readXrpcResponse } from "./xrpc-response.js";

/** Bounded XRPC for a registry-owned target with pinned TLS and dial address.
 * The transport defaults to the pinned registry transport; only tests inject a
 * controlled one. */
export async function registryXrpc(
  url,
  nsid,
  body,
  authorization,
  verifier,
  transport = registryPdsFetch,
) {
  const res = await transport(
    new URL(`/xrpc/${nsid}`, url),
    {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(authorization ? { authorization } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    },
    verifier,
    1024 * 1024,
  );
  return readXrpcResponse(res, url, nsid);
}
