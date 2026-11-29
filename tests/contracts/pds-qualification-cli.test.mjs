import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(
  new URL("../../scripts/pds-registry.mjs", import.meta.url),
);
const grant = `ewq_${"A".repeat(43)}`;
const operator = `ewqo_${"a".repeat(64)}`;
const request = {
  requestKey: "request-cli-fixture",
  revision: 3,
  method: "com.atproto.server.createAccount",
  intentDigest: `sha256:${"a".repeat(64)}`,
};
const attemptId = "6850c56f-6971-45e8-9d80-84877a274ed5";
const expiresAt = 123;
const mockFetch = `data:text/javascript,${encodeURIComponent(`
  import assert from "node:assert/strict";
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), "https://entryway.example/admin/pds-registry/hosts/candidate/qualification");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.authorization, ${JSON.stringify(`Basic ${Buffer.from(`qualification:${operator}`).toString("base64")}`)});
    assert.deepEqual(JSON.parse(options.body), ${JSON.stringify(request)});
    const pending = process.env.CLI_FIXTURE_STATE === "possibly-dispatched";
    return Response.json({ scope: { ...JSON.parse(options.body), purpose: "staged-qualification", attemptId: ${JSON.stringify(attemptId)}, deployment: { hostId: "candidate" } }, state: pending ? "possibly-dispatched" : "issued", expiresAt: ${expiresAt}, ...(pending ? {} : { grant: ${JSON.stringify(grant)} }) });
  };
`)}`;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "pds-qualify-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authFile = join(directory, "qualification-operator");
  const requestFile = join(directory, "request");
  const grantFile = join(directory, "grant");
  await writeFile(authFile, operator, { mode: 0o600 });
  await writeFile(requestFile, JSON.stringify(request), { mode: 0o600 });
  return {
    grantFile,
    run: (state = "issued") =>
      spawnSync(
        process.execPath,
        [
          "--import",
          mockFetch,
          script,
          "qualify",
          "--url",
          "https://entryway.example",
          "--host",
          "candidate",
          "--auth-file",
          authFile,
          "--request-file",
          requestFile,
          "--grant-file",
          grantFile,
        ],
        {
          encoding: "utf8",
          timeout: 3000,
          env: { ...process.env, CLI_FIXTURE_STATE: state },
        },
      ),
  };
}

test("pds-registry qualify saves the grant privately and never overwrites or prints it", async (t) => {
  const { grantFile, run } = await fixture(t);
  const issued = run();
  assert.equal(issued.status, 0);
  assert.equal(issued.stderr, "");
  assert.deepEqual(JSON.parse(issued.stdout), {
    attemptId,
    state: "issued",
    expiresAt,
    grantSaved: true,
  });
  const saved = await readFile(grantFile, "utf8");
  assert.equal(JSON.parse(saved).grant, grant);
  assert.equal((await stat(grantFile)).mode & 0o777, 0o600);
  const existing = run();
  assert.equal(existing.status, 1);
  assert.equal(existing.stdout, "");
  assert.ok(!existing.stderr.includes(grant));
  assert.equal(await readFile(grantFile, "utf8"), saved);
});

test("pds-registry qualify reports an existing possibly dispatched attempt without a grant", async (t) => {
  const { grantFile, run } = await fixture(t);
  const existing = run("possibly-dispatched");
  assert.equal(existing.status, 1);
  assert.equal(existing.stderr, "");
  assert.deepEqual(JSON.parse(existing.stdout), {
    attemptId,
    state: "possibly-dispatched",
    expiresAt,
    grantSaved: false,
  });
  await assert.rejects(stat(grantFile), { code: "ENOENT" });
});
