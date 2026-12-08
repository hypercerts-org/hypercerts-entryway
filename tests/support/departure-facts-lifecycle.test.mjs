// Lifecycle cases for the departure-facts group (plan 013a §4, unit B0-U2a).
// The real launcher, owner guard, snapshot script and runner run against a
// stubbed Docker, git, aiab and python: no sandbox, daemon or network is used.
// The build and leg slots are the unit's stubs (tests/support/departure-facts-
// {build,leg}.mjs), switched on by DEPARTURE_FACTS_SLOT_STUB=1.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { hermeticDockerEnv } from "./helpers/hermetic-docker-env.mjs";
import { RECEIPT_STATEMENTS } from "./helpers/departure-facts.mjs";

const root = resolve(import.meta.dirname, "../..");
const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
const realTar = spawnSync("which", ["tar"], { encoding: "utf8" }).stdout.trim();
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
  if [[ -f "$MOCK_DIR/spare-head" ]]; then cat "$MOCK_DIR/spare-head"; exit 0; fi
  if [[ "$MODE" == head-drift && -f "$MOCK_DIR/restored" ]]; then printf '%s\\n' ${"b".repeat(40)}; else printf '%s\\n' ${HEAD}; fi
  exit 0
fi
if [[ "$*" == "-C $MOCK_ROOT merge-base --is-ancestor "* ]]; then
  [[ "$MODE" != not-descendant ]]; exit
fi
if [[ "$*" == "-C $MOCK_ROOT show "*"tests/support/spare-may-differ.json" ]]; then
  cat "$MOCK_ROOT/tests/support/spare-may-differ.json"; exit 0
fi
if [[ "$*" == "-C $MOCK_ROOT diff --name-only"* ]]; then
  [[ ! -f "$MOCK_DIR/git-slow" ]] || sleep 5
  [[ ! -f "$MOCK_DIR/spare-diff" ]] || cat "$MOCK_DIR/spare-diff"; exit 0
fi
if [[ "$*" == "-C $MOCK_ROOT status --porcelain"* ]]; then
  if [[ -f "$MOCK_DIR/spare-dirty" ]]; then echo ' M tests/local.sh'; fi
  if [[ "$MODE" == dirty-tree && -f "$MOCK_DIR/restored" ]]; then echo ' M tests/local.sh'; fi
  exit 0
fi
if [[ "$*" == *'rev-parse HEAD'* ]]; then echo e3b32aab6b177b9c6727ba42c9304397a800add4; exit 0; fi
exec "${realGit}" "$@"`,
  );
  script(
    "python3",
    `if [[ "$1" == */tests/atmosphere/install.py ]]; then exit 0; fi
exec "${realPython}" "$@"`,
  );
  script(
    "node",
    `case "$1" in */tests/atmosphere/validate-access.mjs) # access-invalid: the launcher's own call (the second) fails; the group's "up" call passes
      echo x >> "$MOCK_DIR/validate-calls"; [[ "$MODE" != access-invalid || $(wc -l < "$MOCK_DIR/validate-calls") -lt 2 ]]; exit;; */tests/atmosphere/project-incoming-access.mjs) echo '{}'; exit 0;; esac
exec "${process.execPath}" "$@"`,
  );
  script(
    "aiab",
    `echo "aiab $* db=\${DATABASE_BACKEND-unset} url=\${DATABASE_URL-unset} mode=\${DEPLOYMENT_MODE-unset} late=\${ENTRYWAY_LATE_CUTOVER-unset} history=\${ENTRYWAY_TRANSFER_HISTORY-unset}" >> "$MOCK_LOG"
if [[ "$1" == init ]]; then
  mkdir -p "$2/compose" "$2/stacks"
  printf 'services:\\n  pds:\\n    image: ${pdsRelease.image}\\n' > "$2/compose/pds.yaml"
  exit 0
fi
if [[ "$1" == create ]]; then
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
      svc=${name}
      [[ "$MODE:${name}" != duplicate-service:plc-db ]] || svc=plc
      echo "$SANDBOX_PROJECT|$svc|\${image/PROJECT/$SANDBOX_PROJECT}|$id";;`,
    )
    .join("\n");
  script(
    "docker",
    `printf '%s\\n' "$*" >> "$MOCK_LOG"
[[ -z "\${FAIL_QUERY:-}" || "$*" != *"$FAIL_QUERY"* ]] || exit 1
restored=0; [[ ! -f "$MOCK_DIR/restored" ]] || restored=1
projects='${Object.keys(services)
      .map((s) => `cid-${s}`)
      .join(" ")}'
volumes="cluster1-data entryway-data plc-db mail-capture-data"
case "$*" in
 *'context inspect'*) echo unix:///run/user/1000/docker.sock; exit 0;;
 *'info --format'*) echo '["name=rootless"]'; exit 0;;
 *'container ls --all'*) [[ "$MODE" != collision ]] || echo stopped-container; exit 0;;
 *' stop '*)
   case "$MODE" in
     spare-head-moves) printf '%s\\n' ${"d".repeat(40)} > "$MOCK_DIR/spare-head";;
     spare-dirty-after) touch "$MOCK_DIR/spare-dirty";;
     archives-exist) mkdir "$(echo "$MOCK_ROOT"/tests/.runtime/departure-facts-*/bundle)/archives";;
   esac
   [[ "$MODE" == running-at-capture ]] || rm -f "$MOCK_DIR/running"; exit 0;;
 *'ps --all --quiet --filter label=${TOKEN_LABEL}='*)
   if [[ "$MODE" == helper-stuck && -f "$MOCK_DIR/down" ]]; then echo stuck-helper-container; exit 0; fi
   [[ ! -f "$MOCK_DIR/during-sweep-browser" ]] || { mv "$MOCK_DIR/during-sweep-browser" "$MOCK_DIR/sweep-browser-used"; touch "$MOCK_DIR/browser-oneshot"; }
   [[ -f "$MOCK_DIR/helper-left" ]] && echo helper-left-container; exit 0;;
 *' rm --force stuck-helper-container'*) exit 1;;
 *' rm --force helper-left-container'*) rm -f "$MOCK_DIR/helper-left"; exit 0;;
 *'ps --all --quiet'*)
   [[ -f "$MOCK_DIR/down" ]] && exit 0
   for c in $projects; do [[ ! -f "$MOCK_DIR/missing-container" || "$c" != "$(cat "$MOCK_DIR/missing-container")" ]] && echo "$c"; done
   [[ ! -f "$MOCK_DIR/extra-container" ]] || echo cid-extra
   exit 0;;
 *'ps --quiet'*) [[ ! -f "$MOCK_DIR/running" ]] || echo "$projects" | tr ' ' '\\n'; exit 0;;
 *'com.docker.compose.service'*)
   case "\${@: -1}" in
${serviceCase}
   esac; exit 0;;
 *'{{.State.StartedAt}}'*)
   cid="\${@: -1}"; iid=sha256:${hex64("a")}
   case "$cid" in
${Object.entries(services)
  .map(([name, [, id]]) => `     cid-${name}) iid=sha256:${id};;`)
  .join("\n")}
   esac
   [[ ! -f "$MOCK_DIR/iid-drift" || "$cid" != cid-plc ]] || iid=sha256:${hex64("9")}
   started=2026-12-06T10:00:00Z; finished=2026-12-06T10:30:00Z
   [[ ! -f "$MOCK_DIR/started-$cid" ]] || read -r started < "$MOCK_DIR/started-$cid"
   [[ ! -f "$MOCK_DIR/finished-$cid" ]] || read -r finished < "$MOCK_DIR/finished-$cid"
   echo "$cid|$iid|$started|$finished"; exit 0;;
 *'network inspect'*'{{.Id}}|'*)
   if [[ -f "$MOCK_DIR/anchor-net" ]]; then cat "$MOCK_DIR/anchor-net"; else echo 'network-id-1|10.8.1.0/24 '; fi; exit 0;;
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
     [[ ! -f "$MOCK_DIR/during-running" ]] || touch "$MOCK_DIR/running"
     [[ ! -f "$MOCK_DIR/during-sidecar" ]] || echo x >> "$MOCK_ROOT"/tests/.runtime/departure-facts-*/bundle/sidecar.json
     [[ ! -f "$MOCK_DIR/during-helper-drift" ]] || touch "$MOCK_DIR/helper-drift"
     [[ ! -f "$MOCK_DIR/during-iid" ]] || touch "$MOCK_DIR/iid-drift"
     [[ ! -f "$MOCK_DIR/during-predeparture" ]] || echo x >> "$MOCK_ROOT"/tests/.runtime/departure-facts-*/bundle/pre-departure.json
     [[ ! -f "$MOCK_DIR/during-dirty" ]] || touch "$MOCK_DIR/spare-dirty"
     [[ ! -f "$MOCK_DIR/during-head" ]] || printf '%s\\n' ${"d".repeat(40)} > "$MOCK_DIR/spare-head"
     [[ ! -f "$MOCK_DIR/capture-hang" ]] || { touch "$MOCK_DIR/capture-hanging"; sleep 60; }
   else
     touch "$MOCK_DIR/restored"
   fi
   tree=$(printf '%s' "$short" | sha256sum | cut -d' ' -f1)
   [[ "$MODE" != restore-mismatch || ! "$*" == *'tar -x'* ]] || tree=$(printf '0%.0s' {1..64})
   echo "files=7 tree=$tree"; exit 0;;
 *'image inspect'*'{{json .Id}}'*)
   case "\${@: -1}" in
     ${pdsRelease.image}) if [[ -f "$MOCK_DIR/pds-record-drift" ]]; then echo '"sha256:${hex64("e")}"'; else echo '"sha256:${hex64("1")}"'; fi;;
     "$SANDBOX_PROJECT:local") if [[ -f "$MOCK_DIR/helper-drift" ]]; then echo '"sha256:${hex64("c")}"'; else echo '"sha256:${hex64("d")}"'; fi;;
     *-browser:local)
       if [[ -f "$MOCK_DIR/browser-oneshot" ]]; then rm -f "$MOCK_DIR/browser-oneshot"; echo '"sha256:${hex64("7")}"'
       elif [[ "$MODE" == browser-drift && "$restored" == 1 ]]; then echo '"sha256:${hex64("7")}"'; else echo '"sha256:${hex64("6")}"'; fi;;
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
    AIAB_BIN: join(bin, "aiab"),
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
    assert.match(state.calls, /aiab create[^\n]*late=unset history=unset/);
    assert.match(
      state.calls,
      /aiab up --build db=sqlite url=unset mode=single-node/,
    );
    // `up` ran twice: the build's and the restore's, both unchanged.
    assert.equal((state.calls.match(/aiab up --build/g) ?? []).length, 2);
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
      assert.equal((state.calls.match(/aiab up --build/g) ?? []).length, 1);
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

// One descriptor for the mode and the text, so the file checked is the file read.
function readOpenedSeal(path) {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    return { mode: fstatSync(fd).mode, text: readFileSync(fd, "utf8") };
  } finally {
    closeSync(fd);
  }
}

function release(held, owner) {
  return spawnSync(
    "bash",
    [join(root, "tests/local.sh"), "departure-facts-release", owner],
    { encoding: "utf8", timeout: 60000, env: held.harness.env },
  );
}

test("the leg stub writes marks only under the harness mark directory and refuses any other", () => {
  const stub = join(root, "tests/support/departure-facts-stubs/leg.mjs");
  const elsewhere = mkdtempSync(join(tmpdir(), "leg-stub-elsewhere-"));
  try {
    const refused = spawnSync("node", [stub, "A"], {
      encoding: "utf8",
      timeout: 20000,
      env: {
        PATH: process.env.PATH,
        DEPARTURE_FACTS_SLOT_STUB: "1",
        DEPARTURE_FACTS_STUB_MARK_DIR: elsewhere,
      },
    });
    assert.equal(refused.status, 3);
    assert.deepEqual(readdirSync(elsewhere), []);
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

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
    const { mode, text } = readOpenedSeal(seal);
    assert.equal(mode & 0o777, 0o600);
    const sealed = JSON.parse(text);
    assert.deepEqual(Object.keys(sealed).sort(), [
      "allocationHead",
      "buildSummary",
      "facts",
      "index",
      "manifest",
      "preDeparture",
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
    assert.equal(
      sealed.preDeparture,
      digest(join(bundle, "pre-departure.json")),
    );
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

// --- the harness-only spare (decision 2026-12-06-b0-spare-head-rule, B1-B5) ---

const ROOT_CAUSE = "b0-spare-rca";
const SPARE_HEAD = "e".repeat(40);
const STATE_CHANGING =
  /^--context \S+ (stop|rm|run|up|down|create|cp|restart|start|kill|exec|build|compose|container (rm|stop)|volume (rm|create|prune)|network (rm|create)|image (rm|build))\b/m;

// A held bundle: the main attempt failed a leg with the hold switch set.
function heldBundle(mode = "success", extraEnv = {}) {
  const held = run(mode, {
    env: {
      DEPARTURE_FACTS_STUB_LEG_FAIL: "A",
      DEPARTURE_FACTS_HOLD_BUNDLE: "1",
      ...extraEnv,
    },
  });
  const [owner] = held.state.owners;
  assert.ok(existsSync(join(owner, "seal.json")), held.state.out);
  return { held, owner };
}

function spare(
  held,
  owner,
  { mode = "success", head = HEAD, rootCause = ROOT_CAUSE, env = {} } = {},
) {
  const before = readFileSync(held.harness.log, "utf8").length;
  const result = spawnSync(
    "bash",
    [join(root, "tests/local.sh"), "departure-facts-spare", owner],
    {
      encoding: "utf8",
      timeout: 120000,
      env: {
        ...held.harness.env,
        MODE: mode,
        DEPARTURE_FACTS_STUB_LEG_FAIL: "",
        DEPARTURE_FACTS_SPARE_HEAD: head,
        ...(rootCause === null
          ? {}
          : { DEPARTURE_FACTS_SPARE_ROOT_CAUSE: rootCause }),
        ...env,
      },
    },
  );
  const calls = readFileSync(held.harness.log, "utf8").slice(before);
  return { result, calls, out: `${result.stdout}${result.stderr}` };
}

const refusedCleanly = (attempt, owner, code) => {
  assert.notEqual(attempt.result.status, 0, attempt.out);
  assert.match(attempt.out, new RegExp(`code=DEPARTURE_FACTS_${code}\\b`));
  assert.equal(existsSync(join(owner, "spare.json")), false);
  assert.doesNotMatch(attempt.calls, STATE_CHANGING);
  assert.doesNotMatch(attempt.calls, /^aiab /m);
};

test("B2 every inadmissible spare is refused with its fixed code, before spare.json and with no state-changing Docker call", () => {
  const { held, owner } = heldBundle();
  const bundle = join(owner, "bundle");
  const touch = (name, content = "") =>
    writeFileSync(join(held.harness.dir, name), content);
  const untouch = (name) =>
    rmSync(join(held.harness.dir, name), { force: true });
  const tamper = (path) => {
    const original = readFileSync(path);
    writeFileSync(path, Buffer.concat([original, Buffer.from("x")]));
    return () => writeFileSync(path, original);
  };
  const cases = [
    [
      "SPARE_NOT_HELD",
      {},
      () => {
        touch("down");
        return () => untouch("down");
      },
    ],
    [
      "SPARE_CAPTURE_INCOMPLETE",
      {},
      () => {
        const seal = readFileSync(join(owner, "seal.json"));
        rmSync(join(owner, "seal.json"));
        return () =>
          writeFileSync(join(owner, "seal.json"), seal, { mode: 0o600 });
      },
    ],
    ["SPARE_NOT_SAME_BUNDLE", {}, () => tamper(join(bundle, "sidecar.json"))],
    [
      "SPARE_NOT_SAME_BUNDLE",
      {},
      () => tamper(join(bundle, "pre-departure.json")),
    ],
    [
      "SPARE_NOT_SAME_BUNDLE",
      {},
      () => {
        const original = readFileSync(join(bundle, "pre-departure.json"));
        rmSync(join(bundle, "pre-departure.json"));
        return () =>
          writeFileSync(join(bundle, "pre-departure.json"), original, {
            mode: 0o600,
          });
      },
    ],
    [
      "SPARE_NOT_SAME_BUNDLE",
      {},
      () => tamper(join(bundle, "archives/volume-cluster1-data.tar")),
    ],
    [
      "SPARE_NOT_SAME_BUNDLE",
      {},
      () => {
        touch("extra");
        return () => untouch("extra");
      },
    ],
    ["SPARE_PROJECT_MOVED", { mode: "subnet-changed" }, () => () => {}],
    [
      "SPARE_PROJECT_MOVED",
      {},
      () => tamper(join(owner, "atmosphereinabox/state/pds3.secrets.json")),
    ],
    ["SPARE_HEAD_RULE", { head: "b".repeat(40) }, () => () => {}],
    ["SPARE_HEAD_RULE", { mode: "not-descendant" }, () => () => {}],
    [
      "SPARE_HEAD_RULE",
      {},
      () => {
        touch("spare-dirty");
        return () => untouch("spare-dirty");
      },
    ],
    [
      "SPARE_HEAD_RULE",
      {},
      () => {
        touch("spare-diff", "src/server.ts\0");
        return () => untouch("spare-diff");
      },
    ],
    [
      "SPARE_REBUILD_NEEDED",
      {},
      () => {
        touch("spare-diff", "tests/support/departure-facts-build-run.mjs\0");
        return () => untouch("spare-diff");
      },
    ],
    ["SPARE_ROOT_CAUSE", { rootCause: null }, () => () => {}],
    ["SPARE_ROOT_CAUSE", { rootCause: "Not A Slug" }, () => () => {}],
    ["SPARE_IMAGE_IDENTITY", { mode: "pds-drift" }, () => () => {}],
    ["SPARE_IMAGE_IDENTITY", { mode: "plc-drift" }, () => () => {}],
    ["SPARE_IMAGE_IDENTITY", { mode: "db-drift" }, () => () => {}],
    ["SPARE_IMAGE_IDENTITY", { mode: "browser-drift" }, () => () => {}],
  ];
  try {
    for (const [code, options, arrange] of cases) {
      const undo = arrange();
      try {
        const attempt = spare(held, owner, options);
        refusedCleanly(attempt, owner, code);
      } finally {
        undo();
      }
    }
    // A refusal does not consume the spare: nothing was written and the same
    // held run is still admissible. A listed-path diff is admitted.
    touch("spare-diff", "tests/support/departure-facts-legs.mjs\0");
    writeFileSync(join(held.harness.dir, "spare-head"), `${SPARE_HEAD}\n`);
    const admitted = spare(held, owner, {
      head: SPARE_HEAD,
      env: { DEPARTURE_FACTS_STUB_LEG_FAIL: "A" },
    });
    assert.ok(existsSync(join(owner, "spare.json")), admitted.out);
    // B3: spare.json is private, exclusive, and written before the first
    // state-changing call; a second invocation is refused as already used.
    const record = JSON.parse(readFileSync(join(owner, "spare.json"), "utf8"));
    assert.equal(statSync(join(owner, "spare.json")).mode & 0o777, 0o600);
    assert.deepEqual(Object.keys(record).sort(), [
      "admittedAt",
      "allocationHead",
      "changed",
      "mode",
      "rootCause",
      "sealDigest",
      "spareHead",
    ]);
    assert.equal(record.allocationHead, HEAD);
    assert.equal(record.spareHead, SPARE_HEAD);
    assert.equal(record.rootCause, ROOT_CAUSE);
    assert.deepEqual(record.changed, [
      "tests/support/departure-facts-legs.mjs",
    ]);
    assert.equal(
      record.sealDigest,
      `sha256:${createHash("sha256")
        .update(readFileSync(join(owner, "seal.json")))
        .digest("hex")}`,
    );
    order(
      admitted.out,
      "departure-facts spare=consumed",
      "departure-facts spare phase=stop status=started",
    );
    const firstStop = admitted.calls.search(/^--context \S+ stop /m);
    assert.ok(firstStop > 0);
    assert.doesNotMatch(admitted.calls.slice(0, firstStop), STATE_CHANGING);
    // A leg failed (the main attempt's knob), so the run is held, not torn down.
    assert.notEqual(admitted.result.status, 0);
    assert.ok(existsSync(join(owner, "bundle/manifest.json")));
    const again = spare(held, owner, { head: SPARE_HEAD });
    assert.notEqual(again.result.status, 0);
    assert.match(again.out, /code=DEPARTURE_FACTS_SPARE_ALREADY_USED\b/);
    assert.doesNotMatch(again.calls, STATE_CHANGING);
    assert.doesNotMatch(again.calls, /^aiab /m);
    assert.equal(held.state.leaked, false);
    assert.equal(
      readFileSync(join(owner, "spare.json"), "utf8"),
      JSON.stringify(record, null, 2),
    );
    // B8 in part: the release works at the admitted spare head.
    const released = release(held, owner);
    assert.equal(released.status, 0, released.stderr + released.stdout);
  } finally {
    finish(held);
  }
});

test("B1 B4 B5 the spare at an admitted head runs stop, restore, up, gate, legs, receipts and teardown in order and records head=spare", () => {
  const { held, owner } = heldBundle();
  try {
    writeFileSync(join(held.harness.dir, "spare-head"), `${SPARE_HEAD}\n`);
    writeFileSync(
      join(held.harness.dir, "spare-diff"),
      "tests/support/departure-facts-legs.mjs\0",
    );
    const ran = spare(held, owner, { head: SPARE_HEAD, mode: "local-rebuilt" });
    assert.equal(ran.result.status, 0, ran.out);
    order(
      ran.out,
      "departure-facts spare=consumed",
      "departure-facts spare phase=stop status=started",
      "departure-facts spare phase=restore status=started",
      "restore-gate head=spare",
      "restore-gate result=passed",
      "departure-facts spare phase=legs status=started",
      "departure-facts leg=A exit=0",
      "departure-facts spare phase=receipts status=started",
      "departure-facts spare phase=teardown status=started",
      "bundle=absent",
    );
    assert.match(
      ran.out,
      /restore-gate image name=entryway class=local result=rebuilt/,
    );
    for (const leg of ["A", "B", "X"])
      assert.match(ran.out, new RegExp(`departure-facts leg=${leg} exit=0`));
    // Never a rebuild: only the observe verb of the build slot ran.
    assert.match(ran.out, /departure-facts observe-slot stub=written/);
    assert.doesNotMatch(ran.out, /departure-facts build-slot stub=written/);
    order(
      ran.calls,
      " stop ",
      " run --rm --pull never ",
      "aiab up --build",
      "compose",
      " down ",
    );
    const beforeDown = ran.calls.slice(0, ran.calls.search(/compose .* down /));
    assert.doesNotMatch(
      beforeDown,
      /^--context \S+ (?:rm|container rm|network rm|volume rm) /m,
    );
    assert.doesNotMatch(beforeDown, /tar -cpf|aiab create|aiab init/);
    assert.equal((ran.calls.match(/aiab up --build/g) ?? []).length, 1);
    // The spare's identity file: head=spare with a clean tree, rebuilt image recorded.
    const identity = readFileSync(
      join(held.state.reports[0], "spare/departure-facts-restore-gate.txt"),
      "utf8",
    );
    assert.match(identity, /restore-gate head=spare tree=clean /);
    assert.match(
      identity,
      /restore-gate image name=entryway class=local result=rebuilt/,
    );
    assert.equal(existsSync(owner), false);
    // The main attempt's own receipts are untouched; the spare wrote apart.
    assert.ok(
      existsSync(join(held.state.reports[0], "spare/receipts/rows-build.json")),
    );
    assert.equal(held.state.leaked, false);
  } finally {
    finish(held);
  }
});

test("B5 a spare at the allocation head itself passes with head=same", () => {
  const { held, owner } = heldBundle();
  try {
    const ran = spare(held, owner);
    assert.equal(ran.result.status, 0, ran.out);
    assert.match(ran.out, /restore-gate head=same\b/);
    assert.doesNotMatch(ran.out, /head=spare/);
  } finally {
    finish(held);
  }
});

test("B5 a head that moves or a tree that turns dirty after spare.json fails the run at a guard or the gate and never records head=spare", () => {
  for (const mode of ["spare-head-moves", "spare-dirty-after"]) {
    const { held, owner } = heldBundle();
    try {
      writeFileSync(join(held.harness.dir, "spare-head"), `${SPARE_HEAD}\n`);
      const ran = spare(held, owner, {
        head: SPARE_HEAD,
        mode,
        env: { DEPARTURE_FACTS_HOLD_BUNDLE: "0" },
      });
      assert.notEqual(ran.result.status, 0, mode);
      // Consumed first, and the stop phase started: the failure is the spare's own.
      order(
        ran.out,
        "departure-facts spare=consumed",
        "departure-facts spare phase=stop status=started",
        "departure-facts spare phase=stop status=finished",
      );
      assert.ok(existsSync(join(owner, "spare.json")), mode);
      assert.match(ran.calls, /^--context \S+ stop /m, mode);
      assert.doesNotMatch(ran.out, /spare phase=restore status=started/, mode);
      assert.doesNotMatch(
        ran.out,
        /restore-gate result=passed|head=spare/,
        mode,
      );
      assert.doesNotMatch(ran.out, /build-slot stub=written/, mode);
    } finally {
      finish(held);
    }
  }
});

test("B4 changed registry targets after the spare's restore still fail the run", () => {
  for (const mode of ["targets-updated", "targets-changed-code"]) {
    const { held, owner } = heldBundle();
    try {
      const ran = spare(held, owner, {
        mode,
        env: { DEPARTURE_FACTS_HOLD_BUNDLE: "0" },
      });
      assert.notEqual(ran.result.status, 0, mode);
      assert.match(ran.out, /code=DEPARTURE_FACTS_REGISTRY_TARGETS\b/, mode);
      order(
        ran.out,
        "departure-facts spare=consumed",
        "departure-facts spare phase=restore status=started",
        "departure-facts spare phase=restore status=failed",
      );
      assert.doesNotMatch(ran.out, /restore-gate result=passed/, mode);
      assert.doesNotMatch(ran.out, /spare phase=legs status=started/, mode);
      assert.doesNotMatch(ran.out, /build-slot stub=written/, mode);
    } finally {
      finish(held);
    }
  }
});

test("B1 the spare entry derives everything from the run directory and refuses an unusable argument with its own message", () => {
  const harness = newHarness("success");
  try {
    const cases = [
      [[], /usage: departure-facts-spare <owner-directory>/],
      [["/tmp/not-a-run"], /code=DEPARTURE_FACTS_SPARE_NOT_HELD\b/],
      [
        [join(root, "tests/.runtime/departure-facts-aaaaaaaaaaaaaaaaaaaaaaaa")],
        /code=DEPARTURE_FACTS_SPARE_NOT_HELD\b/,
      ],
    ];
    for (const [args, expected] of cases) {
      const result = spawnSync(
        "bash",
        [join(root, "tests/local.sh"), "departure-facts-spare", ...args],
        {
          encoding: "utf8",
          timeout: 60000,
          env: {
            ...harness.env,
            DEPARTURE_FACTS_SPARE_HEAD: HEAD,
            DEPARTURE_FACTS_SPARE_ROOT_CAUSE: ROOT_CAUSE,
          },
        },
      );
      assert.notEqual(result.status, 0);
      assert.match(`${result.stdout}${result.stderr}`, expected);
      assert.doesNotMatch(
        existsSync(harness.log) ? readFileSync(harness.log, "utf8") : "",
        STATE_CHANGING,
      );
    }
  } finally {
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

// --- B6-B10: evidence, the end of the spare, release, signals, failed departure ---

const useSpareHead = (
  held,
  changed = "tests/support/departure-facts-legs.mjs\0",
) => {
  writeFileSync(join(held.harness.dir, "spare-head"), `${SPARE_HEAD}\n`);
  writeFileSync(join(held.harness.dir, "spare-diff"), changed);
};
const fileDigests = (directory, skip = "spare") => {
  const digests = {};
  const walk = (path, prefix) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (prefix === "" && entry.name === skip) continue;
      const full = join(path, entry.name);
      if (entry.isDirectory()) walk(full, `${prefix}${entry.name}/`);
      else
        digests[`${prefix}${entry.name}`] = createHash("sha256")
          .update(readFileSync(full))
          .digest("hex");
    }
  };
  walk(directory, "");
  return digests;
};

test("B6 the spare keeps every file the main attempt wrote, writes apart and records both heads in its identity file", () => {
  const { held, owner } = heldBundle();
  try {
    useSpareHead(held);
    const [report] = held.state.reports;
    const mainReport = fileDigests(report);
    // The success path tears the run directory down, so the seal is read first.
    const sealDigest = `sha256:${createHash("sha256")
      .update(readFileSync(join(owner, "seal.json")))
      .digest("hex")}`;
    const ran = spare(held, owner, { head: SPARE_HEAD });
    assert.equal(ran.result.status, 0, ran.out);
    assert.deepEqual(fileDigests(report), mainReport);
    for (const name of [
      "departure-facts-restore-gate.txt",
      "leg-A.log",
      "leg-B.log",
      "leg-X.log",
    ])
      assert.ok(existsSync(join(report, "spare", name)), name);
    const identity = readFileSync(
      join(report, "spare/departure-facts-restore-gate.txt"),
      "utf8",
    );
    assert.match(
      identity,
      new RegExp(
        `spare-identity allocation-head=${HEAD} spare-head=${SPARE_HEAD} root-cause=${ROOT_CAUSE} seal=${sealDigest}`,
      ),
    );
    assert.match(
      identity,
      /spare-changed path=tests\/support\/departure-facts-legs\.mjs\n/,
    );
    assert.match(
      identity,
      /restore-gate image name=entryway class=local result=/,
    );
    assert.match(
      identity,
      /this receipt is from the harness-only spare; the same bundle was restored a second time; the spare head differs from the build's head only in the listed harness files; the build was not repeated\./,
    );
    assert.equal(held.state.leaked, false);
  } finally {
    finish(held);
  }
});

test("B6 the spare's own gate and observation go under <report>/spare/ and the main attempt's copies stay untouched", () => {
  const { held, owner } = heldBundle();
  try {
    useSpareHead(held);
    const bundle = join(owner, "bundle");
    const [report] = held.state.reports;
    const mainGate = readFileSync(join(bundle, "gate.json"));
    const mainObserved = readFileSync(join(bundle, "observed.json"));
    const mainUp = readFileSync(join(owner, "restore-up.log"));
    const ran = spare(held, owner, {
      head: SPARE_HEAD,
      env: { DEPARTURE_FACTS_STUB_LEG_FAIL: "B" },
    });
    assert.notEqual(ran.result.status, 0, ran.out);
    assert.deepEqual(readFileSync(join(bundle, "gate.json")), mainGate);
    assert.deepEqual(readFileSync(join(bundle, "observed.json")), mainObserved);
    assert.deepEqual(readFileSync(join(owner, "restore-up.log")), mainUp);
    assert.equal(existsSync(join(bundle, "gate.main.json")), false);
    assert.equal(existsSync(join(bundle, "observed.main.json")), false);
    assert.equal(existsSync(join(owner, "main-observed.stash")), false);
    assert.equal(
      JSON.parse(readFileSync(join(report, "spare/gate.json"), "utf8")).head,
      "spare",
    );
    assert.ok(existsSync(join(report, "spare/observed.json")));
    assert.ok(existsSync(join(owner, "spare-restore-up.log")));
  } finally {
    finish(held);
  }
});

test("a late I/O failure after spare.json still concludes: teardown without the hold switch, held with it", () => {
  for (const [hold, fault] of [
    ["0", "mkdir"],
    ["1", "mkdir"],
    ["0", "cp"],
    ["1", "cp"],
  ]) {
    const { held, owner } = heldBundle();
    const [report] = held.state.reports;
    const sparePath = join(report, "spare");
    try {
      if (fault === "mkdir") writeFileSync(sparePath, "");
      else {
        mkdirSync(join(sparePath, "receipts"), { recursive: true });
        chmodSync(join(sparePath, "receipts"), 0o500);
      }
      const ran = spare(held, owner, {
        env: { DEPARTURE_FACTS_HOLD_BUNDLE: hold },
      });
      const label = `${fault} hold=${hold}`;
      assert.notEqual(ran.result.status, 0, label);
      assert.match(ran.out, /spare phase=stop status=failed/, label);
      assert.doesNotMatch(ran.calls, /^--context \S+ stop /m, label);
      if (hold === "0") {
        assert.match(ran.out, /spare phase=teardown status=started/, label);
        assert.match(ran.out, /bundle=absent/, label);
        assert.equal(existsSync(owner), false, label);
      } else {
        assert.match(ran.out, /Held bundle for root-cause pass: \S+/, label);
        assert.doesNotMatch(ran.out, /bundle=absent/, label);
        assert.ok(existsSync(join(owner, "bundle/manifest.json")), label);
      }
    } finally {
      try {
        chmodSync(join(sparePath, "receipts"), 0o700);
      } catch {
        // Nothing to restore for the mkdir fault.
      }
      finish(held);
    }
  }
});

test("B7 a failed spare tears down without the hold switch and keeps the run with it; neither path allows another spare", () => {
  const plain = heldBundle();
  try {
    const ran = spare(plain.held, plain.owner, {
      env: {
        DEPARTURE_FACTS_STUB_LEG_FAIL: "A",
        DEPARTURE_FACTS_HOLD_BUNDLE: "0",
      },
    });
    assert.notEqual(ran.result.status, 0, ran.out);
    assert.match(ran.out, /bundle=absent/);
    assert.equal(existsSync(plain.owner), false);
    const again = spare(plain.held, plain.owner);
    assert.match(again.out, /code=DEPARTURE_FACTS_SPARE_NOT_HELD\b/);
    assert.doesNotMatch(again.calls, STATE_CHANGING);
  } finally {
    finish(plain.held);
  }
  const keep = heldBundle();
  try {
    const ran = spare(keep.held, keep.owner, {
      env: {
        DEPARTURE_FACTS_STUB_LEG_FAIL: "A",
        DEPARTURE_FACTS_HOLD_BUNDLE: "1",
      },
    });
    assert.notEqual(ran.result.status, 0, ran.out);
    assert.match(ran.out, /Held bundle for root-cause pass: \S+/);
    assert.doesNotMatch(ran.out, /bundle=absent/);
    assert.ok(existsSync(join(keep.owner, "bundle/manifest.json")));
    const again = spare(keep.held, keep.owner);
    assert.match(again.out, /code=DEPARTURE_FACTS_SPARE_ALREADY_USED\b/);
    assert.doesNotMatch(again.calls, STATE_CHANGING);
    assert.equal(release(keep.held, keep.owner).status, 0);
    assert.equal(existsSync(keep.owner), false);
  } finally {
    finish(keep.held);
  }
});

test("B8 release works at the allocation head and at the admitted spare head, and removes nothing at any other head", () => {
  const atAllocation = heldBundle();
  try {
    const result = release(atAllocation.held, atAllocation.owner);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /bundle=absent/);
  } finally {
    finish(atAllocation.held);
  }
  const { held, owner } = heldBundle();
  try {
    useSpareHead(held);
    const ran = spare(held, owner, {
      head: SPARE_HEAD,
      env: {
        DEPARTURE_FACTS_STUB_LEG_FAIL: "A",
        DEPARTURE_FACTS_HOLD_BUNDLE: "1",
      },
    });
    assert.ok(existsSync(join(owner, "spare.json")), ran.out);
    const downBefore = (
      readFileSync(held.harness.log, "utf8").match(/ down /g) ?? []
    ).length;
    const headFile = join(held.harness.dir, "spare-head");
    writeFileSync(headFile, `${"c".repeat(40)}\n`);
    const refused = release(held, owner);
    assert.notEqual(refused.status, 0);
    assert.ok(existsSync(join(owner, "bundle/manifest.json")));
    assert.equal(
      (readFileSync(held.harness.log, "utf8").match(/ down /g) ?? []).length,
      downBefore,
    );
    // Without spare.json the spare head is no head at all.
    const record = readFileSync(join(owner, "spare.json"));
    rmSync(join(owner, "spare.json"));
    writeFileSync(headFile, `${SPARE_HEAD}\n`);
    assert.notEqual(release(held, owner).status, 0);
    assert.ok(existsSync(join(owner, "bundle/manifest.json")));
    writeFileSync(join(owner, "spare.json"), record, { mode: 0o600 });
    const released = release(held, owner);
    assert.equal(released.status, 0, released.stderr + released.stdout);
    assert.equal(existsSync(owner), false);
  } finally {
    finish(held);
  }
});

async function signalledSpare(hold) {
  const { held, owner } = heldBundle();
  // The main attempt's own marks must not stand in for the spare's legs.
  for (const name of readdirSync(held.harness.marks))
    rmSync(join(held.harness.marks, name));
  const child = spawn(
    "bash",
    [join(root, "tests/local.sh"), "departure-facts-spare", owner],
    {
      env: {
        ...held.harness.env,
        DEPARTURE_FACTS_STUB_LEG_FAIL: "",
        DEPARTURE_FACTS_STUB_LEG_HANG: "1",
        DEPARTURE_FACTS_HOLD_BUNDLE: hold,
        DEPARTURE_FACTS_SPARE_HEAD: HEAD,
        DEPARTURE_FACTS_SPARE_ROOT_CAUSE: ROOT_CAUSE,
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const exited = new Promise((done) =>
    child.on("close", (code, signal) => done(code ?? `signal-${signal}`)),
  );
  const started = (g) => existsSync(join(held.harness.marks, `started-${g}`));
  for (let i = 0; i < 300 && !["A", "B", "X"].every(started); i++)
    await delay(100);
  assert.ok(["A", "B", "X"].every(started), out);
  process.kill(child.pid, "SIGTERM");
  const code = await Promise.race([
    exited,
    delay(60000).then(() => {
      process.kill(-child.pid, "SIGKILL");
      return "timeout";
    }),
  ]);
  return { held, owner, out, code };
}

test("B9 a signal during the spare stops the legs' process groups and then follows the end-of-spare rule", async () => {
  const torn = await signalledSpare("0");
  try {
    assert.equal(torn.code, 143, `${torn.code} ${torn.out}`);
    for (const g of ["A", "B", "X"])
      assert.ok(
        existsSync(join(torn.held.harness.marks, `terminated-${g}`)),
        g,
      );
    order(
      torn.out,
      "departure-facts spare phase=legs status=started",
      "departure-facts spare phase=teardown status=started",
      "bundle=absent",
    );
    assert.equal(existsSync(torn.owner), false);
  } finally {
    finish(torn.held);
  }
  const kept = await signalledSpare("1");
  try {
    assert.equal(kept.code, 143, kept.out);
    for (const g of ["A", "B", "X"])
      assert.ok(
        existsSync(join(kept.held.harness.marks, `terminated-${g}`)),
        g,
      );
    assert.match(kept.out, /Held bundle for root-cause pass: \S+/);
    assert.ok(existsSync(join(kept.owner, "bundle/manifest.json")));
    assert.ok(existsSync(join(kept.owner, "spare.json")));
  } finally {
    finish(kept.held);
  }
});

test("B10 the spare of a failed-departure bundle runs leg X only and exits non-zero", () => {
  const { held, owner } = heldBundle("success", {
    DEPARTURE_FACTS_STUB_DEPARTURE: "failed",
  });
  try {
    for (const g of ["A", "B", "X"])
      rmSync(join(held.harness.marks, `started-${g}`), { force: true });
    const ran = spare(held, owner, {
      env: { DEPARTURE_FACTS_HOLD_BUNDLE: "0" },
    });
    assert.notEqual(ran.result.status, 0, ran.out);
    assert.match(ran.out, /departure-facts departure=failed: only leg X runs/);
    assert.match(ran.out, /departure-facts leg=X exit=0/);
    assert.doesNotMatch(ran.out, /departure-facts leg=[AB] /);
    assert.ok(existsSync(join(held.harness.marks, "started-X")));
    assert.equal(existsSync(join(held.harness.marks, "started-A")), false);
    assert.equal(existsSync(join(held.harness.marks, "started-B")), false);
  } finally {
    finish(held);
  }
});

// --- the capture-completing spare, part 1 (decision 2026-12-06-b0-capture-spare) ---

const ANCHOR_KEYS = [
  "allocationHead",
  "browserImage",
  "buildSummary",
  "containers",
  "facts",
  "helperImage",
  "hostCompose",
  "hostState",
  "networks",
  "preDeparture",
  "rowsBuild",
  "sidecar",
  "stoppedAt",
  "volumes",
];
const holdEnv = { DEPARTURE_FACTS_HOLD_BUNDLE: "1" };
const anchorOf = (owner) => join(owner, "pre-capture.json");
const readAnchor = (owner) => JSON.parse(readFileSync(anchorOf(owner), "utf8"));

// Runs the snapshot script's own `stop` verb against a held run.
function directStop(held, owner, verb = "stop", extraEnv = {}) {
  const project = `hypercerts-entryway-${createHash("sha256")
    .update(`${basename(owner)}\n`)
    .digest("hex")
    .slice(0, 32)}`;
  const marker = join(owner, "owner.json");
  const result = spawnSync(
    process.execPath,
    [join(root, "tests/support/departure-facts-snapshot.mjs"), verb],
    {
      encoding: "utf8",
      timeout: 60000,
      env: {
        ...held.harness.env,
        SANDBOX_CHECKOUT: join(owner, "atmosphereinabox"),
        SANDBOX_PROJECT: project,
        ACCEPTANCE_REPORT_DIR: held.state.reports[0],
        DEPARTURE_FACTS_OWNER_MANIFEST: marker,
        DEPARTURE_FACTS_ALLOCATION_TOKEN: JSON.parse(
          readFileSync(marker, "utf8"),
        ).token,
        DOCKER_CONTEXT: "rootless",
        ENTRYWAY_DOCKER_BIN: join(held.harness.dir, "bin/docker"),
        ENTRYWAY_GIT_BIN: join(held.harness.dir, "bin/git"),
        ENTRYWAY_TAR_BIN: realTar,
        ...extraEnv,
      },
    },
  );
  return { result, out: `${result.stdout}${result.stderr}` };
}

test("CA1 the main attempt writes a private pre-capture anchor of raw facts after the stop and prints pre-capture=written", () => {
  const held = run("success", {
    env: { DEPARTURE_FACTS_STUB_LEG_FAIL: "A", ...holdEnv },
  });
  try {
    const [owner] = held.state.owners;
    assert.match(held.state.out, /pre-capture=written/);
    assert.equal(statSync(anchorOf(owner)).mode & 0o777, 0o600);
    const text = readFileSync(anchorOf(owner), "utf8");
    const anchor = JSON.parse(text);
    assert.deepEqual(Object.keys(anchor).sort(), ANCHOR_KEYS);
    assert.equal(anchor.allocationHead, HEAD);
    assert.ok(Number.isFinite(Date.parse(anchor.stoppedAt)));
    assert.equal(anchor.containers.length, 7);
    for (const container of anchor.containers)
      assert.deepEqual(Object.keys(container).sort(), [
        "finishedAt",
        "id",
        "imageId",
        "startedAt",
      ]);
    assert.deepEqual(anchor.networks, [
      { id: "network-id-1", subnet: "10.8.1.0/24" },
    ]);
    assert.equal(anchor.volumes.length, 4);
    assert.equal(anchor.helperImage, `sha256:${hex64("d")}`);
    assert.equal(anchor.browserImage, `sha256:${hex64("6")}`);
    const seal = JSON.parse(readFileSync(join(owner, "seal.json"), "utf8"));
    const manifest = JSON.parse(
      readFileSync(join(owner, "bundle/manifest.json"), "utf8"),
    );
    const digestOfVolume = (name) =>
      manifest.volumes.find((volume) => volume.name === name).digest;
    assert.equal(anchor.hostState, digestOfVolume("host-state"));
    assert.equal(anchor.hostCompose, digestOfVolume("host-compose-yaml"));
    assert.equal(anchor.sidecar, seal.sidecar);
    assert.equal(anchor.facts, seal.facts);
    assert.equal(anchor.buildSummary, seal.buildSummary);
    assert.equal(anchor.rowsBuild, seal.rowsBuild);
    assert.equal(anchor.preDeparture, seal.preDeparture);
    assert.equal(text.includes(SECRET), false);
    assert.equal(held.state.leaked, false);
    // The anchor is written after the stop and before the capture's archives.
    const stop = held.state.calls.search(/^--context \S+ stop /m);
    const inspect = held.state.calls.indexOf("{{.State.StartedAt}}");
    const firstArchive = held.state.calls.indexOf(" run --rm --pull never ");
    assert.ok(stop > 0 && inspect > stop && firstArchive > inspect);
    assert.equal(release(held, owner).status, 0);
  } finally {
    finish(held);
  }
});

test("CA2 the anchor is present and byte-identical when the capture verb then fails at its own early checks", () => {
  const cases = [
    ["foreign-volume", {}, "VOLUME_LABEL"],
    ["success", { DEPARTURE_FACTS_STUB_SIDECAR_RAW: SECRET }, "SIDECAR"],
    ["success", { DEPARTURE_FACTS_STUB_SIDECAR_MODE: "644" }, "SIDECAR"],
    ["duplicate-service", {}, "IMAGE_IDENTITY"],
    ["archives-exist", {}, null],
    ["helper-left", {}, "HELPER_LEFT"],
  ];
  for (const [mode, env, code] of cases) {
    const held = run(mode, { env: { ...env, ...holdEnv } });
    const label = `${mode} ${code}`;
    try {
      const [owner] = held.state.owners;
      if (code)
        assert.match(
          held.state.out,
          new RegExp(`code=DEPARTURE_FACTS_${code}`),
          label,
        );
      assert.match(held.state.out, /pre-capture=written/, label);
      assert.equal(existsSync(join(owner, "seal.json")), false, label);
      assert.deepEqual(Object.keys(readAnchor(owner)).sort(), ANCHOR_KEYS);
      assert.equal(readAnchor(owner).allocationHead, HEAD);
      // The capture verb run again fails the same way and leaves the
      // anchor's bytes as the stop wrote them.
      const before = readFileSync(anchorOf(owner));
      const again = directStop(held, owner, "capture");
      assert.notEqual(again.result.status, 0, label);
      assert.ok(readFileSync(anchorOf(owner)).equals(before), label);
      assert.equal(existsSync(join(owner, "seal.json")), false, label);
      assert.equal(held.state.leaked, false);
      assert.equal(release(held, owner).status, 0);
    } finally {
      finish(held);
    }
  }
});

test("CA3 an existing anchor, seal or spare record keeps the stop from writing one, and the re-restore spare leaves the anchor byte-identical", () => {
  const { held, owner } = heldBundle();
  try {
    const before = readFileSync(anchorOf(owner));
    // seal.json alone (anchor removed): nothing is written and nothing is printed.
    rmSync(anchorOf(owner));
    const sealed = directStop(held, owner);
    assert.equal(sealed.result.status, 0, sealed.out);
    assert.doesNotMatch(sealed.out, /pre-capture=/);
    assert.equal(existsSync(anchorOf(owner)), false);
    // An existing anchor is never rewritten.
    writeFileSync(anchorOf(owner), before, { mode: 0o600 });
    rmSync(join(owner, "seal.json"));
    const again = directStop(held, owner);
    assert.equal(again.result.status, 0, again.out);
    assert.doesNotMatch(again.out, /pre-capture=/);
    assert.deepEqual(readFileSync(anchorOf(owner)), before);
    // spare.json alone: nothing is written.
    rmSync(anchorOf(owner));
    writeFileSync(join(owner, "spare.json"), "{}", { mode: 0o600 });
    const spared = directStop(held, owner);
    assert.doesNotMatch(spared.out, /pre-capture=/);
    assert.equal(existsSync(anchorOf(owner)), false);
  } finally {
    finish(held);
  }
  // The real re-restore spare: its stop leaves the anchor byte-identical.
  const second = heldBundle();
  try {
    const before = readFileSync(anchorOf(second.owner));
    writeFileSync(
      join(second.held.harness.dir, "spare-head"),
      `${SPARE_HEAD}\n`,
    );
    writeFileSync(
      join(second.held.harness.dir, "spare-diff"),
      "tests/support/departure-facts-legs.mjs\0",
    );
    const ran = spare(second.held, second.owner, {
      head: SPARE_HEAD,
      env: { DEPARTURE_FACTS_STUB_LEG_FAIL: "A", ...holdEnv },
    });
    assert.match(ran.out, /spare phase=stop status=finished/);
    assert.doesNotMatch(ran.out, /pre-capture=/);
    assert.deepEqual(readFileSync(anchorOf(second.owner)), before);
  } finally {
    finish(second.held);
  }
});

test("CA4 an anchor that cannot be written is reported absent with exit 0, and the capture still proceeds; a stop that leaves a container running leaves no anchor", () => {
  const held = run("running-at-capture", { env: holdEnv });
  try {
    const [owner] = held.state.owners;
    assert.match(held.state.out, /pre-capture=absent/);
    assert.equal(existsSync(anchorOf(owner)), false);
    assert.match(held.state.out, /code=DEPARTURE_FACTS_CONTAINERS_RUNNING/);
    assert.equal(release(held, owner).status, 0);
  } finally {
    finish(held);
  }
  const { held: unwritable, owner } = heldBundle();
  try {
    rmSync(anchorOf(owner));
    rmSync(join(owner, "seal.json"));
    chmodSync(owner, 0o500);
    const stopped = directStop(unwritable, owner);
    chmodSync(owner, 0o700);
    assert.equal(stopped.result.status, 0, stopped.out);
    assert.match(stopped.out, /pre-capture=absent/);
    assert.equal(existsSync(anchorOf(owner)), false);
  } finally {
    chmodSync(owner, 0o700);
    finish(unwritable);
  }
  // A stop whose docker stop fails leaves no anchor.
  const failing = heldBundle();
  try {
    rmSync(anchorOf(failing.owner));
    rmSync(join(failing.owner, "seal.json"));
    const bin = join(failing.held.harness.dir, "bin");
    renameSync(join(bin, "docker"), join(bin, "docker.real"));
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/bash\nif [[ "$*" == *' stop '* ]]; then exit 1; fi\nexec ${join(bin, "docker.real")} "$@"\n`,
      { mode: 0o755 },
    );
    const stopped = directStop(failing.held, failing.owner);
    assert.notEqual(stopped.result.status, 0);
    assert.doesNotMatch(stopped.out, /pre-capture=/);
    assert.equal(existsSync(anchorOf(failing.owner)), false);
  } finally {
    finish(failing.held);
  }
});

// A held run as the main attempt leaves it when its capture failed after the
// stop: the anchor, no seal, none of the post-capture outputs, containers stopped.
function anchoredHold(options) {
  const { held, owner } = heldBundle("success", options);
  const bundle = join(owner, "bundle");
  const seal = readFileSync(join(owner, "seal.json"));
  for (const path of [
    join(owner, "seal.json"),
    join(owner, "restore-up.log"),
    join(bundle, "gate.json"),
    join(bundle, "observed.json"),
    join(held.harness.dir, "running"),
  ])
    rmSync(path, { force: true });
  return { held, owner, bundle, seal };
}
// A leg fails and the hold switch keeps the run, so the spare's files stay.
const HOLD_FAILED = {
  DEPARTURE_FACTS_STUB_LEG_FAIL: "A",
  DEPARTURE_FACTS_HOLD_BUNDLE: "1",
};
const capture = (held, owner, options = {}) =>
  spare(held, owner, {
    ...options,
    env: { DEPARTURE_FACTS_SPARE_MODE: "capture", ...options.env },
  });

test("CS1 the mode is explicit: an unknown value is MODE, restore is the default path, capture runs the capture admission", () => {
  const { held, owner } = anchoredHold();
  try {
    for (const value of ["Capture", "", "auto", "restore "])
      refusedCleanly(
        spare(held, owner, { env: { DEPARTURE_FACTS_SPARE_MODE: value } }),
        owner,
        "SPARE_MODE",
      );
    // No seal: restore mode, explicit or not, is CAPTURE_INCOMPLETE.
    refusedCleanly(spare(held, owner), owner, "SPARE_CAPTURE_INCOMPLETE");
    refusedCleanly(
      spare(held, owner, { env: { DEPARTURE_FACTS_SPARE_MODE: "restore" } }),
      owner,
      "SPARE_CAPTURE_INCOMPLETE",
    );
    // A mode value never makes a fully admissible capture-mode run restore.
    const admitted = capture(held, owner, { env: HOLD_FAILED });
    assert.match(admitted.out, /spare-admission mode=capture/);
    assert.equal(
      JSON.parse(readFileSync(join(owner, "spare.json"), "utf8")).mode,
      "capture",
    );
  } finally {
    finish(held);
  }
});

test("CS2 every capture-mode inadmissible case is refused with its fixed code, before spare.json and with no state-changing Docker call", () => {
  const { held, owner, bundle, seal } = anchoredHold();
  const dir = held.harness.dir;
  const touch = (name, content = "") => writeFileSync(join(dir, name), content);
  const untouch = (name) => rmSync(join(dir, name), { force: true });
  const tamper = (path) => {
    const original = readFileSync(path);
    writeFileSync(path, Buffer.concat([original, Buffer.from("x")]));
    return () => writeFileSync(path, original);
  };
  const editAnchor = (change) => {
    const original = readFileSync(anchorOf(owner));
    const value = JSON.parse(original);
    change(value);
    writeFileSync(anchorOf(owner), JSON.stringify(value));
    return () => writeFileSync(anchorOf(owner), original);
  };
  const withFile =
    (name, content = "") =>
    () => {
      touch(name, content);
      return () => untouch(name);
    };
  const cid = "cid-plc";
  const cases = [
    ["SPARE_NOT_HELD", {}, withFile("down")],
    [
      "SPARE_NOT_HELD",
      {},
      () => {
        const original = readFileSync(join(owner, "owner.json"));
        rmSync(join(owner, "owner.json"));
        return () =>
          writeFileSync(join(owner, "owner.json"), original, { mode: 0o600 });
      },
    ],
    [
      "SPARE_CAPTURE_COMPLETE",
      {},
      () => {
        writeFileSync(join(owner, "seal.json"), seal, { mode: 0o600 });
        return () => rmSync(join(owner, "seal.json"));
      },
    ],
    [
      "SPARE_CAPTURE_COMPLETE",
      {},
      () => {
        writeFileSync(join(owner, "seal.json"), "not json", { mode: 0o600 });
        return () => rmSync(join(owner, "seal.json"));
      },
    ],
    [
      "SPARE_NO_ANCHOR",
      {},
      () => {
        const original = readFileSync(anchorOf(owner));
        rmSync(anchorOf(owner));
        return () => writeFileSync(anchorOf(owner), original, { mode: 0o600 });
      },
    ],
    [
      "SPARE_NO_ANCHOR",
      {},
      () => {
        chmodSync(anchorOf(owner), 0o644);
        return () => chmodSync(anchorOf(owner), 0o600);
      },
    ],
    ["SPARE_NO_ANCHOR", {}, () => tamper(anchorOf(owner))],
    [
      "SPARE_NO_ANCHOR",
      {},
      () =>
        editAnchor((a) => {
          a.allocationHead = "b".repeat(40);
        }),
    ],
    [
      "SPARE_NO_ANCHOR",
      {},
      () =>
        editAnchor((a) => {
          delete a.sidecar;
        }),
    ],
    [
      "SPARE_NO_ANCHOR",
      {},
      () =>
        editAnchor((a) => {
          a.extra = 1;
        }),
    ],
    ["SPARE_PROJECT_RUNNING", {}, withFile("running")],
    [
      "SPARE_PROJECT_TOUCHED",
      {},
      withFile(`started-${cid}`, "2026-12-06T11:00:00Z\n"),
    ],
    [
      "SPARE_PROJECT_TOUCHED",
      {},
      withFile(`finished-${cid}`, "2026-12-06T11:00:00Z\n"),
    ],
    ["SPARE_PROJECT_TOUCHED", {}, withFile("missing-container", `${cid}\n`)],
    ["SPARE_PROJECT_TOUCHED", {}, withFile("extra-container")],
    [
      "SPARE_PROJECT_TOUCHED",
      {},
      () => {
        writeFileSync(join(owner, "restore-up.log"), "x");
        return () => rmSync(join(owner, "restore-up.log"));
      },
    ],
    [
      "SPARE_PROJECT_TOUCHED",
      {},
      () => {
        writeFileSync(join(bundle, "gate.json"), "{}");
        return () => rmSync(join(bundle, "gate.json"));
      },
    ],
    [
      "SPARE_PROJECT_TOUCHED",
      {},
      () => {
        writeFileSync(join(bundle, "observed.json"), "{}");
        return () => rmSync(join(bundle, "observed.json"));
      },
    ],
    [
      "SPARE_PROJECT_MOVED",
      {},
      withFile("anchor-net", "network-id-1|10.9.9.0/24 \n"),
    ],
    ["SPARE_PROJECT_MOVED", {}, withFile("extra")],
    [
      "SPARE_PROJECT_MOVED",
      {},
      () => tamper(join(owner, "atmosphereinabox/state/pds3.secrets.json")),
    ],
    [
      "SPARE_PROJECT_MOVED",
      {},
      () => tamper(join(owner, "atmosphereinabox/compose.yaml")),
    ],
    ["SPARE_BUILD_OUTPUT", {}, () => tamper(join(bundle, "sidecar.json"))],
    ["SPARE_BUILD_OUTPUT", {}, () => tamper(join(bundle, "facts.json"))],
    [
      "SPARE_BUILD_OUTPUT",
      {},
      () => tamper(join(bundle, "pre-departure.json")),
    ],
    [
      "SPARE_BUILD_OUTPUT",
      {},
      () => {
        const original = readFileSync(join(bundle, "pre-departure.json"));
        rmSync(join(bundle, "pre-departure.json"));
        return () =>
          writeFileSync(join(bundle, "pre-departure.json"), original, {
            mode: 0o600,
          });
      },
    ],
    [
      "SPARE_BUILD_OUTPUT",
      {},
      () =>
        editAnchor((a) => {
          a.preDeparture = "absent";
        }),
    ],
    [
      "SPARE_NO_ANCHOR",
      {},
      () =>
        editAnchor((a) => {
          delete a.preDeparture;
        }),
    ],
    [
      "SPARE_BUILD_OUTPUT",
      {},
      () => {
        // The anchor recorded build-summary.json as absent; one appeared.
        writeFileSync(join(bundle, "build-summary.json"), "{}");
        return () => rmSync(join(bundle, "build-summary.json"));
      },
    ],
    [
      "SPARE_BUILD_OUTPUT",
      {},
      () => tamper(join(held.state.reports[0], "receipts/rows-build.json")),
    ],
    [
      "SPARE_BUILD_OUTPUT",
      {},
      () => {
        const original = readFileSync(join(bundle, "facts.json"));
        rmSync(join(bundle, "facts.json"));
        return () =>
          writeFileSync(join(bundle, "facts.json"), original, { mode: 0o600 });
      },
    ],
    [
      "SPARE_BUILD_OUTPUT",
      {},
      () =>
        editAnchor((a) => {
          a.rowsBuild = "absent";
        }),
    ],
    ["SPARE_IMAGE_IDENTITY", {}, withFile("helper-drift")],
    ["SPARE_IMAGE_IDENTITY", {}, withFile("pds-record-drift")],
    ["SPARE_IMAGE_IDENTITY", { mode: "browser-drift" }, () => () => {}],
    [
      "SPARE_CLOCK",
      {},
      () =>
        editAnchor((a) => {
          a.stoppedAt = new Date(Date.now() - 25 * 3600e3).toISOString();
        }),
    ],
    [
      "SPARE_CLOCK",
      {},
      () =>
        editAnchor((a) => {
          a.stoppedAt = new Date(Date.now() + 3600e3).toISOString();
        }),
    ],
    ["SPARE_HEAD_RULE", { head: "b".repeat(40) }, () => () => {}],
    ["SPARE_HEAD_RULE", {}, withFile("spare-diff", "src/server.ts\0")],
    [
      "SPARE_REBUILD_NEEDED",
      {},
      withFile("spare-diff", "tests/support/departure-facts-build-run.mjs\0"),
    ],
    ["SPARE_ROOT_CAUSE", { rootCause: null }, () => () => {}],
  ];
  try {
    for (const [code, options, arrange] of cases) {
      const undo = arrange();
      try {
        refusedCleanly(capture(held, owner, options), owner, code);
      } finally {
        undo();
      }
    }
    // spare.json present: ALREADY_USED before any Docker call, in either mode.
    writeFileSync(join(owner, "spare.json"), "{}", { mode: 0o600 });
    for (const options of [capture, spare].map((call) => call(held, owner))) {
      assert.notEqual(options.result.status, 0);
      assert.match(options.out, /code=DEPARTURE_FACTS_SPARE_ALREADY_USED\b/);
      // Only the launcher's context checks ran; no call touched the project.
      assert.doesNotMatch(
        options.calls,
        /^--context \S+ (?!context inspect|info )/m,
      );
    }
    rmSync(join(owner, "spare.json"));
    // After every refusal the run is unchanged and still admissible.
    const admitted = capture(held, owner, { env: HOLD_FAILED });
    assert.match(admitted.out, /spare-admission mode=capture/, admitted.out);
    assert.match(admitted.out, /departure-facts spare=consumed/);
  } finally {
    finish(held);
  }
});

// --- part 2: the capture-mode run (CS3-CS12) ---------------------------------

const sha = (path) =>
  `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
const modeOf = (path) => statSync(path).mode & 0o777;
const readRecord = (owner) =>
  JSON.parse(readFileSync(join(owner, "spare.json"), "utf8"));
const archiveFiles = (bundle) => {
  const found = {};
  for (const name of readdirSync(join(bundle, "archives")))
    found[`archives/${name}`] = sha(join(bundle, "archives", name));
  return found;
};
const capturedHold = (options = {}, env = HOLD_FAILED) => {
  const context = anchoredHold(options);
  useSpareHead(context.held);
  const ran = capture(context.held, context.owner, { head: SPARE_HEAD, env });
  return { ...context, ran };
};

test("CS3 spare.json in capture mode carries mode and the anchor digest, restore mode gains mode, and a second invocation is ALREADY_USED", () => {
  const { held, owner, ran } = capturedHold();
  try {
    assert.match(ran.out, /departure-facts spare=consumed/, ran.out);
    const record = readRecord(owner);
    assert.deepEqual(Object.keys(record).sort(), [
      "admittedAt",
      "allocationHead",
      "changed",
      "mode",
      "preCaptureDigest",
      "rootCause",
      "spareHead",
    ]);
    assert.equal(record.mode, "capture");
    assert.equal(record.preCaptureDigest, sha(anchorOf(owner)));
    assert.equal(record.spareHead, SPARE_HEAD);
    assert.equal(modeOf(join(owner, "spare.json")), 0o600);
    // Consumed before the first state-changing call of the spare.
    const consumed = ran.out.indexOf("departure-facts spare=consumed");
    assert.ok(consumed < ran.out.indexOf("spare phase=capture status=started"));
    for (const call of [capture, spare]) {
      const again = call(held, owner, { head: SPARE_HEAD });
      assert.notEqual(again.result.status, 0);
      assert.match(again.out, /code=DEPARTURE_FACTS_SPARE_ALREADY_USED\b/);
      assert.doesNotMatch(
        again.calls,
        /^--context \S+ (?!context inspect|info )/m,
      );
    }
  } finally {
    finish(held);
  }
  const restoring = heldBundle();
  try {
    useSpareHead(restoring.held);
    spare(restoring.held, restoring.owner, {
      head: SPARE_HEAD,
      env: HOLD_FAILED,
    });
    const record = readRecord(restoring.owner);
    assert.equal(record.mode, "restore");
    assert.equal(record.sealDigest, sha(join(restoring.owner, "seal.json")));
    assert.equal("preCaptureDigest" in record, false);
    assert.equal(
      Object.keys(JSON.parse(readFileSync(join(restoring.owner, "seal.json"))))
        .length,
      8,
    );
  } finally {
    finish(restoring.held);
  }
});

test("CS4 the capture-mode run keeps the order and exclusions of the decision", () => {
  const { held, ran } = capturedHold({}, { DEPARTURE_FACTS_STUB_LEG_FAIL: "" });
  try {
    assert.equal(ran.result.status, 0, ran.out);
    order(
      ran.out,
      "departure-facts spare=consumed",
      "departure-facts spare phase=capture status=started",
      "departure-facts helpers-left=0",
      "departure-facts captured volumes=4",
      "departure-facts spare phase=capture status=finished",
      "departure-facts spare phase=restore status=started",
      "restore-gate head=spare",
      "restore-gate result=passed",
      "departure-facts spare phase=legs status=started",
      "departure-facts leg=A exit=0",
      "departure-facts spare phase=receipts status=started",
      "departure-facts spare phase=teardown status=started",
      "bundle=absent",
    );
    assert.doesNotMatch(
      ran.out,
      /spare phase=stop|departure-facts stopped containers=/,
    );
    const archiving = ran.calls
      .split("\n")
      .filter((line) => line.includes("tar -cpf"));
    assert.equal(archiving.length, 4);
    for (const line of archiving)
      assert.match(line, /_[a-z0-9-]+:\/volume:ro /);
    // Nothing that stops, starts, brings up or restores runs before the seal,
    // which is written after the last archive helper and before the restore.
    const firstRestore = ran.calls.indexOf("tar -xpf");
    assert.ok(firstRestore > ran.calls.lastIndexOf("tar -cpf"));
    assert.doesNotMatch(
      ran.calls.slice(0, firstRestore),
      /^--context \S+ (stop|start|up|kill|restart|create|compose|rm --force (?!helper))/m,
    );
    assert.doesNotMatch(ran.calls, /^--context \S+ stop /m);
    assert.doesNotMatch(
      ran.calls,
      /aiab create|aiab init|build-slot stub=written/,
    );
    const beforeDown = ran.calls.slice(0, ran.calls.search(/compose .* down /));
    assert.doesNotMatch(
      beforeDown,
      /^--context \S+ (volume|network) (rm|create)\b/m,
    );
    order(ran.calls, "tar -cpf", "tar -xpf", "aiab up --build", " down ");
  } finally {
    finish(held);
  }
});

test("CS7 the spare-made seal has exactly twelve private keys, restore mode refuses it and a main seal keeps eight", () => {
  const { held, owner, ran } = capturedHold();
  try {
    const seal = join(owner, "seal.json");
    assert.ok(existsSync(seal), ran.out);
    const sealed = JSON.parse(readFileSync(seal, "utf8"));
    assert.deepEqual(Object.keys(sealed).sort(), [
      "allocationHead",
      "buildSummary",
      "capture",
      "captureHead",
      "facts",
      "index",
      "manifest",
      "preCapture",
      "preDeparture",
      "rowsBuild",
      "sidecar",
      "spareRecord",
    ]);
    assert.equal(modeOf(seal), 0o600);
    assert.equal(
      sealed.preDeparture,
      sha(join(owner, "bundle/pre-departure.json")),
    );
    assert.equal(sealed.capture, "completed-by-spare");
    assert.equal(sealed.allocationHead, HEAD);
    assert.equal(sealed.captureHead, SPARE_HEAD);
    assert.equal(sealed.preCapture, sha(anchorOf(owner)));
    assert.equal(sealed.spareRecord, sha(join(owner, "spare.json")));
    assert.equal(sealed.manifest, sha(join(owner, "bundle/manifest.json")));
    // The manifest keeps its meaning: the head that captured.
    assert.equal(
      JSON.parse(readFileSync(join(owner, "bundle/manifest.json"), "utf8"))
        .worktreeHead,
      SPARE_HEAD,
    );
    // Restore mode never accepts a spare-made seal.
    const record = readFileSync(join(owner, "spare.json"));
    rmSync(join(owner, "spare.json"));
    refusedCleanly(
      spare(held, owner, { head: SPARE_HEAD }),
      owner,
      "SPARE_CAPTURE_INCOMPLETE",
    );
    writeFileSync(join(owner, "spare.json"), record, { mode: 0o600 });
  } finally {
    finish(held);
  }
});

test("CS5 partial output of a failed capture ends under bundle/failed-capture/ byte-identical, and leftover helpers are removed by label", () => {
  const cases = {
    "archives only": (bundle) => {
      rmSync(join(bundle, "index.json"));
      rmSync(join(bundle, "manifest.json"));
    },
    "archives with index and manifest": () => {},
    none: (bundle) => {
      rmSync(join(bundle, "archives"), { recursive: true });
      rmSync(join(bundle, "index.json"));
      rmSync(join(bundle, "manifest.json"));
    },
  };
  for (const [label, shape] of Object.entries(cases)) {
    const { held, owner, bundle } = anchoredHold();
    try {
      shape(bundle);
      const before = {};
      if (existsSync(join(bundle, "archives")))
        Object.assign(before, archiveFiles(bundle));
      for (const name of ["index.json", "manifest.json"])
        if (existsSync(join(bundle, name)))
          before[name] = sha(join(bundle, name));
      useSpareHead(held);
      writeFileSync(join(held.harness.dir, "helper-left"), "");
      const ran = capture(held, owner, { head: SPARE_HEAD, env: HOLD_FAILED });
      assert.match(ran.out, /helpers-left=1/, `${label}: ${ran.out}`);
      assert.match(ran.out, /captured volumes=4/, label);
      assert.match(ran.calls, /rm --force helper-left-container/);
      const parked = join(bundle, "failed-capture");
      assert.equal(modeOf(parked), 0o700, label);
      const after = {};
      for (const name of readdirSync(parked, { recursive: true }))
        if (statSync(join(parked, name)).isFile())
          after[name] = sha(join(parked, name));
      assert.deepEqual(after, before, label);
      assert.ok(existsSync(join(owner, "seal.json")), label);
    } finally {
      finish(held);
    }
  }
});

test("CS6 an anchor fact that changes during the spare's capture fails before the seal with a fixed code", () => {
  const cases = [
    ["during-running", "SPARE_PROJECT_RUNNING"],
    ["during-sidecar", "SPARE_BUILD_OUTPUT"],
    ["during-predeparture", "SPARE_BUILD_OUTPUT"],
    ["during-helper-drift", "SPARE_IMAGE_IDENTITY"],
    ["during-iid", "SPARE_PROJECT_TOUCHED"],
  ];
  for (const [hook, code] of cases) {
    const { held, owner } = anchoredHold();
    try {
      useSpareHead(held);
      writeFileSync(join(held.harness.dir, hook), "");
      const ran = capture(held, owner, { head: SPARE_HEAD, env: HOLD_FAILED });
      assert.notEqual(ran.result.status, 0, hook);
      assert.match(
        ran.out,
        new RegExp(`code=DEPARTURE_FACTS_${code}\\b`),
        hook,
      );
      assert.equal(existsSync(join(owner, "seal.json")), false, hook);
      assert.doesNotMatch(ran.calls, /tar -xpf/, hook);
      assert.match(ran.out, /Held bundle for root-cause pass/, hook);
    } finally {
      finish(held);
    }
  }
});

test("CS6b a browser image that differs in the spare's manifest from the anchor's fails before the seal even when the tag is back at the anchor's id", () => {
  const { held, owner } = anchoredHold();
  try {
    useSpareHead(held);
    // The tag reads another id once, for the capture's own image collection,
    // and the anchor's id again at the re-check.
    writeFileSync(join(held.harness.dir, "during-sweep-browser"), "");
    const ran = capture(held, owner, { head: SPARE_HEAD, env: HOLD_FAILED });
    assert.notEqual(ran.result.status, 0);
    assert.match(ran.out, /code=DEPARTURE_FACTS_SPARE_IMAGE_IDENTITY\b/);
    assert.ok(
      readFileSync(join(owner, "bundle/manifest.json"), "utf8").includes(
        hex64("7"),
      ),
    );
    assert.equal(existsSync(join(owner, "seal.json")), false);
    assert.doesNotMatch(ran.calls, /tar -xpf/);
  } finally {
    finish(held);
  }
});

test("CR-14 a spare whose capture sees another head than the admitted spare head refuses before the seal with SPARE_HEAD_RULE", () => {
  const { held, owner } = anchoredHold();
  try {
    useSpareHead(held);
    // The checkout's HEAD moves while the archives are taken, so the manifest
    // records a head other than the one spare.json admitted.
    writeFileSync(join(held.harness.dir, "during-head"), "");
    const ran = capture(held, owner, { head: SPARE_HEAD, env: HOLD_FAILED });
    assert.notEqual(ran.result.status, 0, ran.out);
    assert.match(ran.out, /code=DEPARTURE_FACTS_SPARE_HEAD_RULE\b/, ran.out);
    assert.equal(existsSync(join(owner, "seal.json")), false);
    assert.doesNotMatch(ran.calls, /tar -xpf/);
  } finally {
    finish(held);
  }
});

test("CR-15 restore admission refuses a main seal that is not a private regular file, before spare.json", () => {
  const { held, owner } = heldBundle();
  const seal = join(owner, "seal.json");
  try {
    for (const mode of [0o644, 0o640, 0o400]) {
      chmodSync(seal, mode);
      refusedCleanly(spare(held, owner), owner, "SPARE_CAPTURE_INCOMPLETE");
    }
    chmodSync(seal, 0o600);
    const admitted = spare(held, owner);
    assert.match(admitted.out, /departure-facts spare=consumed/, admitted.out);
  } finally {
    finish(held);
  }
});

test("CR-16 an anchor that turns 24 hours old while the spare's git calls run is refused as SPARE_CLOCK at consumption, with no spare.json", () => {
  const { held, owner } = anchoredHold();
  try {
    useSpareHead(held);
    const anchor = readAnchor(owner);
    anchor.stoppedAt = new Date(Date.now() - 24 * 3600e3 + 4000).toISOString();
    writeFileSync(anchorOf(owner), JSON.stringify(anchor), { mode: 0o600 });
    // Every git diff takes five seconds: the late admission passes first.
    writeFileSync(join(held.harness.dir, "git-slow"), "");
    const ran = capture(held, owner, { head: SPARE_HEAD, env: HOLD_FAILED });
    assert.match(ran.out, /spare-admission mode=capture late=checked/, ran.out);
    refusedCleanly(ran, owner, "SPARE_CLOCK");
  } finally {
    finish(held);
  }
});

test("R-3 restore admission refuses a bundle captured over 24 hours ago, or in the future, as SPARE_CLOCK before spare.json", () => {
  for (const hours of [25, -1]) {
    const { held, owner } = heldBundle();
    try {
      const manifestPath = join(owner, "bundle/manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.capturedAt = new Date(Date.now() - hours * 3600e3).toISOString();
      writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
      // Keep the seal true to the edited bundle, so only the clock refuses.
      const sealPath = join(owner, "seal.json");
      const sealed = JSON.parse(readFileSync(sealPath, "utf8"));
      sealed.manifest = sha(manifestPath);
      writeFileSync(sealPath, JSON.stringify(sealed), { mode: 0o600 });
      refusedCleanly(spare(held, owner), owner, "SPARE_CLOCK");
    } finally {
      finish(held);
    }
  }
});

test("CS8 guard and release admit the spare head in capture mode before the seal and with a matching seal, and refuse every forged record", () => {
  const unsealed = anchoredHold();
  try {
    useSpareHead(unsealed.held);
    const owners = ["owner.json", "pre-capture.json"].map((name) =>
      sha(join(unsealed.owner, name)),
    );
    writeFileSync(join(unsealed.held.harness.dir, "during-sidecar"), "");
    const failed = capture(unsealed.held, unsealed.owner, {
      head: SPARE_HEAD,
      env: HOLD_FAILED,
    });
    assert.ok(existsSync(join(unsealed.owner, "spare.json")), failed.out);
    assert.equal(existsSync(join(unsealed.owner, "seal.json")), false);
    // Never written by the spare.
    assert.deepEqual(
      ["owner.json", "pre-capture.json"].map((name) =>
        sha(join(unsealed.owner, name)),
      ),
      owners,
    );
    // Restore in capture mode without the spare's own seal is refused.
    const logged = readFileSync(unsealed.held.harness.log, "utf8").length;
    const direct = directStop(unsealed.held, unsealed.owner, "restore");
    assert.notEqual(direct.result.status, 0);
    assert.match(direct.out, /code=DEPARTURE_FACTS_SPARE_CAPTURE_INCOMPLETE/);
    assert.doesNotMatch(
      readFileSync(unsealed.held.harness.log, "utf8").slice(logged),
      /tar -xpf/,
    );
    // A wrong anchor digest refuses release; the true one admits it.
    const record = readRecord(unsealed.owner);
    writeFileSync(
      join(unsealed.owner, "spare.json"),
      JSON.stringify({
        ...record,
        preCaptureDigest: `sha256:${"0".repeat(64)}`,
      }),
      { mode: 0o600 },
    );
    assert.notEqual(release(unsealed.held, unsealed.owner).status, 0);
    assert.ok(existsSync(join(unsealed.owner, "bundle/manifest.json")));
    writeFileSync(join(unsealed.owner, "spare.json"), JSON.stringify(record), {
      mode: 0o600,
    });
    const released = release(unsealed.held, unsealed.owner);
    assert.equal(released.status, 0, released.stderr + released.stdout);
  } finally {
    finish(unsealed.held);
  }
  const { held, owner, ran } = capturedHold();
  try {
    assert.ok(existsSync(join(owner, "seal.json")), ran.out);
    const spareFile = join(owner, "spare.json");
    const sealFile = join(owner, "seal.json");
    const original = {
      spare: readFileSync(spareFile),
      seal: readFileSync(sealFile),
    };
    const sealed = JSON.parse(original.seal);
    const record = JSON.parse(original.spare);
    const tries = [
      ["loosened spare.json", () => chmodSync(spareFile, 0o644)],
      [
        "extra key in spare.json",
        () =>
          writeFileSync(spareFile, JSON.stringify({ ...record, extra: 1 }), {
            mode: 0o600,
          }),
      ],
      [
        "main-shaped seal",
        () => {
          const main = { ...sealed };
          for (const key of [
            "capture",
            "captureHead",
            "preCapture",
            "spareRecord",
          ])
            delete main[key];
          writeFileSync(sealFile, JSON.stringify(main));
        },
      ],
      ...["captureHead", "preCapture", "spareRecord", "allocationHead"].map(
        (key) => [
          `seal naming another ${key}`,
          () =>
            writeFileSync(
              sealFile,
              JSON.stringify({ ...sealed, [key]: "c".repeat(40) }),
            ),
        ],
      ),
      ["loosened anchor", () => chmodSync(anchorOf(owner), 0o644)],
    ];
    for (const [label, change] of tries) {
      change();
      assert.notEqual(release(held, owner).status, 0, label);
      assert.ok(existsSync(join(owner, "bundle/manifest.json")), label);
      writeFileSync(spareFile, original.spare, { mode: 0o600 });
      writeFileSync(sealFile, original.seal, { mode: 0o600 });
      for (const path of [anchorOf(owner), spareFile, sealFile])
        chmodSync(path, 0o600);
    }
    // The matching seal admits the spare head.
    const released = release(held, owner);
    assert.equal(released.status, 0, released.stderr + released.stdout);
    assert.equal(existsSync(owner), false);
  } finally {
    finish(held);
  }
});

// Moves the clock of the snapshot script's gate verb only.
function clockShift(held, hours) {
  const preload = join(held.harness.dir, "clock-shift.mjs");
  writeFileSync(
    preload,
    `if (process.argv[1]?.endsWith("departure-facts-snapshot.mjs") && process.argv[2] === "gate") { const now = Date.now; Date.now = () => now() + ${hours} * 3600e3; }\n`,
  );
  return { NODE_OPTIONS: `--import ${preload}` };
}

test("CS9 gate tokens in capture mode: head=spare at a different spare head, head=same at the allocation head, a moved head never passes, and the clock runs from stoppedAt", () => {
  const atSpare = capturedHold({}, { DEPARTURE_FACTS_STUB_LEG_FAIL: "" });
  try {
    assert.equal(atSpare.ran.result.status, 0, atSpare.ran.out);
    assert.match(atSpare.ran.out, /restore-gate head=spare\b/);
    assert.doesNotMatch(atSpare.ran.out, /restore-gate head=same\b/);
  } finally {
    finish(atSpare.held);
  }
  const atAllocation = anchoredHold();
  try {
    const ran = capture(atAllocation.held, atAllocation.owner, {
      env: { DEPARTURE_FACTS_STUB_LEG_FAIL: "" },
    });
    assert.equal(ran.result.status, 0, ran.out);
    assert.match(ran.out, /restore-gate head=same\b/);
    assert.doesNotMatch(ran.out, /head=spare/);
  } finally {
    finish(atAllocation.held);
  }
  for (const hook of ["during-dirty", "during-head"]) {
    const moved = anchoredHold();
    try {
      useSpareHead(moved.held);
      writeFileSync(join(moved.held.harness.dir, hook), "");
      const ran = capture(moved.held, moved.owner, {
        head: SPARE_HEAD,
        env: HOLD_FAILED,
      });
      assert.notEqual(ran.result.status, 0, hook);
      assert.doesNotMatch(
        ran.out,
        /restore-gate head=spare|result=passed/,
        hook,
      );
    } finally {
      finish(moved.held);
    }
  }
  // The clock: 23.5 hours since the stop at admission, a fresh capture, and a
  // gate that runs an hour later.
  for (const [shift, clock] of [
    [0, "sane"],
    [1, "insane"],
  ]) {
    const old = anchoredHold();
    try {
      useSpareHead(old.held);
      const anchor = readAnchor(old.owner);
      anchor.stoppedAt = new Date(Date.now() - 23.5 * 3600e3).toISOString();
      writeFileSync(anchorOf(old.owner), JSON.stringify(anchor), {
        mode: 0o600,
      });
      const ran = capture(old.held, old.owner, {
        head: SPARE_HEAD,
        env: { ...HOLD_FAILED, ...clockShift(old.held, shift) },
      });
      assert.match(ran.out, new RegExp(`restore-gate clock=${clock}`), ran.out);
      if (shift > 0) assert.match(ran.out, /code=DEPARTURE_FACTS_GATE/);
    } finally {
      finish(old.held);
    }
  }
});

test("CS10 the identity file of a capture-mode spare names both heads, the anchor, the seal and the capture statement, under <report>/spare/, and the merge checks the build rows against the seal", () => {
  const { held, owner } = capturedHold();
  try {
    const [report] = held.state.reports;
    const identity = readFileSync(
      join(report, "spare/departure-facts-restore-gate.txt"),
      "utf8",
    );
    const record = readRecord(owner);
    assert.match(
      identity,
      new RegExp(
        `^spare-identity mode=capture allocation-head=${HEAD} spare-head=${SPARE_HEAD} root-cause=${ROOT_CAUSE} anchor=${record.preCaptureDigest} seal=${sha(join(owner, "seal.json"))}$`,
        "m",
      ),
    );
    assert.match(identity, /^bundle-capture=completed-by-spare$/m);
    assert.match(
      identity,
      /^bundle-identity .* captured-at=\S+ stopped-at=\S+$/m,
    );
    assert.match(
      identity,
      /^spare-changed path=tests\/support\/departure-facts-legs\.mjs$/m,
    );
    assert.ok(
      identity.includes(
        "this receipt is from the harness-only spare; the main attempt's capture did not complete; the spare captured the stopped project, whose containers had not been started since the build's services were stopped, and then restored it; the spare head differs from the build's head only in the listed harness files; the build was not repeated.",
      ),
    );
    assert.doesNotMatch(identity, /restored a second time/);
    // The spare writes apart; the main attempt's build rows were copied after
    // they matched the anchor.
    assert.equal(
      sha(join(report, "spare/receipts/rows-build.json")),
      sha(join(report, "receipts/rows-build.json")),
    );
    assert.equal(
      sha(join(report, "receipts/rows-build.json")),
      JSON.parse(readFileSync(join(owner, "seal.json"), "utf8")).rowsBuild,
    );
    const merge = (target) =>
      spawnSync(
        process.execPath,
        [
          join(root, "tests/support/departure-facts-merge.mjs"),
          target,
          join(owner, "seal.json"),
        ],
        { encoding: "utf8" },
      );
    // The stubbed legs write no matrix rows, so a passing merge (exit 0) is
    // out of reach here (B6 in departure-facts-run.test.mjs covers it with
    // real rows). What this run shows: the seal check passes and the only
    // refusal is the matrix coverage, never the seal.
    const good = merge(join(report, "spare/receipts"));
    assert.equal(good.status, 1);
    assert.match(
      `${good.stdout}${good.stderr}`,
      /do not cover the matrix exactly once/,
    );
    assert.doesNotMatch(`${good.stdout}${good.stderr}`, /RECEIPT_SEAL/);
    const rows = join(report, "spare/receipts/rows-build.json");
    writeFileSync(rows, `${readFileSync(rows, "utf8")} `);
    const bad = merge(join(report, "spare/receipts"));
    assert.notEqual(bad.status, 0);
    assert.match(
      `${bad.stdout}${bad.stderr}`,
      /code=DEPARTURE_FACTS_RECEIPT_SEAL/,
    );
    assert.equal(held.state.leaked, false);
  } finally {
    finish(held);
  }
});

test("CS11 end, release, a signal and a failed-departure bundle follow the end-of-spare rules in capture mode", async () => {
  // A failed capture tears down without the hold switch.
  const torn = anchoredHold();
  try {
    useSpareHead(torn.held);
    writeFileSync(join(torn.held.harness.dir, "during-sidecar"), "");
    const ran = capture(torn.held, torn.owner, {
      head: SPARE_HEAD,
      env: { DEPARTURE_FACTS_HOLD_BUNDLE: "0" },
    });
    assert.notEqual(ran.result.status, 0);
    order(
      ran.out,
      "spare phase=capture status=failed",
      "spare phase=teardown status=started",
      "bundle=absent",
    );
    assert.equal(existsSync(torn.owner), false);
  } finally {
    finish(torn.held);
  }
  // A failed-departure bundle: leg X only, non-zero.
  const departed = anchoredHold({ DEPARTURE_FACTS_STUB_DEPARTURE: "failed" });
  try {
    for (const g of ["A", "B", "X"])
      rmSync(join(departed.held.harness.marks, `started-${g}`), {
        force: true,
      });
    const ran = capture(departed.held, departed.owner, {
      env: { DEPARTURE_FACTS_HOLD_BUNDLE: "0" },
    });
    assert.notEqual(ran.result.status, 0, ran.out);
    assert.match(ran.out, /departure=failed: only leg X runs/);
    assert.doesNotMatch(ran.out, /departure-facts leg=[AB] /);
    assert.ok(existsSync(join(departed.held.harness.marks, "started-X")));
  } finally {
    finish(departed.held);
  }
  // A signal during the capture: no seal, no restore, then torn down or held.
  for (const hold of ["0", "1"]) {
    const { held, owner } = anchoredHold();
    useSpareHead(held);
    const logged = readFileSync(held.harness.log, "utf8").length;
    writeFileSync(join(held.harness.dir, "capture-hang"), "");
    const child = spawn(
      "bash",
      [join(root, "tests/local.sh"), "departure-facts-spare", owner],
      {
        env: {
          ...held.harness.env,
          DEPARTURE_FACTS_STUB_LEG_FAIL: "",
          DEPARTURE_FACTS_HOLD_BUNDLE: hold,
          DEPARTURE_FACTS_SPARE_MODE: "capture",
          DEPARTURE_FACTS_SPARE_HEAD: SPARE_HEAD,
          DEPARTURE_FACTS_SPARE_ROOT_CAUSE: ROOT_CAUSE,
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      },
    );
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const exited = new Promise((done) =>
      child.on("close", (code, signal) => done(code ?? `signal-${signal}`)),
    );
    const hanging = join(held.harness.dir, "capture-hanging");
    for (let i = 0; i < 300 && !existsSync(hanging); i++) await delay(100);
    assert.ok(existsSync(hanging), out);
    process.kill(child.pid, "SIGTERM");
    const code = await Promise.race([
      exited,
      delay(60000).then(() => {
        process.kill(-child.pid, "SIGKILL");
        return "timeout";
      }),
    ]);
    try {
      assert.equal(code, 143, out);
      assert.doesNotMatch(out, /spare phase=restore/);
      assert.doesNotMatch(
        readFileSync(held.harness.log, "utf8").slice(logged),
        /tar -xpf/,
      );
      if (hold === "0") {
        order(out, "spare phase=teardown status=started", "bundle=absent");
        assert.equal(existsSync(owner), false);
      } else {
        assert.match(out, /Held bundle for root-cause pass: \S+/);
        assert.equal(existsSync(join(owner, "seal.json")), false);
        assert.ok(existsSync(join(owner, "spare.json")));
      }
    } finally {
      finish(held);
    }
  }
});

test("CS12 docs/testing.md describes the capture mode and no longer says a failed capture ends the round", () => {
  const docs = readFileSync(join(root, "docs/testing.md"), "utf8").replace(
    /\s+/g,
    " ",
  );
  assert.doesNotMatch(docs, /A failed capture ends the round/);
  assert.doesNotMatch(docs, /pending the owner's answer/);
  for (const phrase of [
    "DEPARTURE_FACTS_SPARE_MODE=capture",
    "pre-capture.json",
    "bundle/failed-capture/",
    "read-only archive mounts",
    "at a spare head that differs from the allocation head the gate prints `head=spare` (at the allocation head it prints `head=same`)",
    "same single spare",
    "A stop that failed and left containers running is not admitted",
    "a seal that does not verify",
    "return to the owner",
  ])
    assert.ok(docs.includes(phrase), phrase);
});

// --- PR #71 CodeRabbit unit C: launcher (CR-1 to CR-4, C7) ---

test("CR-1 a helper that cannot be removed at cleanup keeps the run directory and fails the run", () => {
  const ctx = run("helper-stuck");
  try {
    const { result, state } = ctx;
    assert.notEqual(result.status, 0);
    assert.match(state.calls, /rm --force stuck-helper-container/);
    assert.match(state.out, /preserved \S+/i);
    assert.doesNotMatch(state.out, /disposable-checkout=absent/);
    assert.ok(state.owners.length > 0);
    for (const owner of state.owners)
      assert.ok(existsSync(join(owner, "owner.json")), owner);
  } finally {
    finish(ctx);
  }
});

test("CR-2 the real build slot finds the access projection the launcher wrote", () => {
  const ctx = run("success", { env: { DEPARTURE_FACTS_SLOT_STUB: "" } });
  try {
    const { state } = ctx;
    assert.doesNotMatch(state.out, /code=DEPARTURE_FACTS_ALLOCATION/);
    assert.match(
      state.calls,
      /compose .* run .*incoming-access\.json:\/run\/incoming-access\.json:ro/,
    );
  } finally {
    finish(ctx);
  }
});

test("CRC-S1 a failed access preparation stops the launcher before the build starts", () => {
  const ctx = run("access-invalid");
  try {
    const { result, state } = ctx;
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(
      state.out,
      /departure-facts phase=build status=started/,
    );
  } finally {
    finish(ctx);
  }
});

for (const [label, query] of [
  ["image ls", "image ls -q"],
  ["volume ls", "volume ls -q"],
  ["network ls", "network ls -q"],
]) {
  test(`CR-3 a failed ${label} query keeps the held directory in release`, () => {
    const held = run("success", {
      env: {
        DEPARTURE_FACTS_STUB_LEG_FAIL: "A",
        DEPARTURE_FACTS_HOLD_BUNDLE: "1",
      },
    });
    try {
      const [owner] = held.state.owners;
      assert.ok(existsSync(join(owner, "bundle/manifest.json")));
      const failing = release(
        { harness: { env: { ...held.harness.env, FAIL_QUERY: query } } },
        owner,
      );
      assert.notEqual(failing.status, 0);
      assert.doesNotMatch(failing.stdout, /bundle=absent/);
      assert.ok(existsSync(join(owner, "bundle/manifest.json")));
      const closed = release(held, owner);
      assert.equal(closed.status, 0, closed.stderr + closed.stdout);
      assert.equal(existsSync(owner), false);
    } finally {
      finish(held);
    }
  });
}

test("CR-4 (static) the step launches under recording traps and installs the real ones after taking the pid", () => {
  const launcher = readFileSync(join(root, "tests/local.sh"), "utf8");
  const start = launcher.indexOf("run_departure_step() {");
  assert.ok(start > 0);
  const body = launcher.slice(start, launcher.indexOf("\n    }\n", start));
  const at = (needle) => {
    const index = body.indexOf(needle);
    assert.ok(index >= 0, `missing: ${needle}`);
    return index;
  };
  const record = at("trap 'pending=130' INT");
  assert.ok(at("trap 'pending=143' TERM") > 0);
  const launch = at("setsid ");
  const pid = at("departure_pid=$!");
  const real = at("trap 'stop_departure; exit 130' INT");
  const handle = at('if [[ -n "$pending" ]]');
  assert.ok(record < launch && launch < pid && pid < real && real < handle);
  assert.ok(handle < at('wait "$departure_pid"'));
  assert.doesNotMatch(body.slice(0, pid), /stop_departure; exit/);
});

test("C7 the spare's operator comments name both modes and match the code", () => {
  const shell = readFileSync(
    join(root, "tests/support/departure-facts-spare.sh"),
    "utf8",
  );
  const header = shell
    .split("\n")
    .slice(0, 12)
    .map((line) => line.replace(/^# ?/, ""))
    .join(" ");
  assert.match(header, /DEPARTURE_FACTS_SPARE_MODE/);
  assert.match(header, /capture/);
  assert.doesNotMatch(header, /never builds, captures/);
  assert.match(header, /never builds, runs\s+`prepare` or `sandbox create`/);
  const launcher = readFileSync(join(root, "tests/local.sh"), "utf8");
  const comment = launcher.slice(
    launcher.indexOf("departure-facts-spare)"),
    launcher.indexOf("exec bash", launcher.indexOf("departure-facts-spare)")),
  );
  assert.doesNotMatch(comment, /One re-restore of the held bundle/);
  assert.match(comment, /capture/);
  const module = readFileSync(
    join(root, "tests/support/departure-facts-spare.mjs"),
    "utf8",
  );
  assert.match(module.split("\n").slice(0, 8).join("\n"), /admit-capture-late/);
});

// --- the tar binary (S4036) ---------------------------------------------------

// A directory holding every executable on the current PATH except `tar`, so a
// run that looks for tar finds none while node, bash and the rest still resolve.
function pathWithoutTar(directory) {
  const farm = join(directory, "no-tar");
  mkdirSync(farm);
  const linked = new Set(["tar"]);
  for (const entry of (process.env.PATH ?? "").split(":")) {
    if (!entry || !existsSync(entry)) continue;
    for (const name of readdirSync(entry)) {
      if (linked.has(name)) continue;
      linked.add(name);
      symlinkSync(join(entry, name), join(farm, name));
    }
  }
  return farm;
}

test("S4036 the capture archives host state with ENTRYWAY_TAR_BIN, never with a tar found on PATH", () => {
  const { held, owner } = heldBundle();
  try {
    const bundle = join(owner, "bundle");
    for (const path of [
      join(owner, "seal.json"),
      join(bundle, "archives"),
      join(bundle, "gate.json"),
      join(bundle, "observed.json"),
      join(bundle, "manifest.json"),
      join(held.harness.dir, "running"),
    ])
      rmSync(path, { recursive: true, force: true });
    const poisoned = join(held.harness.dir, "poisoned");
    mkdirSync(poisoned);
    writeFileSync(
      join(poisoned, "tar"),
      `#!/bin/bash\ntouch "${held.harness.marks}/poisoned-tar"\nexit 1\n`,
      { mode: 0o755 },
    );
    const captured = directStop(held, owner, "capture", {
      PATH: `${poisoned}:${held.harness.env.PATH}`,
    });
    assert.equal(captured.result.status, 0, captured.out);
    assert.match(captured.out, /captured volumes=4 /);
    assert.equal(existsSync(join(held.harness.marks, "poisoned-tar")), false);
    assert.ok(existsSync(join(bundle, "archives/host-state.tar")));
  } finally {
    finish(held);
  }
});

test("S4036 a missing tar stops the main run before the build phase with the fixed code", () => {
  const harness = newHarness("success");
  const result = spawnSync(
    "bash",
    [join(root, "tests/local.sh"), "departure-facts"],
    {
      encoding: "utf8",
      timeout: 120000,
      env: {
        ...harness.env,
        PATH: `${join(harness.dir, "bin")}:${pathWithoutTar(harness.dir)}`,
      },
    },
  );
  const state = settle(harness, result);
  try {
    assert.equal(result.status, 2, state.out);
    assert.match(state.out, /code=DEPARTURE_FACTS_TOOLS/);
    assert.doesNotMatch(
      state.out,
      /departure-facts phase=(build|capture|restore|gate|legs|receipts) /,
    );
    assert.deepEqual(readdirSync(harness.marks), []);
  } finally {
    dispose(harness, state);
  }
});

test("S4036 a missing tar stops the spare before spare.json and before any state-changing call", () => {
  const { held, owner } = heldBundle();
  try {
    const attempt = spare(held, owner, {
      env: {
        PATH: `${join(held.harness.dir, "bin")}:${pathWithoutTar(held.harness.dir)}`,
      },
    });
    assert.equal(attempt.result.status, 2, attempt.out);
    refusedCleanly(attempt, owner, "TOOLS");
    assert.doesNotMatch(attempt.out, /spare-admission/);
  } finally {
    finish(held);
  }
});
