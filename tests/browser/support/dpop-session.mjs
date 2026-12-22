import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { exportJWK, importJWK, SignJWT } from "jose";

export async function proof(jwk, url, method, nonce, token, claims = {}) {
  const alg = jwk.alg ?? (jwk.crv === "P-256" ? "ES256" : "ES256K");
  const key = await importJWK(jwk, alg);
  const publicKey = await exportJWK(createPublicKey(key));
  return new SignJWT({
    jti: randomUUID(),
    iat: Math.floor(Date.now() / 1000),
    htm: method,
    htu: url,
    ...(nonce ? { nonce } : {}),
    ...(token
      ? { ath: createHash("sha256").update(token).digest("base64url") }
      : {}),
    ...claims,
  })
    .setProtectedHeader({ typ: "dpop+jwt", alg, jwk: publicKey })
    .sign(key);
}

export async function refresh({ config, nodes, db, client, session, role }) {
  const url = `${config.issuer}/oauth/token`;
  const clientId = `${config.clientUrl}/client-metadata${client === "secondary" ? "-secondary" : ""}.json`;
  const jwk = await db.get("client:keys", client);
  const key = await importJWK(jwk, "ES256");
  let nonce;
  for (let attempt = 0; attempt < 2; attempt++) {
    const now = Math.floor(Date.now() / 1000);
    const assertion = await new SignJWT({
      iss: clientId,
      sub: clientId,
      aud: config.issuer,
      iat: now,
      exp: now + 60,
      jti: randomUUID(),
    })
      .setProtectedHeader({ alg: "ES256", kid: jwk.kid, typ: "JWT" })
      .sign(key);
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...nodes.headers(role),
        "content-type": "application/x-www-form-urlencoded",
        dpop: await proof(session.dpopJwk, url, "POST", nonce),
      },
      body: new URLSearchParams({
        client_id: clientId,
        client_assertion_type:
          "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: assertion,
        grant_type: "refresh_token",
        refresh_token: session.tokenSet.refresh_token,
      }),
    });
    nodes.expectServed(response, `${client} refresh`);
    const body = await response.json();
    nonce = response.headers.get("dpop-nonce");
    if (body.error === "use_dpop_nonce" && attempt === 0) continue;
    return { response, body };
  }
  throw Error("DPoP nonce negotiation failed");
}

export async function write({ config, session, did, token, label }) {
  const endpoint = `${config.pds[0].url}/xrpc/com.atproto.repo.createRecord`;
  let nonce;
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `DPoP ${token}`,
        dpop: await proof(session.dpopJwk, endpoint, "POST", nonce, token),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        repo: did,
        collection: "org.hypercerts.spike.note",
        validate: false,
        record: {
          $type: "org.hypercerts.spike.note",
          text: label,
          createdAt: new Date().toISOString(),
        },
      }),
    });
    nonce = response.headers.get("dpop-nonce");
    if (response.status === 401 && nonce && attempt === 0) continue;
    return response;
  }
  throw Error("PDS DPoP nonce negotiation failed");
}
