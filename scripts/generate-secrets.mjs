#!/usr/bin/env node
// Prints a consistent set of deployment secrets as NAME=value lines on
// stdout. The PLC recovery private key is not one of them: it goes to stderr,
// because that key must stay offline for the life of the deployment.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Secp256k1Keypair } from "@atproto/crypto";

const privateHex = async (key) =>
  Buffer.from(await key.export()).toString("hex");

/**
 * Generate every secret a deployment sets once and keeps afterwards.
 * `variables` holds the stdout NAME=value pairs; `notes` holds stderr lines.
 */
export async function generateSecrets() {
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "secp256k1",
  });
  const jwtJwk = { ...privateKey.export({ format: "jwk" }), alg: "ES256K" };
  const jwtKey = await Secp256k1Keypair.import(
    Buffer.from(jwtJwk.d, "base64url"),
  );
  const rotation = await Secp256k1Keypair.create({ exportable: true });
  const recovery = await Secp256k1Keypair.create({ exportable: true });
  const adminUcan = await Secp256k1Keypair.create({ exportable: true });
  const keyId = `key-${new Date().getUTCFullYear()}`;
  return {
    variables: {
      JWT_SIGNING_KEY_JWK: JSON.stringify(jwtJwk),
      JWT_PUBLIC_KEY_HEX: jwtKey.publicKeyStr("hex"),
      PLC_ROTATION_KEY_HEX: await privateHex(rotation),
      PLC_ROTATION_KEY_DID: rotation.did(),
      PLC_RECOVERY_KEY_DID: recovery.did(),
      OAUTH_DPOP_SECRET: randomBytes(32).toString("hex"),
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      ADMIN_PASSWORD: randomBytes(32).toString("hex"),
      ADMIN_UCAN_SIGNING_KEY: await privateHex(adminUcan),
      PDS_REGISTRY_KEYRING: JSON.stringify({
        activeKeyId: keyId,
        keys: { [keyId]: randomBytes(32).toString("base64") },
      }),
    },
    notes: [
      "PLC recovery private key: store it offline; never set it on the service.",
      await privateHex(recovery),
    ],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { variables, notes } = await generateSecrets();
  for (const [name, value] of Object.entries(variables))
    process.stdout.write(`${name}=${value}\n`);
  for (const note of notes) process.stderr.write(`${note}\n`);
}
