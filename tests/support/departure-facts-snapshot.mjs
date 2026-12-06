// Snapshot tooling of the departure-facts group (plan 013a §4.3-4.4, unit
// B0-U2a): stop, capture, restore, gate and identity, run by
// run-departure-facts.sh after the owner guard accepted the step.
//
// Contributors: this script holds sandbox secrets only as opaque archive bytes
// and never reads the sidecar's values. Output is fixed tokens and codes: an
// error, a parser message or a manifest value is never printed, because any of
// them may quote a secret. The one exception is the bundle-manifest violation
// list, which names field paths with fixed words (helpers/departure-facts.mjs).
//
// Every volume operation is limited to volumes carrying this project's Compose
// label, read again immediately before use; helper containers are one-shot,
// `--rm`, network-less, labelled with the run's allocation token and swept by
// that label after every verb.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { requireExecutable } from "./executable-path.mjs";
import {
  SPARE_CAPTURE_STATEMENT,
  SPARE_RECEIPT_STATEMENT,
  SPARE_SEAL_KEYS,
  byCodeUnit,
  captureSealState,
  readPrivateBytes,
  readSpareRecord,
  spareHeadAdmitted,
} from "./departure-facts-spare-head.mjs";
import {
  ACCOUNT_STAGES,
  BundleManifestError,
  RECEIPT_STATEMENTS,
  assertBundleManifest,
} from "./helpers/departure-facts.mjs";

const HELPER_LABEL = "com.hypercerts.entryway.departure-facts-helper";
const PDS_SERVICES = Object.freeze(["pds1", "pds2", "pds3"]);
// The host's own state travels in the manifest's volume list under these
// reserved names; no Compose volume may carry one.
const HOST_STATE = "host-state";
const HOST_COMPOSE = "host-compose-yaml";
const TOKEN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SHA256_ID = /^sha256:[0-9a-f]{64}$/;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

class FactsError extends Error {
  constructor(code, details = []) {
    super(code);
    this.code = code;
    this.details = details;
  }
}
const fail = (code, details) => {
  throw new FactsError(code, details);
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const env = (name) => {
  const value = process.env[name];
  if (!value) fail("ENVIRONMENT");
  return value;
};
const project = env("SANDBOX_PROJECT");
const checkout = env("SANDBOX_CHECKOUT");
const context = env("DOCKER_CONTEXT");
const token = env("DEPARTURE_FACTS_ALLOCATION_TOKEN");
const bundle = join(dirname(env("DEPARTURE_FACTS_OWNER_MANIFEST")), "bundle");
const archives = join(bundle, "archives");
// The harness-only spare writes its own observation and gate under
// <report>/spare/, so the main attempt's copies stay untouched (decision §3.8).
const spareReport = existsSync(
  join(dirname(env("DEPARTURE_FACTS_OWNER_MANIFEST")), "spare.json"),
)
  ? join(env("ACCEPTANCE_REPORT_DIR"), "spare")
  : null;
const files = {
  manifest: join(bundle, "manifest.json"),
  index: join(bundle, "index.json"),
  facts: join(bundle, "facts.json"),
  observed: join(spareReport ?? bundle, "observed.json"),
  sidecar: join(bundle, "sidecar.json"),
  summary: join(bundle, "build-summary.json"),
  preDeparture: join(bundle, "pre-departure.json"),
  gate: join(spareReport ?? bundle, "gate.json"),
};
const projectFilter = `label=com.docker.compose.project=${project}`;
const helperFilter = `label=${HELPER_LABEL}=${token}`;

function docker(...args) {
  return execFileSync(
    requireExecutable(process.env.ENTRYWAY_DOCKER_BIN),
    ["--context", context, ...args],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 1 << 26,
    },
  );
}
function git(...args) {
  return execFileSync(
    requireExecutable(process.env.ENTRYWAY_GIT_BIN),
    ["-C", root, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
}
const lines = (text) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
const sha256 = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const fileDigest = (path) => sha256(readFileSync(path));

// Reads JSON without ever surfacing the parser's message.
function readJson(path, code) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fail(code);
  }
}
function writeSecret(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2), {
    mode: 0o600,
    flag: "w",
  });
  chmodSync(path, 0o600);
}

// --- containers and images --------------------------------------------------

const runningIds = () =>
  lines(docker("ps", "--quiet", "--filter", projectFilter));
const allIds = () =>
  lines(docker("ps", "--all", "--quiet", "--filter", projectFilter));

const CONTAINER_FORMAT =
  '{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{.Config.Image}}|{{.Image}}';
function containerFacts(id) {
  const [owner, service, image, imageId] = docker(
    "inspect",
    "--format",
    CONTAINER_FORMAT,
    id,
  )
    .trim()
    .split("|");
  if (owner !== project) fail("CONTAINER_LABEL");
  if (!TOKEN.test(service ?? "") || !SHA256_ID.test(imageId ?? ""))
    fail("IMAGE_IDENTITY");
  return { service, image, imageId };
}

// Image identities by name: one entry per service, plus the browser image when
// the project built it. Classes follow decision 2026-12-06-b0-d2b-d2d (F-2).
function collectImages() {
  const found = new Map();
  for (const id of allIds()) {
    const { service, image, imageId } = containerFacts(id);
    if (found.has(service)) fail("IMAGE_IDENTITY");
    const imageClass = PDS_SERVICES.includes(service)
      ? "reference-pds"
      : image.startsWith(project)
        ? "local"
        : "pulled";
    found.set(service, { name: service, class: imageClass, id: imageId });
  }
  try {
    const id = JSON.parse(
      docker(
        "image",
        "inspect",
        "--format",
        "{{json .Id}}",
        `${project}-browser:local`,
      ),
    );
    if (SHA256_ID.test(id))
      found.set("browser-image", { name: "browser-image", class: "local", id });
  } catch {
    // TEST_IMAGES=test builds no browser image.
  }
  return found;
}

function recordedPdsImageId() {
  const record = readJson(
    join(root, "tests/atmosphere/pds-release.json"),
    "IMAGE_IDENTITY",
  );
  try {
    const id = JSON.parse(
      docker("image", "inspect", "--format", "{{json .Id}}", record.image),
    );
    if (SHA256_ID.test(id)) return id;
  } catch {
    // reported below
  }
  return fail("IMAGE_IDENTITY");
}

// --- helper containers ------------------------------------------------------

function sweepHelpers() {
  const left = lines(
    docker("ps", "--all", "--quiet", "--filter", helperFilter),
  );
  for (const id of left) docker("rm", "--force", id);
  if (left.length > 0) fail("HELPER_LEFT");
}

const HELPER_RESULT = /^files=(\d+) tree=([0-9a-f]{64})$/;
const COUNT_AND_TREE =
  'printf "files=%s tree=%s\\n" "$(find . | wc -l | tr -d " ")" "$(find . -type f -exec sha256sum {} + | LC_ALL=C sort | sha256sum | cut -d" " -f1)"';

function helperImage() {
  return `${project}:local`;
}

// One one-shot helper per volume. `volume` was read from the project's labelled
// list moments ago and its label is read again here.
function helperRun(volume, direction, archiveName) {
  assertLabelled(volume.name, volume.short);
  const archive = `/archive/${archiveName}`;
  const script =
    direction === "archive"
      ? `set -e; cd /volume; tar -cpf ${archive} .; ${COUNT_AND_TREE}`
      : `set -e; cd /volume; find . -mindepth 1 -maxdepth 1 -exec rm -rf {} +; tar -xpf ${archive} -C /volume; ${COUNT_AND_TREE}`;
  let output;
  try {
    output = docker(
      "run",
      "--rm",
      "--pull",
      "never",
      "--network",
      "none",
      "--user",
      "0:0",
      "--label",
      `${HELPER_LABEL}=${token}`,
      "--entrypoint",
      "sh",
      "-v",
      `${volume.name}:/volume${direction === "archive" ? ":ro" : ""}`,
      "-v",
      `${archives}:/archive${direction === "archive" ? "" : ":ro"}`,
      helperImage(),
      "-c",
      script,
    );
  } catch {
    sweepHelpers();
    return fail(direction === "archive" ? "VOLUME_ARCHIVE" : "VOLUME_RESTORE");
  }
  sweepHelpers();
  const match = HELPER_RESULT.exec(lines(output).at(-1) ?? "");
  if (!match)
    fail(direction === "archive" ? "VOLUME_ARCHIVE" : "VOLUME_RESTORE");
  return { files: Number(match[1]), tree: match[2] };
}

// --- volumes and network ----------------------------------------------------

const VOLUME_FORMAT =
  '{{index .Labels "com.docker.compose.project"}}|{{index .Labels "com.docker.compose.volume"}}';
function assertLabelled(name, short) {
  const [owner, label] = docker(
    "volume",
    "inspect",
    "--format",
    VOLUME_FORMAT,
    name,
  )
    .trim()
    .split("|");
  if (owner !== project || label !== short) fail("VOLUME_LABEL");
}
function projectVolumes() {
  const volumes = [];
  for (const name of lines(
    docker("volume", "ls", "--quiet", "--filter", projectFilter),
  )) {
    const [owner, short] = docker(
      "volume",
      "inspect",
      "--format",
      VOLUME_FORMAT,
      name,
    )
      .trim()
      .split("|");
    if (owner !== project || !TOKEN.test(short ?? "")) fail("VOLUME_LABEL");
    if (short === HOST_STATE || short === HOST_COMPOSE) fail("VOLUME_SET");
    if (volumes.some((volume) => volume.short === short)) fail("VOLUME_SET");
    volumes.push({ name, short });
  }
  if (volumes.length === 0) fail("VOLUME_SET");
  return volumes.sort((a, b) => a.short.localeCompare(b.short));
}
const archiveName = (short) => `volume-${short}.tar`;

function projectNetworks() {
  const networks = [];
  for (const id of lines(
    docker("network", "ls", "--quiet", "--filter", projectFilter),
  )) {
    const subnet = docker(
      "network",
      "inspect",
      "--format",
      "{{range .IPAM.Config}}{{.Subnet}} {{end}}",
      id,
    ).trim();
    if (!subnet) fail("NETWORK");
    networks.push({ id, subnet });
  }
  if (networks.length === 0) fail("NETWORK");
  return networks.sort((a, b) => a.id.localeCompare(b.id));
}

// --- host state -------------------------------------------------------------

// A deterministic digest of a directory tree: paths, kinds, modes and content.
function treeDigest(directory) {
  const hash = createHash("sha256");
  const walk = (relative) => {
    const entries = readdirSync(join(directory, relative), {
      withFileTypes: true,
    }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const path = join(relative, entry.name);
      const full = join(directory, path);
      if (entry.isSymbolicLink())
        hash.update(`l ${path} ${readlinkSync(full)}\n`);
      else if (entry.isDirectory()) {
        hash.update(`d ${path}\n`);
        walk(path);
      } else if (entry.isFile()) {
        const mode = lstatSync(full).mode & 0o777;
        hash.update(`f ${path} ${mode} ${fileDigest(full)}\n`);
      } else fail("STATE_DIGEST");
    }
  };
  walk("");
  return `sha256:${hash.digest("hex")}`;
}
const statePath = join(checkout, "state");
const composePath = join(checkout, "compose.yaml");

// --- sidecar and facts ------------------------------------------------------

function checkSidecar() {
  let value;
  try {
    value = JSON.parse(readPrivateBytes(files.sidecar).toString("utf8"));
  } catch {
    return fail("SIDECAR");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    fail("SIDECAR");
}

// The build marks a failed departure in build-summary.json (a fixed token).
function buildDepartureFailed() {
  return (
    existsSync(files.summary) &&
    readJson(files.summary, "SUMMARY").departure === "failed"
  );
}

function loadManifest() {
  const manifest = readJson(files.manifest, "MANIFEST");
  try {
    assertBundleManifest(manifest);
  } catch (error) {
    if (error instanceof BundleManifestError)
      fail("MANIFEST", error.message.replace(/^[^:]*: /, "").split("; "));
    fail("MANIFEST");
  }
  if (manifest.project !== project)
    fail("MANIFEST", ["manifest.project: invalid"]);
  return manifest;
}

// --- verbs ------------------------------------------------------------------

function stopProject() {
  const ids = runningIds();
  for (const id of ids) containerFacts(id);
  // Stop only: the containers, the network and the volumes stay, so the
  // project keeps its subnet and the registry its trust (plan 013a §4.3).
  if (ids.length > 0) docker("stop", ...ids);
  console.log(`departure-facts stopped containers=${ids.length}`);
  const anchor = writePreCapture();
  if (anchor) console.log(`departure-facts pre-capture=${anchor}`);
}

// --- the pre-capture anchor (decision 2026-12-06-b0-capture-spare §3.2) -----

const preCapturePath = join(
  dirname(env("DEPARTURE_FACTS_OWNER_MANIFEST")),
  "pre-capture.json",
);
const ownerFile = (name) =>
  join(dirname(env("DEPARTURE_FACTS_OWNER_MANIFEST")), name);

function rawContainer(id) {
  const [containerId, imageId, startedAt, finishedAt] = docker(
    "inspect",
    "--format",
    "{{.Id}}|{{.Image}}|{{.State.StartedAt}}|{{.State.FinishedAt}}",
    id,
  )
    .trim()
    .split("|");
  return { id: containerId, imageId, startedAt, finishedAt };
}
function rawImageId(reference) {
  try {
    const id = JSON.parse(
      docker("image", "inspect", "--format", "{{json .Id}}", reference),
    );
    return SHA256_ID.test(id) ? id : "absent";
  } catch {
    return "absent";
  }
}
const digestOrAbsentAt = (path) =>
  existsSync(path) ? fileDigest(path) : "absent";

// Raw facts of the stopped project, with none of the capture verb's
// classification or validation. Digests, ids and times only.
function rawProjectFacts() {
  return {
    containers: lines(
      docker("ps", "--all", "--quiet", "--filter", projectFilter),
    )
      .map(rawContainer)
      .sort((a, b) => a.id.localeCompare(b.id)),
    networks: lines(
      docker("network", "ls", "--quiet", "--filter", projectFilter),
    )
      .map((id) => ({
        id,
        subnet: (
          docker(
            "network",
            "inspect",
            "--format",
            "{{.Id}}|{{range .IPAM.Config}}{{.Subnet}} {{end}}",
            id,
          )
            .trim()
            .split("|")[1] ?? ""
        ).trim(),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    volumes: lines(
      docker("volume", "ls", "--quiet", "--filter", projectFilter),
    ).sort(byCodeUnit),
    helperImage: rawImageId(helperImage()),
    browserImage: rawImageId(`${project}-browser:local`),
  };
}
function buildOutputDigests() {
  return {
    sidecar: digestOrAbsentAt(files.sidecar),
    facts: digestOrAbsentAt(files.facts),
    buildSummary: digestOrAbsentAt(files.summary),
    preDeparture: digestOrAbsentAt(files.preDeparture),
    rowsBuild: digestOrAbsentAt(
      join(env("ACCEPTANCE_REPORT_DIR"), "receipts", "rows-build.json"),
    ),
  };
}

// Written once, after every container stopped, before the capture verb. It is
// insurance for the spare and must never add a way to lose the round: any
// failure is `absent`. Returns null when an anchor, seal or spare record
// already exists (nothing is written, nothing is inspected).
function writePreCapture() {
  if (
    ["pre-capture.json", "seal.json", "spare.json"].some((name) =>
      existsSync(ownerFile(name)),
    )
  )
    return null;
  try {
    if (runningIds().length > 0) return "absent";
    const allocationHead = readJson(
      env("DEPARTURE_FACTS_OWNER_MANIFEST"),
      "ANCHOR",
    ).worktreeHead;
    const anchor = {
      allocationHead,
      stoppedAt: new Date().toISOString(),
      ...rawProjectFacts(),
      hostState: treeDigest(statePath),
      hostCompose: fileDigest(composePath),
      ...buildOutputDigests(),
    };
    writeFileSync(preCapturePath, JSON.stringify(anchor, null, 2), {
      mode: 0o600,
      flag: "wx",
    });
    chmodSync(preCapturePath, 0o600);
    return "written";
  } catch {
    return "absent";
  }
}

// The seal (decision 2026-12-06-b0-spare-head-rule §3.4): digests of the files
// the bundle manifest does not cover, written last and exclusively, so a
// capture that did not finish leaves none. Digests only, never a value.
function writeSeal() {
  const ownerManifest = env("DEPARTURE_FACTS_OWNER_MANIFEST");
  const rows = join(
    env("ACCEPTANCE_REPORT_DIR"),
    "receipts",
    "rows-build.json",
  );
  const allocationHead = readJson(ownerManifest, "SEAL").worktreeHead;
  if (
    !existsSync(rows) ||
    !existsSync(files.preDeparture) ||
    typeof allocationHead !== "string"
  )
    fail("SEAL");
  const digestOrAbsent = (path) =>
    existsSync(path) ? fileDigest(path) : "absent";
  writeFileSync(
    join(dirname(ownerManifest), "seal.json"),
    JSON.stringify(
      {
        allocationHead,
        manifest: fileDigest(files.manifest),
        index: fileDigest(files.index),
        sidecar: fileDigest(files.sidecar),
        facts: fileDigest(files.facts),
        buildSummary: digestOrAbsent(files.summary),
        preDeparture: fileDigest(files.preDeparture),
        rowsBuild: fileDigest(rows),
      },
      null,
      2,
    ),
    { mode: 0o600, flag: "wx" },
  );
}

function capture(bySpare = false) {
  if (runningIds().length > 0) fail("CONTAINERS_RUNNING");
  const networks = projectNetworks();
  const volumes = projectVolumes();
  checkSidecar();
  const facts = readJson(files.facts, "FACTS");
  const departureFailed = buildDepartureFailed();
  const images = [...collectImages().values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  mkdirSync(archives, { mode: 0o700 });
  const index = { networks, archives: {}, stateTar: "" };
  const entries = [];
  for (const volume of volumes) {
    const result = helperRun(volume, "archive", archiveName(volume.short));
    const archive = join(archives, archiveName(volume.short));
    chmodSync(archive, 0o600);
    index.archives[volume.short] = result;
    entries.push({ name: volume.short, digest: fileDigest(archive) });
    console.log(
      `departure-facts archived volume=${volume.short} files=${result.files}`,
    );
  }
  const stateTar = join(archives, "host-state.tar");
  execFileSync(requireExecutable(process.env.ENTRYWAY_TAR_BIN), [
    "-C",
    checkout,
    "-cpf",
    stateTar,
    "state",
  ]);
  chmodSync(stateTar, 0o600);
  index.stateTar = fileDigest(stateTar);
  copyFileSync(composePath, join(archives, "host-compose.yaml"));
  chmodSync(join(archives, "host-compose.yaml"), 0o600);
  entries.push({ name: HOST_STATE, digest: treeDigest(statePath) });
  entries.push({ name: HOST_COMPOSE, digest: fileDigest(composePath) });
  const manifest = {
    worktreeHead: git("rev-parse", "HEAD").trim(),
    project,
    aiabPin: readFileSync(join(root, "tests/atmosphere/PIN"), "utf8").trim(),
    capturedAt: new Date().toISOString(),
    images,
    volumes: entries,
    accountStages: facts?.accountStages,
    dids: facts?.dids,
    ...(departureFailed ? { departure: "failed" } : {}),
  };
  try {
    assertBundleManifest(manifest);
  } catch (error) {
    if (error instanceof BundleManifestError)
      fail("MANIFEST", error.message.replace(/^[^:]*: /, "").split("; "));
    fail("MANIFEST");
  }
  writeSecret(files.index, index);
  writeSecret(files.manifest, manifest);
  if (bySpare) {
    recheckAnchor(manifest);
    writeSpareSeal();
  } else writeSeal();
  console.log(
    `departure-facts captured volumes=${volumes.length} images=${images.length} bundle=present`,
  );
}

// The capture-completing spare (decision 2026-12-06-b0-capture-spare §3.5):
// partial output of the failed capture goes to bundle/failed-capture/ with
// nothing deleted, leftover helpers of this allocation are removed by label,
// and the capture is redone whole.
function setAsidePartialCapture() {
  const parked = join(bundle, "failed-capture");
  mkdirSync(parked, { mode: 0o700 });
  for (const path of [archives, files.index, files.manifest])
    if (existsSync(path)) renameSync(path, join(parked, basename(path)));
}
function captureSpare() {
  const record = readSpareRecord(dirname(preCapturePath));
  if (record?.mode !== "capture") fail("SPARE_MODE");
  setAsidePartialCapture();
  const left = lines(
    docker("ps", "--all", "--quiet", "--filter", helperFilter),
  );
  for (const id of left) docker("rm", "--force", id);
  console.log(`departure-facts helpers-left=${left.length}`);
  capture(true);
}

// After the spare's capture, before the seal: every anchor fact still holds
// (containers, networks, volumes, state, images) and the build's outputs and
// every manifest image are the anchor's. Any difference leaves no seal.
function recheckAnchor(manifest) {
  const refuse = (reason) => fail(`SPARE_${reason}`);
  admitCaptureSpare(refuse);
  const anchor = readJson(preCapturePath, "ANCHOR");
  const now = buildOutputDigests();
  for (const key of Object.keys(now))
    if (now[key] !== anchor[key]) refuse("BUILD_OUTPUT");
  // The seal records the head that captured; it must be the admitted spare
  // head, or spare-head.mjs rejects the seal and it cannot be rewritten.
  if (
    manifest.worktreeHead !==
    readSpareRecord(dirname(preCapturePath))?.spareHead
  )
    refuse("HEAD_RULE");
  const captured = new Set(manifest.images.map((image) => image.id));
  for (const container of anchor.containers)
    if (!captured.has(container.imageId)) refuse("IMAGE_IDENTITY");
  // Decision §3.6: every manifest image id equals the anchor's, the local
  // browser image included.
  const browser = manifest.images.find(
    (image) => image.name === "browser-image",
  );
  if ((browser?.id ?? "absent") !== anchor.browserImage)
    refuse("IMAGE_IDENTITY");
}

// The spare-made seal: the eight keys of a main seal plus four, with
// allocationHead still the allocation head (decision §3.6).
function writeSpareSeal() {
  const ownerManifest = env("DEPARTURE_FACTS_OWNER_MANIFEST");
  const ownerDirectory = dirname(ownerManifest);
  const rows = join(
    env("ACCEPTANCE_REPORT_DIR"),
    "receipts",
    "rows-build.json",
  );
  const manifest = readJson(files.manifest, "SEAL");
  const seal = {
    allocationHead: readJson(ownerManifest, "SEAL").worktreeHead,
    manifest: fileDigest(files.manifest),
    index: fileDigest(files.index),
    sidecar: fileDigest(files.sidecar),
    facts: fileDigest(files.facts),
    buildSummary: digestOrAbsentAt(files.summary),
    preDeparture: fileDigest(files.preDeparture),
    rowsBuild: fileDigest(rows),
    capture: "completed-by-spare",
    captureHead: manifest.worktreeHead,
    preCapture: fileDigest(preCapturePath),
    spareRecord: fileDigest(join(ownerDirectory, "spare.json")),
  };
  if (Object.keys(seal).sort(byCodeUnit).join() !== SPARE_SEAL_KEYS.join())
    fail("SEAL");
  writeFileSync(
    join(ownerDirectory, "seal.json"),
    JSON.stringify(seal, null, 2),
    { mode: 0o600, flag: "wx" },
  );
}

// Capture mode (decision 2026-12-06-b0-capture-spare §3.3 items 1, 5, 6, 8):
// the stopped project equals the pre-capture anchor. Read-only.
function admitCaptureSpare(refuse) {
  let anchor;
  try {
    anchor = readJson(preCapturePath, "ANCHOR");
  } catch {
    return refuse("NO_ANCHOR");
  }
  const noneOf = (list) => list().length === 0;
  if (
    noneOf(allIds) ||
    noneOf(() =>
      lines(docker("volume", "ls", "--quiet", "--filter", projectFilter)),
    ) ||
    noneOf(() =>
      lines(docker("network", "ls", "--quiet", "--filter", projectFilter)),
    )
  )
    refuse("NOT_HELD");
  if (runningIds().length > 0) refuse("PROJECT_RUNNING");
  let now;
  try {
    now = rawProjectFacts();
  } catch {
    return refuse("PROJECT_TOUCHED");
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const key = (container) => [
    container.id,
    container.imageId,
    container.startedAt,
    container.finishedAt,
  ];
  if (!same(now.containers.map(key), anchor.containers.map(key)))
    refuse("PROJECT_TOUCHED");
  if (
    !same(now.networks, anchor.networks) ||
    !same(now.volumes, anchor.volumes)
  )
    refuse("PROJECT_MOVED");
  try {
    if (
      !existsSync(statePath) ||
      treeDigest(statePath) !== anchor.hostState ||
      !existsSync(composePath) ||
      fileDigest(composePath) !== anchor.hostCompose
    )
      refuse("PROJECT_MOVED");
  } catch (error) {
    if (error instanceof FactsError && error.code.startsWith("SPARE_"))
      throw error;
    refuse("PROJECT_MOVED");
  }
  if (
    now.helperImage !== anchor.helperImage ||
    now.browserImage !== anchor.browserImage
  )
    refuse("IMAGE_IDENTITY");
  try {
    const referenceId = recordedPdsImageId();
    for (const container of now.containers)
      if (
        PDS_SERVICES.includes(containerFacts(container.id).service) &&
        container.imageId !== referenceId
      )
        refuse("IMAGE_IDENTITY");
  } catch (error) {
    if (error instanceof FactsError && error.code.startsWith("SPARE_"))
      throw error;
    refuse("IMAGE_IDENTITY");
  }
  console.log("departure-facts spare-admission mode=capture docker=checked");
}

// Read-only admission checks of the harness-only spare that need Docker or the
// bundle's contents (decision 2026-12-06-b0-spare-head-rule §4). Nothing here
// changes state; each refusal is one fixed code, run before spare.json exists.
function admitSpare() {
  const refuse = (reason) => fail(`SPARE_${reason}`);
  if (process.env.DEPARTURE_FACTS_SPARE_MODE === "capture")
    return admitCaptureSpare(refuse);
  const attempt = (reason, check) => {
    try {
      return check();
    } catch (error) {
      if (error instanceof FactsError && error.code.startsWith("SPARE_"))
        throw error;
      return refuse(reason);
    }
  };
  // Bundle held: the project's containers, volumes and network are still there.
  if (allIds().length === 0) refuse("NOT_HELD");
  if (
    lines(docker("volume", "ls", "--quiet", "--filter", projectFilter))
      .length === 0
  )
    refuse("NOT_HELD");
  if (
    lines(docker("network", "ls", "--quiet", "--filter", projectFilter))
      .length === 0
  )
    refuse("NOT_HELD");
  const manifest = attempt("CAPTURE_INCOMPLETE", loadManifest);
  const index = attempt("CAPTURE_INCOMPLETE", () =>
    readJson(files.index, "INDEX"),
  );
  const digestOf = (name) =>
    manifest.volumes.find((volume) => volume.name === name)?.digest;
  // Same bundle: the labelled volume set equals the manifest's.
  const volumes = attempt("NOT_SAME_BUNDLE", projectVolumes);
  const expected = manifest.volumes
    .map((volume) => volume.name)
    .filter((name) => name !== HOST_STATE && name !== HOST_COMPOSE)
    .sort(byCodeUnit);
  if (
    JSON.stringify(volumes.map((volume) => volume.short).sort(byCodeUnit)) !==
    JSON.stringify(expected)
  )
    refuse("NOT_SAME_BUNDLE");
  // Project moved: network and subnet, host state and the generated compose file.
  const networks = attempt("PROJECT_MOVED", projectNetworks);
  if (JSON.stringify(networks) !== JSON.stringify(index.networks))
    refuse("PROJECT_MOVED");
  attempt("PROJECT_MOVED", () => {
    if (
      !existsSync(statePath) ||
      treeDigest(statePath) !== digestOf(HOST_STATE) ||
      !existsSync(composePath) ||
      fileDigest(composePath) !== digestOf(HOST_COMPOSE)
    )
      refuse("PROJECT_MOVED");
  });
  // Image identity: every non-local image, and the browser image (GLM C2),
  // equals the manifest. A local image may be rebuilt (F-2, §3.6).
  const current = attempt("IMAGE_IDENTITY", collectImages);
  const referenceId = attempt("IMAGE_IDENTITY", recordedPdsImageId);
  for (const recorded of manifest.images) {
    const now = current.get(recorded.name);
    const mustMatch =
      recorded.class !== "local" || recorded.name === "browser-image";
    if (!mustMatch) continue;
    if (!now || now.class !== recorded.class || now.id !== recorded.id)
      refuse("IMAGE_IDENTITY");
    if (recorded.class === "reference-pds" && now.id !== referenceId)
      refuse("IMAGE_IDENTITY");
  }
  console.log("departure-facts spare-admission docker=checked");
}

function restore() {
  // A capture-mode spare restores only what it sealed itself.
  const spareRecord = readSpareRecord(dirname(preCapturePath));
  if (
    spareRecord?.mode === "capture" &&
    captureSealState(dirname(preCapturePath), spareRecord) !== "valid"
  )
    fail("SPARE_CAPTURE_INCOMPLETE");
  const manifest = loadManifest();
  const index = readJson(files.index, "INDEX");
  checkSidecar();
  // 1. The project network is still there with the recorded subnet.
  if (JSON.stringify(projectNetworks()) !== JSON.stringify(index.networks))
    fail("NETWORK");
  if (runningIds().length > 0) fail("CONTAINERS_RUNNING");
  // 2. state/ and the generated compose.yaml equal the capture.
  const digestOf = (name) =>
    manifest.volumes.find((volume) => volume.name === name)?.digest;
  if (!existsSync(statePath) || treeDigest(statePath) !== digestOf(HOST_STATE))
    fail("STATE_DIGEST");
  if (
    !existsSync(composePath) ||
    fileDigest(composePath) !== digestOf(HOST_COMPOSE)
  )
    fail("STATE_DIGEST");
  // 3. The labelled volumes are exactly the manifest's, and every archive is
  //    intact, before any volume is emptied.
  const volumes = projectVolumes();
  const expected = manifest.volumes
    .map((volume) => volume.name)
    .filter((name) => name !== HOST_STATE && name !== HOST_COMPOSE)
    .sort(byCodeUnit);
  if (
    JSON.stringify(volumes.map((volume) => volume.short).sort(byCodeUnit)) !==
    JSON.stringify(expected)
  )
    fail("VOLUME_SET");
  for (const volume of volumes) {
    const path = join(archives, archiveName(volume.short));
    if (!existsSync(path) || fileDigest(path) !== digestOf(volume.short))
      fail("ARCHIVE_DIGEST");
  }
  if (fileDigest(join(archives, "host-state.tar")) !== index.stateTar)
    fail("ARCHIVE_DIGEST");
  // 4. Empty each volume, extract its archive, re-check it.
  for (const volume of volumes) {
    const result = helperRun(volume, "restore", archiveName(volume.short));
    const recorded = index.archives?.[volume.short];
    if (result.files !== recorded?.files || result.tree !== recorded?.tree)
      fail("VOLUME_RESTORE");
    console.log(
      `departure-facts restored volume=${volume.short} files=${result.files}`,
    );
  }
  console.log(`departure-facts restored volumes=${volumes.length}`);
}

function gate() {
  const manifest = loadManifest();
  const failures = [];
  const report = { images: [] };
  const say = (text, ok = true) => {
    console.log(`restore-gate ${text}`);
    if (!ok) failures.push(text);
  };
  // `spare` only for the harness-only spare: a valid spare.json and the head
  // rule still true (decision 2026-12-06-b0-spare-head-rule §3.5).
  const ownerDirectory = dirname(env("DEPARTURE_FACTS_OWNER_MANIFEST"));
  const allocationHead = readJson(
    env("DEPARTURE_FACTS_OWNER_MANIFEST"),
    "GATE",
  ).worktreeHead;
  const currentHead = git("rev-parse", "HEAD").trim();
  // `same` only at the allocation head; in capture mode the manifest names the
  // spare head, so a spare-made seal naming this record is what admits it.
  const spareRecord = readSpareRecord(ownerDirectory);
  const sealedBySpare =
    spareRecord?.mode === "capture" &&
    captureSealState(ownerDirectory, spareRecord) === "valid";
  if (currentHead === manifest.worktreeHead && currentHead === allocationHead)
    report.head = "same";
  else if (
    spareHeadAdmitted(git, ownerDirectory, allocationHead) &&
    (manifest.worktreeHead === allocationHead ||
      (sealedBySpare && manifest.worktreeHead === currentHead))
  )
    report.head = "spare";
  else report.head = "different";
  say(`head=${report.head}`, report.head !== "different");
  report.tree = git("status", "--porcelain").trim() === "" ? "clean" : "dirty";
  say(`tree=${report.tree}`, report.tree === "clean");
  const current = collectImages();
  const referenceId = recordedPdsImageId();
  for (const recorded of manifest.images) {
    const now = current.get(recorded.name);
    let result;
    if (!now || now.class !== recorded.class) result = "different";
    else if (now.id === recorded.id) result = "same";
    else result = recorded.class === "local" ? "rebuilt" : "different";
    if (
      result === "same" &&
      recorded.class === "reference-pds" &&
      now.id !== referenceId
    )
      result = "different";
    report.images.push({ name: recorded.name, class: recorded.class, result });
    say(
      `image name=${recorded.name} class=${recorded.class} result=${result}`,
      result !== "different",
    );
  }
  const recordedNames = new Set(manifest.images.map((image) => image.name));
  const unexpected = [...current.keys()].filter(
    (name) => !recordedNames.has(name),
  );
  report.unexpectedImages = unexpected.length;
  say(`unexpected-images=${unexpected.length}`, unexpected.length === 0);
  const observed = existsSync(files.observed)
    ? readJson(files.observed, "OBSERVED")
    : {};
  const sameDids =
    JSON.stringify(sortedDeep(observed.dids)) ===
    JSON.stringify(sortedDeep(manifest.dids));
  report.dids = sameDids ? "equal" : "different";
  say(`dids=${report.dids}`, sameDids);
  const sameStages =
    JSON.stringify(sortedDeep(observed.accountStages)) ===
      JSON.stringify(sortedDeep(manifest.accountStages)) &&
    (manifest.departure === "failed" ||
      Object.entries(manifest.accountStages).every(
        ([account, stage]) => ACCOUNT_STAGES[account]?.stage === stage,
      ));
  report.stages = sameStages ? "equal" : "different";
  say(`stages=${report.stages}`, sameStages);
  // For a completed-by-spare bundle the bound runs from the anchor's stoppedAt,
  // not from the spare's capture (decision 2026-12-06-b0-capture-spare §3.6).
  const clockStart = sealedBySpare
    ? readJson(join(ownerDirectory, "pre-capture.json"), "GATE").stoppedAt
    : manifest.capturedAt;
  const age = Date.now() - Date.parse(clockStart);
  report.clock = age >= -1000 && age <= MAX_AGE_MS ? "sane" : "insane";
  say(`clock=${report.clock}`, report.clock === "sane");
  writeSecret(files.gate, report);
  if (failures.length > 0) fail("GATE");
  console.log("restore-gate result=passed");
}

function sortedDeep(value) {
  if (Array.isArray(value)) return value.map(sortedDeep);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort(byCodeUnit)
        .map((key) => [key, sortedDeep(value[key])]),
    );
  return value;
}

// Receipt statements 9-11 and the bundle identity, as digest tokens only.
function identity(outputPath) {
  const manifest = loadManifest();
  const report = readJson(files.gate, "GATE");
  // Both heads, the root-cause token, the changed paths and the seal digest
  // appear only for the harness-only spare (decision 2026-12-06-b0-spare-head-rule §3.5).
  const ownerDirectory = dirname(env("DEPARTURE_FACTS_OWNER_MANIFEST"));
  const sparePath = join(ownerDirectory, "spare.json");
  const spareLines = [];
  let stoppedAt = "";
  const spareMade = readSpareRecord(ownerDirectory);
  if (spareMade?.mode === "capture") {
    const anchor = readJson(join(ownerDirectory, "pre-capture.json"), "GATE");
    stoppedAt = ` stopped-at=${anchor.stoppedAt}`;
    spareLines.push(
      `spare-identity mode=capture allocation-head=${spareMade.allocationHead} spare-head=${spareMade.spareHead} root-cause=${spareMade.rootCause} anchor=${spareMade.preCaptureDigest} seal=${fileDigest(join(ownerDirectory, "seal.json"))}`,
      "bundle-capture=completed-by-spare",
      ...spareMade.changed.map((path) => `spare-changed path=${path}`),
      SPARE_CAPTURE_STATEMENT,
    );
  } else if (existsSync(sparePath)) {
    const record = readJson(sparePath, "GATE");
    spareLines.push(
      `spare-identity allocation-head=${record.allocationHead} spare-head=${record.spareHead} root-cause=${record.rootCause} seal=${record.sealDigest}`,
      ...record.changed.map((path) => `spare-changed path=${path}`),
      SPARE_RECEIPT_STATEMENT,
    );
  }
  const text = [
    "# Departure facts: bundle identity and restore gate",
    "",
    RECEIPT_STATEMENTS[2],
    RECEIPT_STATEMENTS[3],
    RECEIPT_STATEMENTS[4],
    "",
    ...spareLines,
    `bundle-identity worktree-head=${manifest.worktreeHead} project=${manifest.project} aiab-pin=${manifest.aiabPin} captured-at=${manifest.capturedAt}${stoppedAt}`,
    ...manifest.volumes.map(
      (volume) => `bundle-volume name=${volume.name} digest=${volume.digest}`,
    ),
    ...manifest.images.map(
      (image) =>
        `bundle-image name=${image.name} class=${image.class} id=${image.id}`,
    ),
    ...report.images.map(
      (image) =>
        `restore-gate image name=${image.name} class=${image.class} result=${image.result}`,
    ),
    ...(manifest.departure === "failed" ? ["bundle-departure=failed"] : []),
    `restore-gate head=${report.head} tree=${report.tree} dids=${report.dids} stages=${report.stages} clock=${report.clock}`,
    "",
  ].join("\n");
  writeFileSync(outputPath, text, { mode: 0o600 });
  console.log("departure-facts identity=written");
}

try {
  const [verb, argument] = process.argv.slice(2);
  switch (verb) {
    case "stop":
      stopProject();
      break;
    case "capture":
      capture();
      break;
    case "capture-spare":
      captureSpare();
      break;
    case "restore":
      restore();
      break;
    case "admit-spare":
      admitSpare();
      break;
    case "gate":
      gate();
      break;
    case "identity":
      if (!argument) fail("ENVIRONMENT");
      identity(argument);
      break;
    default:
      fail("USAGE");
  }
} catch (error) {
  const code = error instanceof FactsError ? error.code : "INTERNAL";
  console.error(`code=DEPARTURE_FACTS_${code}`);
  if (error instanceof FactsError)
    for (const detail of error.details) console.error(`  ${detail}`);
  process.exit(1);
}
