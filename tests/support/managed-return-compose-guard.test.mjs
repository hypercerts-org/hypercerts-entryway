import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { hermeticDockerEnv } from "./helpers/hermetic-docker-env.mjs";
import test from "node:test";

// Mirrors the launcher: an unguessable 24-character private directory.
function privateAllocation(root) {
  const path = join(
    root,
    "tests/.runtime",
    `managed-return-${randomBytes(12).toString("hex")}`,
  );
  mkdirSync(path, { mode: 0o700 });
  return path;
}

const source = resolve(import.meta.dirname, "../..");
const mutation = /\b(up|down|kill|start|restart|rm|stop|run|build)\b/;
const token = "c".repeat(64);

// A fake Docker daemon; MODE selects the hostile or occupied condition.
const dockerMock = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2); fs.appendFileSync(process.env.LOG, args.join(' ') + '\\n');
const mode = process.env.MODE, project = process.env.PROJECT;
const ownLabels = (kind, key) => ({'com.docker.compose.project': mode === 'foreign-label' ? 'foreign' : project, ['com.docker.compose.' + kind]: key});
if (args.includes('context') && args.includes('inspect')) console.log('unix:///run/user/1000/docker.sock');
else if (args.includes('info')) console.log('["name=rootless"]');
else if (args.includes('config')) {
  if (mode === 'config-error') process.exit(1);
  const sandbox = process.env.SANDBOX;
  const bind = mode === 'foreign-bind' ? '/etc' : sandbox + '/state';
  console.log(JSON.stringify({name: project, secrets: {s: 'PRIVATE-CONTENT'},
    services: {entryway: {container_name: project + '-entryway-1', volumes: [{type: 'volume', source: 'data'}, {type: 'bind', source: bind}]}},
    volumes: {data: {name: mode === 'external' ? 'foreign_data' : project + '_data', external: mode === 'external'}},
    networks: {default: {name: project + '_default'}}}));
} else if (args.includes('ls')) {
  const kind = args[args.indexOf('ls') - 1];
  if (mode === 'list-error') process.exit(1);
  if (kind === 'volume' && ['foreign-label'].includes(mode)) console.log(project + '_data');
  if (kind === 'volume' && mode === 'stray-labeled' && args.some((a) => a.startsWith('label='))) console.log(project + '_stray');
  if (kind === 'container' && mode === 'foreign-container') console.log('foreign-app');
  if (kind === 'container' && mode === 'foreign-container' && args.some((a) => a.startsWith('label='))) console.log('foreign-app');
} else if (args.includes('inspect')) {
  const kind = args[args.indexOf('inspect') - 1];
  console.log(JSON.stringify([kind === 'container' ? {Config: {Labels: ownLabels('service', 'entryway')}} : {Labels: ownLabels('volume', 'data')}]));
} else process.exit(1);
`;

function allocation(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "return-compose-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of [
    "tests/support",
    "tests/.runtime",
    "tests/atmosphere/stacks",
    "bin",
  ])
    mkdirSync(join(root, path), { recursive: true });
  for (const file of [
    "managed-return-owner-guard.mjs",
    "managed-return-compose-guard.mjs",
    "executable-path.mjs",
    "run-managed-return-restart.sh",
    "operational-common.sh",
    "rootless-docker.sh",
  ])
    copyFileSync(
      join(source, "tests/support", file),
      join(root, "tests/support", file),
    );
  const dir = privateAllocation(root);
  const sandbox = join(dir, "atmosphereinabox");
  mkdirSync(join(sandbox, "state"), { recursive: true });
  writeFileSync(join(sandbox, "compose.yaml"), "services: {}\n");
  const project = `hypercerts-entryway-group-${createHash("sha256").update(basename(dir)).digest("hex").slice(0, 32)}`;
  writeFileSync(
    join(sandbox, "state/manifest.json"),
    JSON.stringify({ project }),
  );
  const manifest = join(dir, "managed-return-owner.json");
  writeFileSync(manifest, JSON.stringify({ project, sandbox, token }), {
    mode: 0o600,
  });
  writeFileSync(join(root, "bin/docker"), dockerMock, { mode: 0o755 });
  return { root, sandbox, project, manifest };
}

function environment(
  { root, sandbox, project, manifest },
  mode,
  log,
  extra = {},
) {
  return hermeticDockerEnv({
    PATH: `${join(root, "bin")}:${process.env.PATH}`,
    ENTRYWAY_DOCKER_BIN: join(root, "bin/docker"),
    LOG: log,
    MODE: mode,
    PROJECT: project,
    SANDBOX: sandbox,
    SANDBOX_CHECKOUT: sandbox,
    SANDBOX_PROJECT: project,
    ACCEPTANCE_REPORT_DIR: join(root, "tests/artifacts", project),
    MANAGED_RETURN_OWNER_MANIFEST: manifest,
    MANAGED_RETURN_ALLOCATION_TOKEN: token,
    ENTRYWAY_TRANSFER_HISTORY: "1",
    MANAGED_RETURN_FAULT_CONFIG: "/app/artifacts/fixture/fault-config.json",
    ...extra,
  });
}

const modes = [
  "foreign-bind",
  "external",
  "foreign-label",
  "stray-labeled",
  "foreign-container",
  "config-error",
  "list-error",
];

test("guard accepts only an owned rendered model and never exposes config", (t) => {
  const owned = allocation(t);
  const guard = join(
    owned.root,
    "tests/support/managed-return-compose-guard.mjs",
  );
  for (const mode of ["owned", ...modes]) {
    const log = join(owned.root, `${mode}.log`);
    const result = spawnSync(
      process.execPath,
      [guard, "rootless", owned.project, owned.sandbox, owned.root, "base"],
      { encoding: "utf8", env: environment(owned, mode, log) },
    );
    assert.equal(result.status === 0, mode === "owned", mode);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE-CONTENT/);
    assert.doesNotMatch(readFileSync(log, "utf8"), mutation, mode);
  }
});

test("guard rejects the wrong Docker context before any Docker command", (t) => {
  const owned = allocation(t);
  const log = join(owned.root, "context.log");
  const result = spawnSync(
    process.execPath,
    [
      join(owned.root, "tests/support/managed-return-compose-guard.mjs"),
      "default",
      owned.project,
      owned.sandbox,
      owned.root,
      "base",
    ],
    { encoding: "utf8", env: environment(owned, "owned", log) },
  );
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(log), false);
});

test("guard rejects a missing, relative or non-executable Docker path before any spawn", (t) => {
  const owned = allocation(t);
  const plain = join(owned.root, "not-executable");
  writeFileSync(plain, "#!/bin/sh\n", { mode: 0o644 });
  for (const binary of [
    undefined,
    "",
    "docker",
    "bin/docker",
    join(owned.root, "absent"),
    plain,
    owned.root,
  ]) {
    const log = join(owned.root, "path.log");
    const env = environment(owned, "owned", log);
    if (binary === undefined) delete env.ENTRYWAY_DOCKER_BIN;
    else env.ENTRYWAY_DOCKER_BIN = binary;
    const result = spawnSync(
      process.execPath,
      [
        join(owned.root, "tests/support/managed-return-compose-guard.mjs"),
        "rootless",
        owned.project,
        owned.sandbox,
        owned.root,
        "base",
      ],
      { encoding: "utf8", env },
    );
    assert.notEqual(result.status, 0, String(binary));
    assert.equal(existsSync(log), false, String(binary));
  }
});

test("real restart entry point issues no mutation for foreign or occupied models, or without the token", (t) => {
  for (const mode of modes) {
    const owned = allocation(t);
    const log = join(owned.root, "entry.log");
    const result = spawnSync(
      "bash",
      [join(owned.root, "tests/support/run-managed-return-restart.sh")],
      { encoding: "utf8", env: environment(owned, mode, log), timeout: 30000 },
    );
    assert.notEqual(result.status, 0, mode + result.stderr);
    assert.match(
      readFileSync(log, "utf8"),
      /config/,
      mode + result.stderr + result.stdout,
    );
    assert.doesNotMatch(readFileSync(log, "utf8"), mutation, mode);
    assert.equal(
      existsSync(
        join(
          owned.root,
          "tests/artifacts",
          owned.project,
          "managed-return-fixture",
        ),
      ),
      false,
    );
  }
  const owned = allocation(t);
  const log = join(owned.root, "tokenless.log");
  const env = environment(owned, "owned", log);
  delete env.MANAGED_RETURN_ALLOCATION_TOKEN;
  const result = spawnSync(
    "bash",
    [join(owned.root, "tests/support/run-managed-return-restart.sh")],
    { encoding: "utf8", env },
  );
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Missing managed-return allocation ownership/);
  assert.equal(existsSync(log), false);
});
