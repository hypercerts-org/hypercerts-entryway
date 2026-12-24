import { createAdminAuth } from "../../dist/src/features/admin/auth.js";

// The console's own OAuth client against stand-ins for the PLC directory, the
// PDSes and the authorization servers, without a network. Each authorization
// server signs in whatever DID it is asked for.

export const ROGUE = "https://rogue.example.org";

const json = (body, status = 200) =>
  Response.json(body, {
    status,
    headers: { "content-type": "application/json" },
  });

/** `documents` maps a DID to the PDS origin that its document names, and
 * `namedBy` maps a PDS origin to the authorization server that the PDS names.
 * `pages` maps an authorization server to the origin of its sign-in page, when
 * that is another one. `beforeToken` runs before each token is issued, and
 * `beforeRevoked` before a revocation is answered. `requested` lists the origins
 * of all requests, and `revoked` the revoked tokens, each `<server> for <DID>`. */
export function createSignInNetwork({ plcUrl }) {
  const documents = new Map();
  const namedBy = new Map();
  const pages = new Map();
  const revoked = [];
  const requested = [];
  const network = {
    documents,
    namedBy,
    pages,
    revoked,
    requested,
    beforeToken: null,
    beforeRevoked: null,
  };
  // By `request_uri`: what was asked at an authorization server.
  const requests = new Map();

  const metadataOf = (issuer) => ({
    issuer,
    authorization_endpoint: `${pages.get(issuer) ?? issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    pushed_authorization_request_endpoint: `${issuer}/oauth/par`,
    require_pushed_authorization_requests: true,
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    dpop_signing_alg_values_supported: ["ES256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["atproto"],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
  });
  const answer = async (request) => {
    const url = new URL(request.url);
    requested.push(url.origin);
    if (url.origin === new URL(plcUrl).origin) {
      const did = decodeURIComponent(url.pathname.slice(1));
      return new Response(
        JSON.stringify({
          id: did,
          alsoKnownAs: ["at://admin.example.org"],
          service: [
            {
              id: "#atproto_pds",
              type: "AtprotoPersonalDataServer",
              serviceEndpoint: documents.get(did),
            },
          ],
        }),
        { headers: { "content-type": "application/did+ld+json" } },
      );
    }
    const issuer = url.origin;
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource":
        return json({
          resource: issuer,
          authorization_servers: [namedBy.get(issuer)],
        });
      case "/.well-known/oauth-authorization-server":
        return json(metadataOf(issuer));
      case "/oauth/par": {
        const form = new URLSearchParams(await request.text());
        const id = `urn:request:${requests.size}`;
        requests.set(id, { issuer, state: form.get("state") });
        return json({ request_uri: id, expires_in: 60 }, 201);
      }
      case "/oauth/token": {
        const did = new URLSearchParams(await request.text()).get("code");
        await network.beforeToken?.();
        return json({
          access_token: `${issuer} for ${did}`,
          token_type: "DPoP",
          sub: did,
          scope: "atproto",
          expires_in: 60,
        });
      }
      case "/oauth/revoke":
        revoked.push(new URLSearchParams(await request.text()).get("token"));
        await network.beforeRevoked?.();
        return json({});
      default:
        return json({ error: "NotFound" }, 404);
    }
  };
  network.fetch = (input, init) => answer(new Request(input, init));
  network.requestOf = (redirectUrl) =>
    requests.get(redirectUrl.searchParams.get("request_uri"));
  return network;
}

/** Signs the DID in to the console, from the form to the callback. The code is
 * the DID itself, so the server at which the sign-in ends answers for it. With
 * a `handle`, that is typed into the form instead, and leads to the DID. With
 * `sameBrowser` false, the callback comes without the cookies of the form.
 * Answers with what the callback answered and the cookies that were left. */
export async function signInToConsole({
  network,
  config,
  adminStore,
  did,
  handle,
  sameBrowser = true,
}) {
  const auth = createAdminAuth({
    config,
    adminStore,
    fetchImpl: network.fetch,
    handleResolver: {
      resolve: async (asked) => (asked === handle ? did : undefined),
    },
  });
  const cookies = new Map();
  const res = {
    cookie: (name, value) => cookies.set(name, value),
    clearCookie: (name) => cookies.delete(name),
  };
  const { redirectUrl } = await auth.beginLogin(handle ?? did, res);
  if (!sameBrowser) cookies.clear();
  const { issuer, state } = network.requestOf(redirectUrl);
  const query = new URLSearchParams({ code: did, state, iss: issuer });
  const outcome = await auth.completeCallback(
    {
      headers: {
        cookie: [...cookies].map((pair) => pair.join("=")).join("; "),
      },
      originalUrl: `/admin/oauth/callback?${query}`,
    },
    res,
  );
  return { ...outcome, cookies };
}
