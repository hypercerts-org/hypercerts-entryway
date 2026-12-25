import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JoseKey, Keyset } from "@atproto/oauth-provider/provider";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

const read = (path) =>
  JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"));
const pkg = read("package.json");
const lock = read("package-lock.json");

/**
 * Names that may resolve to more than one install path in Entryway's graph
 * (everything reachable from the root dependencies except @atproto/pds), each
 * with the reason it is accepted. A new name is a possible second instance of
 * a class Entryway exchanges between packages: review it before listing it.
 */
const reviewedDuplicates = {
  "@atproto/common": "pre-existing; under @did-plc/* only",
  "@atproto/crypto": "pre-existing; under @did-plc/* only",
  "@atproto/lex-cbor":
    "lex-resolver and its siblings nest a newer copy beside the root one because the recorded @atproto/pds needs it; they encode and decode bytes, and no class instance crosses",
  "@atproto/lexicon":
    "oauth-client nests a newer copy under its nested xrpc; Entryway uses @atproto/xrpc-server only for service JWT signing/verification, and no class instance crosses",
  "@atproto/repo":
    "lex-resolver nests a newer copy beside the root one because the recorded @atproto/pds needs it; Entryway's own repository code uses only the root copy",
  "@atproto/xrpc":
    "oauth-client nests a newer copy beside the root one required by @atproto/xrpc-server; Entryway uses @atproto/xrpc-server only for service JWT signing/verification, and no class instance crosses",
  jose: "pre-existing nested copy",
  multiformats: "pre-existing nested copy",
  zod: "pre-existing; each @atproto package has its own zod 3",
};

/** Resolve a dependency the way Node does over the lock's package keys. */
function resolveFrom(path, name) {
  let base = path;
  for (;;) {
    const candidate = `${base}${base ? "/" : ""}node_modules/${name}`;
    if (lock.packages[candidate]) return candidate;
    const cut = base.lastIndexOf("/node_modules/");
    if (cut !== -1) base = base.slice(0, cut);
    else if (base.startsWith("node_modules/")) base = "";
    else return null;
  }
}

function entrywayInstalls() {
  const seen = new Set();
  const queue = [];
  for (const name of Object.keys(pkg.dependencies)) {
    if (name === "@atproto/pds") continue;
    queue.push(resolveFrom("", name));
  }
  while (queue.length > 0) {
    const path = queue.pop();
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const entry = lock.packages[path];
    for (const group of [
      entry.dependencies,
      entry.optionalDependencies,
      entry.peerDependencies,
    ]) {
      for (const name of Object.keys(group ?? {})) {
        queue.push(resolveFrom(path, name));
      }
    }
  }
  return seen;
}

test("Entryway's dependency graph has no unreviewed duplicate instance", () => {
  const byName = new Map();
  for (const path of entrywayInstalls()) {
    const name = path.slice(path.lastIndexOf("node_modules/") + 13);
    if (
      !/^@atproto(-labs)?\//.test(name) &&
      !/^(jose|zod|multiformats)$/.test(name)
    )
      continue;
    byName.set(name, [...(byName.get(name) ?? []), path]);
  }
  const duplicated = [...byName]
    .filter(([, paths]) => paths.length > 1)
    .map(([name]) => name)
    .sort();
  assert.deepEqual(duplicated, Object.keys(reviewedDuplicates).sort());
});

test("the issuer's key class and keyset agree on error classes", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk = { ...(await exportJWK(privateKey)), kid: "k1", alg: "ES256" };
  const key = await JoseKey.fromJWK(jwk);
  const keyset = new Keyset([key]);
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: "k1" })
    .setIssuer("https://issuer.test")
    .setIssuedAt(now - 7200)
    .setExpirationTime(now - 3600)
    .sign(privateKey);
  await assert.rejects(
    () => keyset.verifyJwt(token),
    (error) => error.code === "ERR_JWT_EXPIRED",
  );
});
