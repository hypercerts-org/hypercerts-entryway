import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPdsRegistryVerifier } from "../../dist/src/pds/registry-targets.mjs";
import { registryPdsFetch } from "../../dist/src/pds/registry-transport.mjs";
import { checkPdsOutbound } from "../../dist/src/pds/registry-check.mjs";

/** Metadata `resource` the fixture publishes for the current mode. */
function fixtureResource({ mode, origin }) {
  if (mode === "staged-valid") return `${origin}/staged/resource`;
  if (mode === "staged-mismatch") return `${origin}/other`;
  return origin;
}

function answerTransportRequest(state, req, res) {
  state.transportHits++;
  assert.equal(req.headers.authorization, "Bearer disposable-fixture");
  if (state.mode === "transport-204" || state.mode === "transport-205") {
    res.writeHead(Number(state.mode.slice(-3)));
    res.end();
  } else if (state.mode === "transport-redirect") {
    res.writeHead(302, { location: "/redirect-target" });
    res.end();
  } else {
    res.end(Buffer.alloc(100000));
  }
}

/** Serves the describeServer endpoint; returns false when the mode falls
 * through to the generic metadata answer. */
function answerDescribeServer(state, res) {
  if (state.mode.startsWith("staged-")) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ did: "did:web:fixture.test" }));
  } else if (state.mode === "redirect") {
    res.writeHead(302, { location: "/redirect-target" });
    res.end();
  } else if (state.mode === "oversized") {
    res.end("x".repeat(65_537));
  } else if (state.mode !== "timeout") {
    return false;
  }
  return true;
}

function answerFixtureRequest(state, req, res) {
  if (req.url === "/transport") {
    answerTransportRequest(state, req, res);
    return;
  }
  if (req.url === "/redirect-target") {
    state.redirectHits++;
    res.end("{}");
    return;
  }
  if (req.url.startsWith("/xrpc/com.atproto.admin.getAccountInfos")) {
    state.adminHits++;
    res.end('{"infos":[]}');
    return;
  }
  if (
    req.url === "/xrpc/com.atproto.server.describeServer" &&
    answerDescribeServer(state, res)
  )
    return;
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      resource: fixtureResource(state),
      authorization_servers: ["https://issuer.example"],
    }),
  );
}

if (process.argv.includes("--client")) {
  const origin = process.env.PDS_TEST_ORIGIN;
  if (process.env.PDS_TEST_MODE.startsWith("transport-")) {
    const mode = process.env.PDS_TEST_MODE;
    const verifier = {
      targets: new Map([
        [origin, [mode === "transport-wrong-ip" ? "127.0.0.2" : "127.0.0.1"]],
      ]),
      ca:
        mode === "transport-wrong-ca"
          ? Buffer.from("invalid CA")
          : readFileSync(process.env.PDS_TEST_CA_FILE),
    };
    const request = () =>
      registryPdsFetch(
        `${origin}/transport`,
        {
          headers: { authorization: "Bearer disposable-fixture" },
          signal: AbortSignal.timeout(3000),
        },
        verifier,
        150000,
      );
    if (mode === "transport-204" || mode === "transport-205") {
      const response = await request();
      assert.equal(response.status, Number(mode.slice(-3)));
      assert.equal((await response.arrayBuffer()).byteLength, 0);
    } else if (mode === "transport-good") {
      const response = await request();
      assert.equal((await response.arrayBuffer()).byteLength, 100000);
    } else await assert.rejects(request());
  } else {
    const result = await checkPdsOutbound(
      {
        hostId: "fixture",
        revision: 1,
        serviceDid: "did:web:fixture.test",
        publicUrl: process.env.PDS_TEST_MODE.startsWith("staged-")
          ? `${origin}/staged/resource`
          : `${origin}/`,
        internalUrl: `${origin}/`,
        stagedIncomingMigration:
          process.env.PDS_TEST_MODE.startsWith("staged-"),
        order: 1,
      },
      "https://issuer.example",
      "fixture-password",
      {
        targets: new Map([[origin, ["127.0.0.1"]]]),
        ca: readFileSync(process.env.PDS_TEST_CA_FILE),
      },
    );
    const expected = {
      redirect: "unexpected-status",
      oversized: "invalid-response",
      timeout: "network-error",
      hostname: "network-error",
      "staged-valid": "ok",
      "staged-mismatch": "metadata-mismatch",
    }[process.env.PDS_TEST_MODE];
    assert.equal(result.reason, expected);
    assert.equal(
      result.adminAttempted,
      process.env.PDS_TEST_MODE === "staged-valid",
    );
  }
} else {
  const directory = mkdtempSync(join(tmpdir(), "entryway-tls-fixture-"));
  try {
    const key = join(directory, "key.pem"),
      certificate = join(directory, "cert.pem");
    execFileSync(
      "/usr/bin/openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-keyout",
        key,
        "-out",
        certificate,
        "-days",
        "1",
        "-subj",
        "/CN=fixture.test",
        "-addext",
        "subjectAltName=DNS:fixture.test",
      ],
      { stdio: "ignore" },
    );
    const state = {
      mode: "",
      origin: "",
      redirectHits: 0,
      adminHits: 0,
      transportHits: 0,
    };
    const server = https.createServer(
      { key: readFileSync(key), cert: readFileSync(certificate) },
      (req, res) => answerFixtureRequest(state, req, res),
    );
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `https://fixture.test:${server.address().port}`;
    state.origin = origin;
    const targetsFile = join(directory, "targets.json"),
      alternateCa = join(directory, "alternate.pem");
    writeFileSync(
      targetsFile,
      JSON.stringify({
        [origin]: ["127.0.0.1"],
        "https://other.example": ["192.0.2.1"],
      }),
      { mode: 0o600 },
    );
    const policy = await loadPdsRegistryVerifier(targetsFile, certificate);
    const revision = { publicUrl: origin, internalUrl: origin };
    const fingerprint = policy.policyFor(revision);
    writeFileSync(
      targetsFile,
      JSON.stringify({
        "https://other.example": ["192.0.2.1"],
        [origin]: ["127.0.0.1"],
      }),
    );
    assert.equal(
      (await loadPdsRegistryVerifier(targetsFile, certificate)).policyFor(
        revision,
      ),
      fingerprint,
    );
    writeFileSync(
      targetsFile,
      JSON.stringify({
        [origin]: ["127.0.0.1"],
        "https://other.example": ["192.0.2.2"],
      }),
    );
    assert.equal(
      (await loadPdsRegistryVerifier(targetsFile, certificate)).policyFor(
        revision,
      ),
      fingerprint,
    );
    writeFileSync(
      targetsFile,
      JSON.stringify({
        [origin]: ["127.0.0.2"],
        "https://other.example": ["192.0.2.2"],
      }),
    );
    assert.notEqual(
      (await loadPdsRegistryVerifier(targetsFile, certificate)).policyFor(
        revision,
      ),
      fingerprint,
    );
    writeFileSync(
      targetsFile,
      JSON.stringify({
        [origin]: ["127.0.0.1"],
        "https://other.example": ["192.0.2.2"],
      }),
    );
    writeFileSync(
      alternateCa,
      Buffer.concat([readFileSync(certificate), Buffer.from("\n")]),
    );
    // The CA bundle is not part of the policy; TLS checks it on every dial.
    assert.equal(
      (await loadPdsRegistryVerifier(targetsFile, alternateCa)).policyFor(
        revision,
      ),
      fingerprint,
    );
    await assert.rejects(
      loadPdsRegistryVerifier(targetsFile, undefined),
      /InvalidPdsRegistryVerifier/,
    );
    try {
      for (const mode of [
        "redirect",
        "oversized",
        "timeout",
        "hostname",
        "staged-valid",
        "staged-mismatch",
        "transport-good",
        "transport-204",
        "transport-205",
        "transport-wrong-ca",
        "transport-wrong-host",
        "transport-wrong-ip",
        "transport-redirect",
      ]) {
        state.mode = mode;
        const child = spawn(
          process.execPath,
          ["tests/atmosphere/registry-network-safety.mjs", "--client"],
          {
            env: {
              ...process.env,
              PDS_TEST_CA_FILE: certificate,
              PDS_TEST_ORIGIN:
                mode === "hostname" || mode === "transport-wrong-host"
                  ? origin.replace("fixture.test", "other.test")
                  : origin,
              PDS_TEST_MODE: mode,
            },
            stdio: "ignore",
          },
        );
        const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
        const code = await new Promise((resolve) =>
          child.once("exit", resolve),
        );
        clearTimeout(timer);
        assert.equal(code, 0);
      }
      assert.equal(state.redirectHits, 0);
      assert.equal(state.adminHits, 1);
      assert.equal(state.transportHits, 4);
      console.log(
        "registry network: redirect, response bound and deadline controls passed",
      );
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
