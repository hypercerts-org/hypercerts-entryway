// Lifecycle cases for the departure-facts group (plan 013a §4, unit B0-U2a).
// The real launcher, owner guard, snapshot script and runner run against a
// stubbed Docker, git, deno and python: no sandbox, daemon or network is used.
// The build and leg slots are the unit's stubs (tests/support/departure-facts-
// {build,leg}.mjs), switched on by DEPARTURE_FACTS_SLOT_STUB=1.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { hermeticDockerEnv } from "./helpers/hermetic-docker-env.mjs";
import { RECEIPT_STATEMENTS } from "./helpers/departure-facts.mjs";

const root = resolve(import.meta.dirname, "../..");
const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
const realPython = spawnSync("which", ["python3"], {
  encoding: "utf8",
}).stdout.trim();
const pdsRelease = JSON.parse(
  readFileSync(join(root, "tests/atmosphere/pds-release.json"), "utf8"),
);
const SECRET = "sk-live-SIDECAR-SECRET-0123456789";
const HEAD = "a".repeat(40);
const TOKEN_LABEL = "com.hypercerts.entryway.departure-facts-helper";
const hex64 = (digit) => digit.repeat(64);

function stubs(bin) {
  const script = (name, content) =>
    writeFileSync(join(bin, name), `#!/bin/bash\n${content}\n`, {
      mode: 0o755,
    });
  script(
    "git",
    `if [[ "$1" == clone ]]; then
  mkdir -p "\${@: -1}/.git" "\${@: -1}/compose"
  printf 'services:\\n  pds:\\n    image: ${pdsRelease.image}\\n' > "\${@: -1}/compose/pds.yaml"
  exit 0
fi
if [[ "$*" == *'checkout --quiet --detach'* ]]; then exit 0; fi
if [[ "$*" == "-C $MOCK_ROOT rev-parse HEAD" ]]; then
  if [[ "$MODE" == head-drift && -f "$MOCK_DIR/restored" ]]; then printf '%s\\n' ${"b".repeat(40)}; else printf '%s\\n' ${HEAD}; fi
  exit 0
fi
if [[ "$*" == "-C $MOCK_ROOT status --porcelain"* ]]; then
  if [[ "$MODE" == dirty-tree && -f "$MOCK_DIR/restored" ]]; then echo ' M tests/local.sh'; fi
  exit 0
fi
if [[ "$*" == *'rev-parse HEAD'* ]]; then echo 79ece7b6a381195cc9d9db51befae1d98f497531; exit 0; fi
exec "${realGit}" "$@"`,
  );
  script(
    "python3",
    `if [[ "$1" == */tests/atmosphere/install.py || "$1" == */tests/atmosphere/stage_image.py ]]; then exit 0; fi
exec "${realPython}" "$@"`,
  );
  script(
    "node",
    `case "$1" in */tests/atmosphere/validate-access.mjs) exit 0;; */tests/atmosphere/project-incoming-access.mjs) echo '{}'; exit 0;; esac
exec "${process.execPath}" "$@"`,
  );
  script(
    "deno",
    `echo "deno $* db=\${DATABASE_BACKEND-unset} url=\${DATABASE_URL-unset} mode=\${DEPLOYMENT_MODE-unset} late=\${ENTRYWAY_LATE_CUTOVER-unset} history=\${ENTRYWAY_TRANSFER_HISTORY-unset}" >> "$MOCK_LOG"
if [[ "$*" == *'sandbox create'* ]]; then
  mkdir -p "$SANDBOX_CHECKOUT/state"
  printf '{"project":"%s"}' "$SANDBOX_PROJECT" > "$SANDBOX_CHECKOUT/state/manifest.json"
  printf 'state-secret-material' > "$SANDBOX_CHECKOUT/state/pds3.secrets.json"
  touch "$SANDBOX_CHECKOUT/compose.yaml"
fi
[[ "$*" != *'access --json'* ]] || echo '{"network":{"httpsGatewayAddress":"127.0.0.1"}}'
exit 0`,
  );
  // Compose resources of the project. Containers and volumes persist until
  // "down" ran; "restored" appears when a restore helper extracted an archive.
  const services = {
    pds1: [pdsRelease.image, hex64("1")],
    pds2: [pdsRelease.image, hex64("1")],
    pds3: [pdsRelease.image, hex64("1")],
    plc: ["plc-image:latest", hex64("2")],
    "plc-db": ["postgres:db-image", hex64("3")],
    entryway: ["PROJECT:local", hex64("4")],
    "mail-capture": ["mail-image:latest", hex64("5")],
  };
  const serviceCase = Object.entries(services)
    .map(
      ([name, [image, id]]) => `    cid-${name})
      image=${image}; id=sha256:${id}
      case "$MODE:$restored:${name}" in
        pds-drift:1:pds2) id=sha256:${hex64("9")};;
        plc-drift:1:plc) id=sha256:${hex64("9")};;
        db-drift:1:plc-db) id=sha256:${hex64("9")};;
        local-rebuilt:1:entryway) id=sha256:${hex64("8")};;
      esac
      echo "$SANDBOX_PROJECT|${name}|\${image/PROJECT/$SANDBOX_PROJECT}|$id";;`,
    )
    .join("\n");
  script(
    "docker",
    `printf '%s\\n' "$*" >> "$MOCK_LOG"
restored=0; [[ ! -f "$MOCK_DIR/restored" ]] || restored=1
projects='${Object.keys(services)
      .map((s) => `cid-${s}`)
      .join(" ")}'
volumes="cluster1-data entryway-data plc-db mail-capture-data"
case "$*" in
 *'context inspect'*) echo unix:///run/user/1000/docker.sock; exit 0;;
 *'info --format'*) echo '["name=rootless"]'; exit 0;;
 *'container ls --all'*) [[ "$MODE" != collision ]] || echo stopped-container; exit 0;;
 *' stop '*) [[ "$MODE" == running-at-capture ]] || rm -f "$MOCK_DIR/running"; exit 0;;
 *'ps --all --quiet --filter label=${TOKEN_LABEL}='*)
   [[ -f "$MOCK_DIR/helper-left" ]] && echo helper-left-container; exit 0;;
 *' rm --force helper-left-container'*) rm -f "$MOCK_DIR/helper-left"; exit 0;;
 *'ps --all --quiet'*) [[ -f "$MOCK_DIR/down" ]] || echo "$projects" | tr ' ' '\\n'; exit 0;;
 *'ps --quiet'*) [[ ! -f "$MOCK_DIR/running" ]] || echo "$projects" | tr ' ' '\\n'; exit 0;;
 *'com.docker.compose.service'*)
   case "\${@: -1}" in
${serviceCase}
   esac; exit 0;;
 *'network ls --quiet'*) echo network-id-1; exit 0;;
 *'network inspect'*)
   count=0; [[ ! -f "$MOCK_DIR/net-count" ]] || read -r count < "$MOCK_DIR/net-count"; count=$((count + 1)); echo "$count" > "$MOCK_DIR/net-count"
   if (( count == 2 )); then
     dir=$(echo "$MOCK_ROOT"/tests/.runtime/departure-facts-*/bundle)
     case "$MODE" in
       state-tampered) echo tampered >> "$SANDBOX_CHECKOUT/state/pds3.secrets.json";;
       archive-tampered) echo tampered >> "$dir/archives/volume-cluster1-data.tar";;
       manifest-secret) sed -i 's/"project": *"[^"]*"/"project":"${SECRET}"/' "$dir/manifest.json";;
       manifest-head) sed -i 's/"worktreeHead": *"[^"]*"/"worktreeHead":"${"c".repeat(40)}"/' "$dir/manifest.json";;
       extra-volume) touch "$MOCK_DIR/extra";;
     esac
   fi
   if [[ "$MODE" == subnet-changed && $count -ge 2 ]]; then echo '10.9.9.0/24 '; else echo '10.8.1.0/24 '; fi; exit 0;;
 *'volume ls --quiet'*)
   for v in $volumes; do echo "\${SANDBOX_PROJECT}_$v"; done
   [[ "$MODE" != foreign-volume ]] || echo foreign_data
   [[ ! -f "$MOCK_DIR/extra" ]] || echo "\${SANDBOX_PROJECT}_extra-data"
   exit 0;;
 *'volume inspect'*)
   name="\${@: -1}"
   case "$name" in
     foreign_data) echo 'other-project|data';;
     \${SANDBOX_PROJECT}_*) echo "$SANDBOX_PROJECT|\${name#\${SANDBOX_PROJECT}_}";;
     *) echo '|';;
   esac; exit 0;;
 *' run --rm --pull never '*)
   archive=''; vol=''; prev=''
   for arg in "$@"; do
     if [[ "$prev" == -v ]]; then
       case "$arg" in *:/archive*) archive="\${arg%%:*}";; *:/volume*) vol="\${arg%%:*}";; esac
     fi
     prev="$arg"
   done
   short="\${vol#\${SANDBOX_PROJECT}_}"
   [[ "$MODE" != helper-left ]] || touch "$MOCK_DIR/helper-left"
   if [[ "$*" == *'tar -c'* ]]; then
     printf 'archive-of-%s' "$short" > "$archive/volume-$short.tar"
   else
     touch "$MOCK_DIR/restored"
   fi
   tree=$(printf '%s' "$short" | sha256sum | cut -d' ' -f1)
   [[ "$MODE" != restore-mismatch || ! "$*" == *'tar -x'* ]] || tree=$(printf '0%.0s' {1..64})
   echo "files=7 tree=$tree"; exit 0;;
 *'image inspect'*'{{json .Id}}'*)
   case "\${@: -1}" in
     ${pdsRelease.image}) echo '"sha256:${hex64("1")}"';;
     *-browser:local) echo '"sha256:${hex64("6")}"';;
     *) exit 1;;
   esac; exit 0;;
 *'image ls'*) [[ ! -f "$MOCK_DIR/started" || -f "$MOCK_DIR/removed" ]] || echo image-id; exit 0;;
 *'image rm'*) touch "$MOCK_DIR/removed"; exit 0;;
 *'compose'*' down '*) touch "$MOCK_DIR/down"; exit 0;;
 *'compose'*' up '*) touch "$MOCK_DIR/started" "$MOCK_DIR/running"; exit 0;;
 *'compose'*' run '*'prepare-registry.mjs'*)
   if [[ "$restored" == 1 && "$MODE" != targets-updated ]]; then echo registry-targets=unchanged; else echo registry-targets=updated; fi; exit 0;;
 *'compose'*' restart '*) exit 0;;
 *'compose'*' run '*'enroll-registry.mjs associate'*)
   if [[ "$MODE" == targets-changed-code && "$restored" == 1 ]]; then echo 'code=REGISTRY_TARGETS_CHANGED: recorded verifier policy no longer matches' >&2; exit 1; fi
   if [[ "$restored" == 1 ]]; then echo 'registry-enroll phase=registry-serving hosts=3 activated=false'; else echo 'registry-enroll phase=registry-serving hosts=3 activated=true'; fi; exit 0;;
 *'compose'*' run '*'enroll-registry.mjs enable'*) echo 'registry-enroll phase=registry-serving hosts=3 enabled=3'; exit 0;;
 *' create '*) echo pds-container; exit 0;;
 *' cp '*)
   printf '{"dependencies":{"@atproto/pds":"${pdsRelease.atprotoPdsVersion}"}}' > "\${@: -1}"; exit 0;;
 *'inspect'*'-plc-1 --format {{.Image}}'*) echo sha256:${hex64("2")}; exit 0;;
 *'image inspect'*'.RepoDigests'*) echo plc@sha256:${hex64("f")}; exit 0;;
 *'image inspect'*) echo pds-image; exit 0;;
 *'inspect'*'-1 --format {{.Image}}'*) echo pds-image; exit 0;;
esac
exit 0`,
  );
}

function newHarness(mode, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "departure-facts-"));
  const bin = join(dir, "bin");
  const marks = join(dir, "marks");
  mkdirSync(bin);
  mkdirSync(marks);
  const foreign = join(dir, "foreign");
  mkdirSync(foreign);
  writeFileSync(join(foreign, "sentinel"), "safe");
  stubs(bin);
  const log = join(dir, "calls");
  const env = hermeticDockerEnv({
    PATH: `${bin}:${process.env.PATH}`,
    MOCK_LOG: log,
    MOCK_DIR: dir,
    MOCK_ROOT: root,
    MODE: mode,
    DEPARTURE_FACTS_SLOT_STUB: "1",
    DEPARTURE_FACTS_STUB_MARK_DIR: marks,
    DEPARTURE_FACTS_STUB_SIDECAR: SECRET,
    // Inherited selectors the group must discard.
    SANDBOX_PROJECT: "hypercerts-entryway-foreign",
    SANDBOX_CHECKOUT: foreign,
    ACCEPTANCE_REPORT_DIR: join(foreign, "reports"),
    DATABASE_BACKEND: "postgresql",
    DATABASE_URL: "postgresql://foreign/db",
    DEPLOYMENT_MODE: "multi-node",
    ENTRYWAY_LATE_CUTOVER: "1",
    ENTRYWAY_TRANSFER_HISTORY: "1",
    ...extraEnv,
  });
  return { dir, marks, foreign, log, env };
}

// Collects everything that must stay free of the sidecar secret and removes
// the run's leftovers from the repository's ignored directories.
function settle(harness, result) {
  const calls = existsSync(harness.log)
    ? readFileSync(harness.log, "utf8")
    : "";
  const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}\n${calls}`;
  const owners = new Set(
    [
      ...text.matchAll(/tests\/\.runtime\/(departure-facts-[A-Za-z0-9]{24})/g),
    ].map((m) => join(root, "tests/.runtime", m[1])),
  );
  const reports = [...text.matchAll(/reports: (\S+)/g)].map((m) => m[1]);
  let artifacts = "";
  const gather = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) gather(full);
      else artifacts += readFileSync(full, "utf8") + "\n";
    }
  };
  for (const report of reports) if (existsSync(report)) gather(report);
  const state = {
    calls,
    out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    artifacts,
    owners: [...owners],
    reports,
    leaked:
      (text + artifacts).includes(SECRET) ||
      // A parser message quotes the first characters of its input.
      (text + artifacts).includes(SECRET.slice(0, 10)),
  };
  assert.equal(readFileSync(join(harness.foreign, "sentinel"), "utf8"), "safe");
  assert.doesNotMatch(calls, /hypercerts-entryway-foreign/);
  assert.doesNotMatch(calls, /(?:compose|sandbox)[^\n]*postgresql:\/\/foreign/);
  return state;
}

function dispose(harness, state) {
  for (const owner of state.owners)
    rmSync(owner, { recursive: true, force: true });
  for (const report of state.reports)
    rmSync(report, { recursive: true, force: true });
  rmSync(harness.dir, { recursive: true, force: true });
}

function run(mode, { command = ["departure-facts"], env = {} } = {}) {
  const harness = newHarness(mode, env);
  const result = spawnSync("bash", [join(root, "tests/local.sh"), ...command], {
    encoding: "utf8",
    timeout: 120000,
    env: harness.env,
  });
  const state = settle(harness, result);
  return { harness, result, state };
}

function finish(context) {
  dispose(context.harness, context.state);
}

const order = (text, ...needles) => {
  let from = -1;
  for (const needle of needles) {
    const at = text.indexOf(needle, from + 1);
    assert.ok(at > from, `expected "${needle}" after position ${from}`);
    from = at;
  }
};
const PHASES = [
  "departure-facts phase=build status=started",
  "departure-facts phase=capture status=started",
  "departure-facts phase=restore status=started",
  "departure-facts phase=gate status=started",
  "departure-facts phase=legs status=started",
  "departure-facts phase=receipts status=started",
  "departure-facts phase=teardown status=started",
];

test("a clean run keeps the phase order, the stock profile and an owned teardown", () => {
  const ctx = run("success");
  try {
    const { result, state } = ctx;
    assert.equal(result.status, 0, state.out);
    order(state.out, ...PHASES);
    // Stock profile, SQLite, no inherited selector reaches the sandbox.
    assert.match(state.calls, /sandbox create[^\n]*late=unset history=unset/);
    assert.match(
      state.calls,
      /sandbox up --build db=sqlite url=unset mode=single-node/,
    );
    // `up` ran twice: the build's and the restore's, both unchanged.
    assert.equal((state.calls.match(/sandbox up --build/g) ?? []).length, 2);
    // Capture stopped containers; nothing removed the network or a container.
    const firstDown = state.calls.search(/compose .* down /);
    const stop = state.calls.indexOf(" stop ");
    assert.ok(stop > 0 && stop < firstDown);
    assert.doesNotMatch(
      state.calls.slice(0, firstDown),
      / network rm | volume rm | rm --force | container rm |compose [^\n]* down /,
    );
    assert.match(state.calls, /compose .* down --volumes --remove-orphans/);
    assert.match(state.out, /disposable-checkout=absent/);
    assert.match(state.out, /departure-facts leg=A exit=0/);
    assert.match(state.out, /departure-facts leg=B exit=0/);
    assert.match(state.out, /departure-facts leg=X exit=0/);
    assert.equal(state.leaked, false);
    for (const owner of state.owners) assert.equal(existsSync(owner), false);
    assert.ok(state.owners.length >= 1);
    // The restore gate result and statements 9-11 reach the receipt, tokens only.
    assert.match(
      state.artifacts,
      new RegExp(RECEIPT_STATEMENTS[2].slice(0, 60)),
    );
    assert.match(
      state.artifacts,
      /restore-gate image name=entryway class=local result=same/,
    );
    assert.match(
      state.artifacts,
      /restore-gate image name=pds1 class=reference-pds result=same/,
    );
    assert.match(
      state.artifacts,
      /bundle-volume name=cluster1-data digest=sha256:[0-9a-f]{64}/,
    );
  } finally {
    finish(ctx);
  }
});

test("every helper container is labelled, removed on exit and confined to this project's labelled volumes", () => {
  const ctx = run("success");
  try {
    const { state } = ctx;
    const helpers = state.calls
      .split("\n")
      .filter((l) => l.includes(" run --rm --pull never "));
    assert.ok(
      helpers.length >= 8,
      "capture and restore each ran a helper per volume",
    );
    const project = state.calls.match(
      /--project-name (hypercerts-entryway-[0-9a-f]{32}) /,
    )[1];
    const labelled = new Set(
      ["cluster1-data", "entryway-data", "plc-db", "mail-capture-data"].map(
        (v) => `${project}_${v}`,
      ),
    );
    for (const line of helpers) {
      assert.match(line, /--rm /);
      assert.match(line, /--network none /);
      assert.match(line, new RegExp(`--label ${TOKEN_LABEL}=[0-9a-f]{64} `));
      const sources = [...line.matchAll(/ -v ([^:\s]+):\/volume/g)].map(
        (m) => m[1],
      );
      assert.equal(sources.length, 1);
      assert.ok(labelled.has(sources[0]), `unlabelled volume ${sources[0]}`);
    }
    // Every volume operation was preceded by a label read of that volume.
    for (const volume of labelled)
      assert.match(
        state.calls,
        new RegExp(`volume inspect [^\\n]*${volume}\\n`),
      );
    // No helper container is listed as left over after either verb or the teardown.
    assert.match(
      state.calls,
      new RegExp(`ps --all --quiet --filter label=${TOKEN_LABEL}=[0-9a-f]{64}`),
    );
    assert.doesNotMatch(state.calls, /rm --force helper-left/);
  } finally {
    finish(ctx);
  }
});

test("a volume whose Compose label is not this project's stops the capture before any archive", () => {
  const ctx = run("foreign-volume");
  try {
    const { result, state } = ctx;
    assert.notEqual(result.status, 0);
    assert.match(state.out, /code=DEPARTURE_FACTS_VOLUME_LABEL/);
    assert.doesNotMatch(state.calls, / run --rm --pull never /);
    assert.doesNotMatch(state.calls, /foreign_data:/);
    assert.doesNotMatch(state.out, /departure-facts phase=restore/);
    // The failed capture still tears down the owned project.
    assert.match(state.calls, /compose .* down --volumes/);
    assert.equal(state.leaked, false);
  } finally {
    finish(ctx);
  }
});

test("capture is refused while a project container still runs, and nothing is removed", () => {
  const ctx = run("running-at-capture");
  try {
    const { result, state } = ctx;
    assert.notEqual(result.status, 0);
    assert.match(state.out, /code=DEPARTURE_FACTS_CONTAINERS_RUNNING/);
    assert.doesNotMatch(state.calls, / run --rm --pull never /);
    assert.doesNotMatch(
      state.out,
      /departure-facts phase=restore status=started/,
    );
    const beforeTeardown = state.calls.slice(
      0,
      state.calls.search(/compose .* down /),
    );
    assert.doesNotMatch(
      beforeTeardown,
      / network rm | volume rm | rm --force | container rm |compose [^\n]* down /,
    );
  } finally {
    finish(ctx);
  }
});

test("a helper container that survives its run fails the verb and is removed by its label", () => {
  const ctx = run("helper-left");
  try {
    const { result, state } = ctx;
    assert.notEqual(result.status, 0);
    assert.match(state.out, /code=DEPARTURE_FACTS_HELPER_LEFT/);
    assert.match(state.calls, /rm --force helper-left-container/);
  } finally {
    finish(ctx);
  }
});

for (const [mode, code] of [
  ["state-tampered", "DEPARTURE_FACTS_STATE_DIGEST"],
  ["archive-tampered", "DEPARTURE_FACTS_ARCHIVE_DIGEST"],
  ["subnet-changed", "DEPARTURE_FACTS_NETWORK"],
  ["extra-volume", "DEPARTURE_FACTS_VOLUME_SET"],
]) {
  test(`restore is refused (${mode}) before any volume is emptied or the sandbox restarts`, () => {
    const ctx = run(mode);
    try {
      const { result, state } = ctx;
      assert.notEqual(result.status, 0);
      assert.match(state.out, new RegExp(`code=${code}`));
      assert.doesNotMatch(state.calls, /tar -x/);
      assert.equal((state.calls.match(/sandbox up --build/g) ?? []).length, 1);
      assert.doesNotMatch(
        state.out,
        /departure-facts phase=gate status=started/,
      );
      assert.doesNotMatch(
        state.out,
        /departure-facts phase=legs status=started/,
      );
      assert.equal(state.leaked, false);
    } finally {
      finish(ctx);
    }
  });
}

test("a manifest the validator rejects is refused by field path and never echoes a value", () => {
  const ctx = run("manifest-secret");
  try {
    const { result, state } = ctx;
    assert.notEqual(result.status, 0);
    assert.match(state.out, /code=DEPARTURE_FACTS_MANIFEST/);
    assert.match(state.out, /manifest\.project: invalid/);
    assert.equal(state.leaked, false);
    assert.doesNotMatch(state.out, /departure-facts phase=legs status=started/);
  } finally {
    finish(ctx);
  }
});

test("a restore whose extracted volume differs from the capture fails the run", () => {
  const ctx = run("restore-mismatch");
  try {
    const { result, state } = ctx;
    assert.notEqual(result.status, 0);
    assert.match(state.out, /code=DEPARTURE_FACTS_VOLUME_RESTORE/);
    assert.doesNotMatch(state.out, /departure-facts phase=legs status=started/);
  } finally {
    finish(ctx);
  }
});

for (const mode of ["targets-updated", "targets-changed-code"]) {
  test(`registry targets changed after the restore (${mode}) fail the run before the gate`, () => {
    const ctx = run(mode);
    try {
      const { result, state } = ctx;
      assert.notEqual(result.status, 0);
      assert.match(state.out, /code=DEPARTURE_FACTS_REGISTRY_TARGETS/);
      assert.doesNotMatch(
        state.out,
        /departure-facts phase=gate status=started/,
      );
      assert.doesNotMatch(
        state.out,
        /departure-facts phase=legs status=started/,
      );
      assert.match(state.out, /departure-facts phase=teardown status=started/);
    } finally {
      finish(ctx);
    }
  });
}

// F-2 (decision 2026-12-06-b0-d2b-d2d): `up` rebuilds worktree images, so the
// gate re-checks every image against the build's record.
for (const [mode, name, cls] of [
  ["pds-drift", "pds2", "reference-pds"],
  ["plc-drift", "plc", "pulled"],
  ["db-drift", "plc-db", "pulled"],
]) {
  test(`gate fails when the ${cls} image ${name} differs after the restore`, () => {
    const ctx = run(mode);
    try {
      const { result, state } = ctx;
      assert.notEqual(result.status, 0);
      assert.match(
        state.out,
        new RegExp(
          `restore-gate image name=${name} class=${cls} result=different`,
        ),
      );
      assert.match(state.out, /code=DEPARTURE_FACTS_GATE/);
      assert.doesNotMatch(
        state.out,
        /departure-facts phase=legs status=started/,
      );
    } finally {
      finish(ctx);
    }
  });
}

test("a rebuilt local image with the same head and a clean tree passes and is recorded as rebuilt", () => {
  const ctx = run("local-rebuilt");
  try {
    const { result, state } = ctx;
    assert.equal(result.status, 0, state.out);
    assert.match(
      state.out,
      /restore-gate image name=entryway class=local result=rebuilt/,
    );
    assert.match(
      state.artifacts,
      /restore-gate image name=entryway class=local result=rebuilt/,
    );
    assert.match(
      state.artifacts,
      /restore-gate image name=pds1 class=reference-pds result=same/,
    );
  } finally {
    finish(ctx);
  }
});

test("a different worktree head or a dirty tree fails the restore gate", () => {
  for (const [mode, text] of [
    ["manifest-head", /restore-gate head=different/],
    ["dirty-tree", /restore-gate tree=dirty/],
  ]) {
    const ctx = run(mode);
    try {
      const { result, state } = ctx;
      assert.notEqual(result.status, 0, mode);
      assert.match(state.out, text, mode);
      assert.doesNotMatch(
        state.out,
        /departure-facts phase=legs status=started/,
        mode,
      );
    } finally {
      finish(ctx);
    }
  }
  // The owner guard refuses a head that moved after allocation, at the next step.
  const moved = run("head-drift");
  try {
    assert.notEqual(moved.result.status, 0);
    assert.match(moved.state.out, /Invalid departure-facts ownership/);
    assert.doesNotMatch(
      moved.state.out,
      /departure-facts phase=legs status=started/,
    );
  } finally {
    finish(moved);
  }
});

test("DID facts or account stages that differ from the manifest fail the gate", () => {
  const ctx = run("success", {
    env: { DEPARTURE_FACTS_STUB_OBSERVE_DRIFT: "1" },
  });
  try {
    assert.notEqual(ctx.result.status, 0);
    assert.match(ctx.state.out, /restore-gate dids=different/);
    assert.doesNotMatch(
      ctx.state.out,
      /departure-facts phase=legs status=started/,
    );
  } finally {
    finish(ctx);
  }
});

test("a failed departure is still captured, restored and gated; only leg X runs and the exit is non-zero", () => {
  const ctx = run("success", {
    env: { DEPARTURE_FACTS_STUB_DEPARTURE: "failed" },
  });
  try {
    const { result, state, harness } = ctx;
    assert.notEqual(result.status, 0);
    assert.match(state.out, /departure-facts departure=failed/);
    assert.match(state.out, /departure-facts captured volumes=/);
    assert.match(state.out, /restore-gate result=passed/);
    assert.match(state.out, /departure-facts leg=X exit=0/);
    assert.doesNotMatch(state.out, /departure-facts leg=[AB] /);
    assert.ok(existsSync(join(harness.marks, "done-X")));
    assert.equal(existsSync(join(harness.marks, "started-A")), false);
    assert.equal(existsSync(join(harness.marks, "started-B")), false);
    assert.match(state.out, /departure-facts phase=receipts status=started/);
    assert.match(state.out, /departure-facts phase=teardown status=started/);
  } finally {
    finish(ctx);
  }
});

test("a failed leg does not stop the others and the exit is non-zero", () => {
  const ctx = run("success", { env: { DEPARTURE_FACTS_STUB_LEG_FAIL: "B" } });
  try {
    const { result, state, harness } = ctx;
    assert.notEqual(result.status, 0);
    assert.match(state.out, /departure-facts leg=B exit=1/);
    assert.match(state.out, /departure-facts leg=A exit=0/);
    assert.match(state.out, /departure-facts leg=X exit=0/);
    assert.ok(existsSync(join(harness.marks, "done-A")));
    assert.ok(existsSync(join(harness.marks, "done-X")));
    assert.match(state.out, /departure-facts phase=receipts status=started/);
    assert.match(state.out, /departure-facts phase=teardown status=started/);
    for (const owner of state.owners) assert.equal(existsSync(owner), false);
  } finally {
    finish(ctx);
  }
});

test("a signal stops the legs' process groups and the group still tears down", async () => {
  const harness = newHarness("success", { DEPARTURE_FACTS_STUB_LEG_HANG: "1" });
  const child = spawn(
    "bash",
    [join(root, "tests/local.sh"), "departure-facts"],
    {
      env: harness.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const exited = new Promise((done) =>
    child.on("close", (code, signal) => done({ code, signal })),
  );
  try {
    for (
      let i = 0;
      i < 300 &&
      !["A", "B", "X"].every((g) =>
        existsSync(join(harness.marks, `started-${g}`)),
      );
      i++
    )
      await delay(100);
    assert.ok(
      ["A", "B", "X"].every((g) =>
        existsSync(join(harness.marks, `started-${g}`)),
      ),
      out,
    );
    process.kill(child.pid, "SIGTERM");
    const { code } = await Promise.race([
      exited,
      delay(60000).then(() => {
        process.kill(-child.pid, "SIGKILL");
        return { code: "timeout" };
      }),
    ]);
    assert.equal(code, 143, out);
    for (const g of ["A", "B", "X"])
      assert.ok(
        existsSync(join(harness.marks, `terminated-${g}`)),
        `leg ${g} was not stopped`,
      );
    order(
      out,
      "departure-facts phase=legs status=started",
      "departure-facts phase=teardown status=started",
    );
    const calls = readFileSync(harness.log, "utf8");
    assert.match(calls, /compose .* down --volumes --remove-orphans/);
    assert.match(out, /disposable-checkout=absent/);
  } finally {
    const result = { stdout: out, stderr: "" };
    const state = settle(harness, result);
    dispose(harness, state);
  }
});

test("the bundle is gone at exit; a failed run with the hold flag keeps it until released", () => {
  const plain = run("success", { env: { DEPARTURE_FACTS_STUB_LEG_FAIL: "A" } });
  try {
    for (const owner of plain.state.owners)
      assert.equal(existsSync(owner), false);
    assert.match(plain.state.out, /disposable-checkout=absent/);
  } finally {
    finish(plain);
  }
  const held = run("success", {
    env: {
      DEPARTURE_FACTS_STUB_LEG_FAIL: "A",
      DEPARTURE_FACTS_HOLD_BUNDLE: "1",
    },
  });
  try {
    assert.notEqual(held.result.status, 0);
    assert.match(held.state.out, /Held bundle for root-cause pass: \S+/);
    const [owner] = held.state.owners;
    assert.ok(existsSync(join(owner, "bundle/manifest.json")));
    assert.equal(statSync(join(owner, "bundle")).mode & 0o777, 0o700);
    assert.equal(
      statSync(join(owner, "bundle/manifest.json")).mode & 0o777,
      0o600,
    );
    assert.equal(
      statSync(join(owner, "bundle/sidecar.json")).mode & 0o777,
      0o600,
    );
    assert.doesNotMatch(held.state.calls, /compose .* down /);
    // The supervisor closes the pass: teardown and a verified absence.
    const released = spawnSync(
      "bash",
      [join(root, "tests/local.sh"), "departure-facts-release", owner],
      { encoding: "utf8", timeout: 60000, env: held.harness.env },
    );
    assert.equal(released.status, 0, released.stderr + released.stdout);
    assert.match(released.stdout, /bundle=absent/);
    assert.equal(existsSync(owner), false);
    const calls = readFileSync(held.harness.log, "utf8");
    assert.match(calls, /compose .* down --volumes --remove-orphans/);
  } finally {
    finish(held);
  }
});

function release(held, owner) {
  return spawnSync(
    "bash",
    [join(root, "tests/local.sh"), "departure-facts-release", owner],
    { encoding: "utf8", timeout: 60000, env: held.harness.env },
  );
}

test("capture ends by writing a private seal of digests only; a failed capture leaves none", () => {
  const held = run("success", {
    env: {
      DEPARTURE_FACTS_STUB_LEG_FAIL: "A",
      DEPARTURE_FACTS_HOLD_BUNDLE: "1",
    },
  });
  try {
    const [owner] = held.state.owners;
    const seal = join(owner, "seal.json");
    assert.equal(statSync(seal).mode & 0o777, 0o600);
    const text = readFileSync(seal, "utf8");
    const sealed = JSON.parse(text);
    assert.deepEqual(Object.keys(sealed).sort(), [
      "allocationHead",
      "buildSummary",
      "facts",
      "index",
      "manifest",
      "rowsBuild",
      "sidecar",
    ]);
    assert.equal(sealed.allocationHead, HEAD);
    const digest = (path) =>
      `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
    const bundle = join(owner, "bundle");
    assert.equal(sealed.manifest, digest(join(bundle, "manifest.json")));
    assert.equal(sealed.index, digest(join(bundle, "index.json")));
    assert.equal(sealed.sidecar, digest(join(bundle, "sidecar.json")));
    assert.equal(sealed.facts, digest(join(bundle, "facts.json")));
    const rows = join(held.state.reports[0], "receipts/rows-build.json");
    assert.equal(sealed.rowsBuild, digest(rows));
    const summary = join(bundle, "build-summary.json");
    assert.equal(
      sealed.buildSummary,
      existsSync(summary) ? digest(summary) : "absent",
    );
    // Written last: the manifest it covers was already final.
    assert.ok(
      statSync(seal).mtimeMs >= statSync(join(bundle, "manifest.json")).mtimeMs,
    );
    for (const value of Object.values(sealed))
      assert.match(value, /^(sha256:[0-9a-f]{64}|absent|[0-9a-f]{40})$/);
    assert.equal(text.includes(SECRET), false);
    assert.equal(held.state.leaked, false);
    assert.equal(release(held, owner).status, 0);
  } finally {
    finish(held);
  }
  for (const env of [
    { DEPARTURE_FACTS_STUB_SIDECAR_RAW: SECRET },
    { DEPARTURE_FACTS_STUB_SIDECAR_MODE: "644" },
  ]) {
    const failed = run("success", {
      env: { ...env, DEPARTURE_FACTS_HOLD_BUNDLE: "1" },
    });
    try {
      assert.notEqual(failed.result.status, 0);
      const [owner] = failed.state.owners;
      assert.equal(existsSync(join(owner, "seal.json")), false);
      assert.equal(existsSync(join(owner, "bundle/manifest.json")), false);
      assert.equal(failed.state.leaked, false);
      release(failed, owner);
    } finally {
      finish(failed);
    }
  }
});

test("a release of a directory that is not an owned allocation does nothing", () => {
  const harness = newHarness("success");
  const impostor = mkdtempSync(join(tmpdir(), "departure-facts-impostor-"));
  try {
    writeFileSync(join(impostor, "owner.json"), "{}", { mode: 0o600 });
    const result = spawnSync(
      "bash",
      [join(root, "tests/local.sh"), "departure-facts-release", impostor],
      { encoding: "utf8", timeout: 60000, env: harness.env },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid departure-facts ownership/);
    assert.equal(existsSync(join(impostor, "owner.json")), true);
    const calls = existsSync(harness.log)
      ? readFileSync(harness.log, "utf8")
      : "";
    assert.doesNotMatch(calls, / down | rm /);
  } finally {
    rmSync(impostor, { recursive: true, force: true });
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

test("a secret-looking sidecar value never reaches output, logs or artifacts", () => {
  const good = run("success");
  try {
    assert.equal(good.result.status, 0, good.state.out);
    assert.equal(good.state.leaked, false);
  } finally {
    finish(good);
  }
  // A malformed sidecar and an over-permissive one stop the capture with a fixed
  // code; parser messages quote their input, so they must never be printed.
  for (const env of [
    { DEPARTURE_FACTS_STUB_SIDECAR_RAW: SECRET },
    { DEPARTURE_FACTS_STUB_SIDECAR_MODE: "644" },
  ]) {
    const bad = run("success", { env });
    try {
      assert.notEqual(bad.result.status, 0);
      assert.match(bad.state.out, /code=DEPARTURE_FACTS_SIDECAR/);
      assert.equal(bad.state.leaked, false);
      assert.doesNotMatch(
        bad.state.out,
        /departure-facts phase=restore status=started/,
      );
    } finally {
      finish(bad);
    }
  }
});

test("direct internal invocation without the launcher's allocation is rejected before Docker", () => {
  const ctx = run("success", { command: ["_departure-facts-run"] });
  try {
    assert.equal(ctx.result.status, 2);
    assert.match(
      ctx.result.stderr,
      /Missing departure-facts allocation ownership/,
    );
    assert.equal(ctx.state.calls, "");
  } finally {
    finish(ctx);
  }
});

test("a forged owner manifest is rejected by the guard before the runner acts", () => {
  const harness = newHarness("success");
  const owner = mkdtempSync(join(root, "tests/.runtime/departure-facts-"));
  const checkout = join(owner, "atmosphereinabox");
  const marker = join(owner, "owner.json");
  try {
    mkdirSync(checkout);
    writeFileSync(
      marker,
      JSON.stringify({
        project: "hypercerts-entryway-forged",
        checkout,
        context: "rootless",
      }),
      { mode: 0o600 },
    );
    const result = spawnSync(
      "bash",
      [join(root, "tests/local.sh"), "_departure-facts-run"],
      {
        encoding: "utf8",
        env: {
          ...harness.env,
          SANDBOX_CHECKOUT: checkout,
          SANDBOX_PROJECT: "hypercerts-entryway-forged",
          ACCEPTANCE_REPORT_DIR: join(owner, "reports"),
          DEPARTURE_FACTS_OWNER_MANIFEST: marker,
          DEPARTURE_FACTS_ALLOCATION_TOKEN: randomBytes(32).toString("hex"),
        },
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid departure-facts ownership/);
    assert.equal(existsSync(join(owner, "reports")), false);
    assert.equal(existsSync(join(owner, "bundle")), false);
  } finally {
    rmSync(owner, { recursive: true, force: true });
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

function guardRun(args, token) {
  const harness = newHarness("success");
  const result = spawnSync(
    process.execPath,
    [join(root, "tests/support/departure-facts-owner-guard.mjs"), ...args],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        ENTRYWAY_GIT_BIN: realGit,
        DEPARTURE_FACTS_ALLOCATION_TOKEN: token,
      },
    },
  );
  rmSync(harness.dir, { recursive: true, force: true });
  return result;
}

test("the owner guard accepts exactly the launcher's allocation and refuses each deviation", () => {
  const name = `departure-facts-${randomBytes(12).toString("hex")}`;
  const owner = join(root, "tests/.runtime", name);
  mkdirSync(owner, { mode: 0o700 });
  const checkout = join(owner, "atmosphereinabox");
  const bundle = join(owner, "bundle");
  const marker = join(owner, "owner.json");
  const project = `hypercerts-entryway-${createHash("sha256").update(`${name}\n`).digest("hex").slice(0, 32)}`;
  const token = randomBytes(32).toString("hex");
  const head = spawnSync(realGit, ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).stdout.trim();
  const data = {
    runId: name,
    token,
    worktreeHead: head,
    context: "rootless",
    project,
    checkout,
    bundle,
  };
  const write = (value, mode = 0o600) => {
    rmSync(marker, { force: true });
    writeFileSync(marker, JSON.stringify(value), { mode });
    chmodSync(marker, mode);
  };
  try {
    mkdirSync(checkout);
    mkdirSync(bundle, { mode: 0o700 });
    write(data);
    const args = [root, marker, project, checkout, "rootless"];
    assert.equal(guardRun(args, token).status, 0);
    const refusals = {
      "wrong token": () => guardRun(args, randomBytes(32).toString("hex")),
      "no token": () => guardRun(args, ""),
      "wrong project": () =>
        guardRun(
          [root, marker, "hypercerts-entryway-other", checkout, "rootless"],
          token,
        ),
      "wrong context": () =>
        guardRun([root, marker, project, checkout, "default"], token),
      "wrong root": () =>
        guardRun(
          [join(root, "tests"), marker, project, checkout, "rootless"],
          token,
        ),
      "head moved": () => (
        write({ ...data, worktreeHead: "d".repeat(40) }),
        guardRun(args, token)
      ),
      "bundle elsewhere": () => (
        write({ ...data, bundle: join(owner, "other") }),
        guardRun(args, token)
      ),
      "run id differs": () => (
        write({ ...data, runId: "departure-facts-aaaaaaaaaaaaaaaaaaaaaaaa" }),
        guardRun(args, token)
      ),
      "marker mode": () => (write(data, 0o644), guardRun(args, token)),
    };
    for (const [label, attempt] of Object.entries(refusals)) {
      const result = attempt();
      assert.notEqual(result.status, 0, label);
      assert.match(result.stderr, /Invalid departure-facts ownership/, label);
      assert.doesNotMatch(
        result.stderr + result.stdout,
        new RegExp(token),
        label,
      );
      write(data);
    }
    chmodSync(owner, 0o755);
    assert.notEqual(guardRun(args, token).status, 0, "owner mode");
    chmodSync(owner, 0o700);
    rmSync(checkout, { recursive: true });
    symlinkSync(owner, checkout);
    assert.notEqual(guardRun(args, token).status, 0, "symlinked checkout");
  } finally {
    rmSync(owner, { recursive: true, force: true });
  }
});

test("a leftover Compose resource of the derived project refuses the run without teardown", () => {
  const ctx = run("collision");
  try {
    assert.notEqual(ctx.result.status, 0);
    assert.match(ctx.state.out, /Fresh project already has resources/);
    assert.doesNotMatch(ctx.state.calls, / down |image rm|sandbox/);
    for (const owner of ctx.state.owners)
      assert.equal(existsSync(owner), false);
  } finally {
    finish(ctx);
  }
});
