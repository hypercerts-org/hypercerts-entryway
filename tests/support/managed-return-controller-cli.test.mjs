// Offline contract checks for maintainers authoring the managed-return controller.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const cli = new URL("./managed-return-controller-cli.mjs", import.meta.url);
const ready = {
  did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
  predecessor: "fixture-predecessor",
  signingKey: "did:key:zfixture",
  endpoint: "https://pds.example",
};
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "managed-return-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, "service.json");
  writeFileSync(
    config,
    JSON.stringify({
      plcUrl: "https://plc.example",
      adminPassword: "fixture-private-value",
    }),
    { mode: 0o600 },
  );
  writeFileSync(join(directory, "ready.json"), JSON.stringify(ready), {
    mode: 0o600,
  });
  const invoke = (phase = "arm", run = "fixture-run") =>
    spawnSync(process.execPath, [cli.pathname, phase, directory, run], {
      env: { ...process.env, SERVICE_CONFIG_PATH: config },
      encoding: "utf8",
    });
  return { directory, config, invoke };
}

test("controller arm publishes the bound configuration and one safe ready marker", (t) => {
  const { directory, invoke } = fixture(t);
  const result = invoke();
  assert.equal(result.status, 0, result.stderr);
  const armed = JSON.parse(readFileSync(join(directory, "armed.json"), "utf8"));
  const fault = JSON.parse(
    readFileSync(join(directory, "fault-config.json"), "utf8"),
  );
  assert.deepEqual(armed, {
    did: ready.did,
    predecessor: ready.predecessor,
    armed: true,
  });
  assert.deepEqual(fault, {
    directory,
    origin: "https://plc.example",
    ...ready,
    holdMs: 300000,
  });
  const counter = JSON.parse(
    readFileSync(join(directory, "plc-return-sends.json"), "utf8"),
  );
  assert.equal(counter.sendCount, 0);
  assert.match(counter.binding, /^[a-f0-9]{64}$/);
  assert.equal(
    JSON.stringify({ armed, fault }).includes("fixture-private-value"),
    false,
  );
  assert.notEqual(invoke().status, 0, "markers must not be overwritten");
  assert.equal(
    readdirSync(directory).some((name) => name.startsWith(".controller-")),
    false,
  );
});

test("controller refuses invalid phases, runs and ready tuples before arming", (t) => {
  const { directory, config, invoke } = fixture(t);
  assert.notEqual(invoke("unknown").status, 0);
  assert.notEqual(invoke("arm", "../foreign").status, 0);
  writeFileSync(
    join(directory, "ready.json"),
    JSON.stringify({ ...ready, unexpected: "value" }),
  );
  assert.notEqual(invoke().status, 0);
  writeFileSync(join(directory, "ready.json"), JSON.stringify(ready));
  writeFileSync(
    config,
    JSON.stringify({ plcUrl: "https://plc.example/foreign" }),
  );
  assert.notEqual(invoke().status, 0);
  assert.deepEqual(readdirSync(directory).sort(), [
    "ready.json",
    "service.json",
  ]);
});
