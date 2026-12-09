// Local Golden Base Snapshot for AiaB sandboxes.
// Captures a clean, post-registry-enroll, zero-account sandbox (state/ +
// compose.yaml + project-labelled Docker volumes) keyed by a deterministic
// bootstrap fingerprint so subsequent local runs restore in seconds instead of
// repeating PLC/PDS init and registry enrollment.
//
// Security invariant: snapshots contain private sandbox secrets and CA material,
// so they live strictly under ignored tests/.runtime/snapshots/ (mode 0700) and
// are refused in CI / GITHUB_ACTIONS environments.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SYSTEM_BIN_DIRS = ["/usr/bin", "/bin", "/usr/local/bin"];
const compareCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function resolveSystemBinary(name, envVar) {
  const override = envVar ? process.env[envVar] : undefined;
  if (override && isAbsolute(override)) {
    accessSync(override, constants.X_OK);
    return override;
  }
  for (const dir of SYSTEM_BIN_DIRS) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try next fixed directory
    }
  }
  throw new Error(`Required system binary not found: ${name}`);
}

const SNAPSHOT_VERSION = 1;
const HELPER_LABEL = "com.hypercerts.entryway.snapshot-helper";

const HASHED_FILES = [
  "tests/atmosphere/aiab-release.json",
  "tests/atmosphere/pds-release.json",
  "tests/atmosphere/install.py",
  "tests/sandbox.json",
  "tests/support/configure.mjs",
  "tests/support/prepare-registry.mjs",
  "tests/support/enroll-registry.mjs",
  "tests/support/start-pds.mjs",
  "tests/support/entryway-ingress.Caddyfile",
];

function assertLocalOnly(env = process.env) {
  if (env.CI || env.GITHUB_ACTIONS) {
    throw new Error(
      "Persistent sandbox snapshots are local-only and forbidden in CI",
    );
  }
}

export function snapshotFingerprint(
  root,
  {
    backend = "sqlite",
    deploymentMode = "single-node",
    nodeCount = "1",
    lateCutover = "0",
    transferHistory = "0",
    project,
    subnet = "",
  },
) {
  if (!project || !/^hypercerts-entryway(-[a-z0-9_-]+)?$/.test(project)) {
    throw new Error("Invalid project name for snapshot fingerprint");
  }
  const hash = createHash("sha256");
  hash.update(`v=${SNAPSHOT_VERSION}\n`);
  hash.update(
    JSON.stringify({
      backend,
      deploymentMode,
      nodeCount,
      lateCutover,
      transferHistory,
      project,
      subnet,
    }) + "\n",
  );
  const schemaPath =
    backend === "postgresql"
      ? "src/database/schema/postgresql.sql"
      : "src/database/schema/sqlite.sql";
  const stacksDir = join(root, "tests/atmosphere/stacks");
  const stackFiles = readdirSync(stacksDir)
    .sort(compareCodeUnits)
    .map((name) => `tests/atmosphere/stacks/${name}`);
  const hashedPaths = [...HASHED_FILES, schemaPath, ...stackFiles].sort(
    compareCodeUnits,
  );
  for (const rel of hashedPaths) {
    const full = join(root, rel);
    if (!existsSync(full)) continue;
    hash.update(`file:${rel}\n`);
    hash.update(readFileSync(full));
    hash.update("\n");
  }
  return hash.digest("hex").slice(0, 24);
}

export function snapshotDir(root, fingerprint, env = process.env) {
  const base =
    env.SANDBOX_SNAPSHOT_DIR || join(root, "tests/.runtime/snapshots");
  return join(base, fingerprint);
}

function docker(context, ...args) {
  const dockerBinary = resolveSystemBinary("docker", "ENTRYWAY_DOCKER_BIN");
  return execFileSync(dockerBinary, ["--context", context, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1 << 26,
  });
}

function tar(...args) {
  const tarBinary = resolveSystemBinary("tar", "ENTRYWAY_TAR_BIN");
  return execFileSync(tarBinary, args);
}

function lines(text) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function projectVolumes(context, project) {
  const names = lines(
    docker(
      context,
      "volume",
      "ls",
      "--quiet",
      "--filter",
      `label=com.docker.compose.project=${project}`,
    ),
  );
  const volumes = [];
  for (const name of names) {
    const [owner, short] = docker(
      context,
      "volume",
      "inspect",
      "--format",
      '{{index .Labels "com.docker.compose.project"}}|{{index .Labels "com.docker.compose.volume"}}',
      name,
    )
      .trim()
      .split("|");
    if (owner !== project || !short) continue;
    volumes.push({ name, short });
  }
  return volumes.sort((a, b) => a.short.localeCompare(b.short));
}

function runVolumeHelper(context, helperImage, volumeName, dir, archive, mode) {
  const script =
    mode === "capture"
      ? `set -e; cd /volume; tar -cpf /archive/${archive} .`
      : `set -e; cd /volume; find . -mindepth 1 -maxdepth 1 -exec rm -rf {} +; tar -xpf /archive/${archive} -C /volume`;
  docker(
    context,
    "run",
    "--rm",
    "--pull",
    "never",
    "--network",
    "none",
    "--user",
    "0:0",
    "--label",
    `${HELPER_LABEL}=1`,
    "--entrypoint",
    "sh",
    "-v",
    `${volumeName}:/volume${mode === "capture" ? ":ro" : ""}`,
    "-v",
    `${dir}:/archive${mode === "capture" ? "" : ":ro"}`,
    helperImage,
    "-c",
    script,
  );
}

export function captureSnapshot({
  root,
  sandbox,
  project,
  subnet = "",
  context,
  helperImage,
  profile,
}) {
  assertLocalOnly();
  const manifest = JSON.parse(
    readFileSync(join(sandbox, "state/manifest.json"), "utf8"),
  );
  if (manifest.project !== project) {
    throw new Error("Sandbox manifest project mismatch");
  }
  const fp = snapshotFingerprint(root, {
    ...profile,
    project,
    subnet,
  });
  const target = snapshotDir(root, fp);
  const staging = `${target}.tmp-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  chmodSync(staging, 0o700);

  // Stop running containers so SQLite/Postgres/PDS volumes are quiesced.
  const running = lines(
    docker(
      context,
      "ps",
      "--quiet",
      "--filter",
      `label=com.docker.compose.project=${project}`,
    ),
  );
  if (running.length > 0) {
    docker(context, "stop", "--time", "15", ...running);
  }

  try {
    const volumes = projectVolumes(context, project);
    if (!volumes.length) throw new Error("No project volumes to snapshot");

    // Archive workspace state + compose files.
    const stateItems = [
      "state",
      "compose.yaml",
      "compose",
      "stacks",
      "examples",
    ].filter((name) => existsSync(join(sandbox, name)));
    tar("-C", sandbox, "-cpf", join(staging, "workspace.tar"), ...stateItems);
    chmodSync(join(staging, "workspace.tar"), 0o600);

    for (const vol of volumes) {
      const archive = `vol-${vol.short}.tar`;
      runVolumeHelper(
        context,
        helperImage,
        vol.name,
        staging,
        archive,
        "capture",
      );
      chmodSync(join(staging, archive), 0o600);
    }

    const meta = {
      version: SNAPSHOT_VERSION,
      fingerprint: fp,
      project,
      subnet: manifest.subnet ?? "",
      artifactsDir:
        process.env.ACCEPTANCE_REPORT_DIR || join(root, "tests/artifacts"),
      profile,
      capturedAt: new Date().toISOString(),
      volumes: volumes.map((v) => v.short),
    };
    writeFileSync(join(staging, "meta.json"), JSON.stringify(meta, null, 2), {
      mode: 0o600,
    });

    rmSync(target, { recursive: true, force: true });
    mkdirSync(resolve(target, ".."), {
      recursive: true,
      mode: 0o700,
    });
    renameSync(staging, target);
    console.log(
      `sandbox-snapshot action=captured fingerprint=${fp} volumes=${volumes.length}`,
    );
    return { fingerprint: fp, dir: target, volumes: volumes.length };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

export function hasSnapshot({ root, project, subnet = "", profile }) {
  if (process.env.CI || process.env.GITHUB_ACTIONS) return false;
  const fp = snapshotFingerprint(root, { ...profile, project, subnet });
  const dir = snapshotDir(root, fp);
  return (
    existsSync(join(dir, "meta.json")) && existsSync(join(dir, "workspace.tar"))
  );
}

function rebindMountFile(file, from, to) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return;
    throw error;
  }
  try {
    const before = readFileSync(fd, "utf8");
    if (!before.includes(from)) return;
    const after = Buffer.from(before.replaceAll(from, to), "utf8");
    ftruncateSync(fd, 0);
    writeSync(fd, after, 0, after.length, 0);
  } finally {
    closeSync(fd);
  }
}

export function rebindReportMounts(sandbox, previousDir, currentDir) {
  if (!previousDir || !currentDir || previousDir === currentDir) return;
  const from = `${previousDir}:/app/artifacts:z`;
  const to = `${currentDir}:/app/artifacts:z`;
  const targets = [join(sandbox, "compose.yaml")];
  const stacksDir = join(sandbox, "stacks");
  try {
    for (const name of readdirSync(stacksDir)) {
      if (name.endsWith(".yaml")) targets.push(join(stacksDir, name));
    }
  } catch (error) {
    if (!(error && typeof error === "object" && error.code === "ENOENT")) {
      throw error;
    }
  }
  for (const file of targets) {
    rebindMountFile(file, from, to);
  }
}

export function restoreSnapshot({
  root,
  sandbox,
  project,
  subnet = "",
  artifactsDir = process.env.ACCEPTANCE_REPORT_DIR ||
    join(root, "tests/artifacts"),
  context,
  helperImage,
  profile,
}) {
  assertLocalOnly();
  const fp = snapshotFingerprint(root, { ...profile, project, subnet });
  const dir = snapshotDir(root, fp);
  const metaPath = join(dir, "meta.json");
  if (!existsSync(metaPath)) {
    throw new Error(`No snapshot found for fingerprint ${fp}`);
  }
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  if (meta.version !== SNAPSHOT_VERSION || meta.project !== project) {
    throw new Error("Snapshot metadata mismatch");
  }

  // Tear down any running containers of this project (retaining nothing stale).
  // Propagate teardown failures and verify zero project containers remain
  // before mutating any volume.
  if (existsSync(join(sandbox, "compose.yaml"))) {
    docker(
      context,
      "compose",
      "--project-name",
      project,
      "-f",
      join(sandbox, "compose.yaml"),
      "--profile",
      "*",
      "down",
      "--volumes",
      "--remove-orphans",
    );
  }
  const remaining = lines(
    docker(
      context,
      "ps",
      "--all",
      "--quiet",
      "--filter",
      `label=com.docker.compose.project=${project}`,
    ),
  );
  if (remaining.length > 0) {
    throw new Error(
      `Refusing snapshot restore while ${remaining.length} container(s) remain for ${project}`,
    );
  }

  mkdirSync(sandbox, { recursive: true });
  tar("-C", sandbox, "-xpf", join(dir, "workspace.tar"));
  if (artifactsDir) mkdirSync(artifactsDir, { recursive: true });
  rebindReportMounts(sandbox, meta.artifactsDir, artifactsDir);

  // Create each project-labelled volume cleanly and extract its archive.
  for (const short of meta.volumes) {
    const volumeName = `${project}_${short}`;
    docker(
      context,
      "volume",
      "create",
      "--label",
      `com.docker.compose.project=${project}`,
      "--label",
      `com.docker.compose.volume=${short}`,
      volumeName,
    );
    runVolumeHelper(
      context,
      helperImage,
      volumeName,
      dir,
      `vol-${short}.tar`,
      "restore",
    );
  }
  console.log(
    `sandbox-snapshot action=restored fingerprint=${fp} volumes=${meta.volumes.length}`,
  );
  return { fingerprint: fp, volumes: meta.volumes.length };
}

function profileFromEnv(env = process.env) {
  return {
    backend: env.DATABASE_BACKEND || "sqlite",
    deploymentMode: env.DEPLOYMENT_MODE || "single-node",
    nodeCount: env.ENTRYWAY_PROFILE_NODE_COUNT || "1",
    lateCutover: env.ENTRYWAY_LATE_CUTOVER || "0",
    transferHistory: env.ENTRYWAY_TRANSFER_HISTORY || "0",
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [verb] = process.argv.slice(2);
  const root = resolve(process.env.SOURCE_CHECKOUT || ".");
  const sandbox = process.env.SANDBOX_CHECKOUT;
  const project = process.env.SANDBOX_PROJECT;
  const context = process.env.DOCKER_CONTEXT || "rootless";
  const helperImage = process.env.ENTRYWAY_RUNTIME_IMAGE || `${project}:local`;
  const subnet = process.env.SANDBOX_SUBNET || "";
  const profile = profileFromEnv();

  if (verb === "fingerprint") {
    console.log(snapshotFingerprint(root, { ...profile, project, subnet }));
  } else if (verb === "exists") {
    process.exit(hasSnapshot({ root, project, subnet, profile }) ? 0 : 1);
  } else if (verb === "capture") {
    captureSnapshot({
      root,
      sandbox,
      project,
      subnet,
      context,
      helperImage,
      profile,
    });
  } else if (verb === "restore") {
    restoreSnapshot({
      root,
      sandbox,
      project,
      subnet,
      context,
      helperImage,
      profile,
    });
  } else {
    console.error(
      "Usage: sandbox-snapshot.mjs fingerprint|exists|capture|restore",
    );
    process.exit(2);
  }
}
