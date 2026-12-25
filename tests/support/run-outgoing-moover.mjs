import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertDepartureProject,
  assertLocalDepartureEnvironment,
  aiabBaseComponents,
  aiabBinarySha256,
  assertSandboxRegistry,
  assertNoCorefileEgress,
  assertReviewedRuntime,
  clientMetadata,
  departureAccess,
  fingerprintRuntime,
  forkRevision,
  recordedPdsCompose,
  sandboxRevision,
  routes as expectedRoutes,
  sha256,
  spendDepartureGuard,
  spendHostDepartureGuard,
  trustedClients,
} from "./outgoing-moover-gate.mjs";

const root = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
const pdsRelease = JSON.parse(
  readFileSync(new URL("../atmosphere/pds-release.json", import.meta.url)),
);
const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
    ...options,
  });
const text = (command, args, options) =>
  run(command, args, options).toString().trim();
const docker = (...args) => text("docker", ["--context", "rootless", ...args]);
const hostGuard = (sandbox) =>
  join(dirname(sandbox), `${basename(sandbox)}.departure-spent`);

// Direct Playwright invocation must fail before the browser or any request.
export function consumeRunnerDeparture() {
  const encoded = process.env.OUTGOING_MOOVER_DISPATCH;
  assert.ok(encoded && encoded.length < 4096);
  const plan = JSON.parse(Buffer.from(encoded, "base64url").toString());
  assertDepartureProject(plan.access?.project);
  assert.equal(plan.forkRevision, forkRevision);
  assert.deepEqual(plan.access, {
    schemaVersion: 1,
    project: plan.access.project,
    ...expectedRoutes,
  });
  assert.match(plan.browserId, /^[a-f0-9]{64}$/);
  assert.equal(
    readFileSync("/etc/hostname", "utf8").trim(),
    plan.browserId.slice(0, 12),
  );
  assert.equal(process.env.SERVICE_CONFIG_PATH, "/config/config.json");
  assert.equal(sha256(readFileSync("/config/config.json")), plan.config);
  assert.equal(process.env.NODE_EXTRA_CA_CERTS, "/ca/root.crt");
  assert.notEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED, "0");
  const routes = (file) =>
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/));
  assert.ok(
    !routes("/proc/net/route")
      .slice(1)
      .some((row) => row[1] === "00000000"),
  );
  assert.ok(
    !routes("/proc/net/ipv6_route").some(
      (row) =>
        row[0] === "0".repeat(32) && row[1] === "00" && row.at(-1) !== "lo",
    ),
  );
  spendDepartureGuard("/dev/shm/tech690-departure-spent", plan.access.project);
  return plan;
}

function privateReview(path) {
  // Validate and read the same opened file; never follow a final symlink.
  // O_NONBLOCK makes opening a FIFO return at once, so fstat refuses it
  // instead of the launcher waiting for a writer; a regular file is unaffected.
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(descriptor);
    assert.ok(
      stat.isFile() &&
        stat.uid === process.getuid() &&
        (stat.mode & 0o077) === 0,
    );
    return JSON.parse(readFileSync(descriptor, "utf8"));
  } finally {
    closeSync(descriptor);
  }
}

// AiaB v1 generates the sandbox from a release binary; the runtime tree is not
// a checkout. Prove the binary the snapshot downloaded is the pinned release,
// then require every file a fresh `aiab init` writes to be byte-identical,
// except the two the consumer installer changes: the component registry it
// extends, and the PDS service, where it may only set the recorded image.
// Returns the verified binary for later `aiab` calls.
function assertUnpatchedSandbox(sandbox) {
  const release = JSON.parse(
    readFileSync(join(root, "tests/atmosphere/aiab-release.json"), "utf8"),
  );
  assert.equal(release.revision, sandboxRevision);
  assert.equal(`${process.platform}-${process.arch}`, "linux-x64");
  const build = `${release.version}-linux_amd64`;
  const binary = join(
    `${sandbox}-preparation`,
    "entryway/tests/.runtime/bin",
    `aiab-${build}`,
  );
  assert.equal(sha256(readFileSync(binary)), aiabBinarySha256[build]);
  assert.ok(!existsSync(join(sandbox, ".git")));
  const registry = "stacks/components.json";
  const pdsCompose = "compose/pds.yaml";
  assertSandboxRegistry(
    aiabBaseComponents,
    JSON.parse(readFileSync(join(sandbox, registry), "utf8")),
  );
  const fresh = mkdtempSync(join(tmpdir(), "aiab-init-"));
  try {
    const workspace = join(fresh, "workspace");
    run(binary, ["init", workspace], {
      env: { PATH: process.env.PATH, HOME: fresh },
    });
    assert.deepEqual(
      JSON.parse(readFileSync(join(workspace, registry), "utf8")),
      aiabBaseComponents,
    );
    const listFiles = (base, dir = ".") =>
      readdirSync(join(base, dir), { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) => relative(base, join(entry.parentPath, entry.name)));
    const files = listFiles(workspace).filter((file) => file !== registry);
    assert.ok(files.includes(pdsCompose));
    const expectedBytes = (file) => {
      const written = readFileSync(join(workspace, file));
      return file === pdsCompose
        ? recordedPdsCompose(written.toString("utf8"), pdsRelease.image)
        : written;
    };
    // Compose loads overlays from these trees; only the consumer installer's
    // four application stacks may be added to what `init` writes.
    const baseCount = aiabBaseComponents.length;
    const consumerStacks = JSON.parse(
      readFileSync(join(sandbox, registry), "utf8"),
    )
      .slice(baseCount)
      .flatMap(({ file, definition }) => [file, definition]);
    // Code-unit order, independent of locale.
    const byCodeUnit = (a, b) => Number(a > b) - Number(a < b);
    for (const dir of ["compose", "stacks"])
      assert.deepEqual(
        listFiles(sandbox, dir).sort(byCodeUnit),
        [
          ...listFiles(workspace, dir),
          ...(dir === "stacks" ? consumerStacks : []),
        ].sort(byCodeUnit),
        `sandbox ${dir}/ holds files the pinned aiab init did not write`,
      );
    for (const file of files) {
      const actual = lstatSync(join(sandbox, file));
      const expected = lstatSync(join(workspace, file));
      assert.ok(
        actual.isFile() &&
          // Preparation's `chmod a+rX` widens existing execute bits only.
          (actual.mode & 0o111 ? 1 : 0) === (expected.mode & 0o111 ? 1 : 0) &&
          sha256(readFileSync(join(sandbox, file))) ===
            sha256(expectedBytes(file)),
        `sandbox ${file} differs from the pinned aiab init`,
      );
    }
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
  return binary;
}

function inspect(sandbox, project, variant = "main") {
  assertLocalDepartureEnvironment();
  assertDepartureProject(project);
  assert.equal(basename(sandbox), project);
  assert.equal(
    JSON.parse(readFileSync(join(sandbox, "state/manifest.json"), "utf8"))
      .project,
    project,
  );
  assert.ok(!existsSync(hostGuard(sandbox)));
  const aiab = assertUnpatchedSandbox(sandbox);
  const revision = text("git", ["rev-parse", "HEAD"], { cwd: root });
  assert.equal(text("git", ["status", "--porcelain"], { cwd: root }), "");
  assert.equal(
    docker(
      "context",
      "inspect",
      "rootless",
      "--format",
      "{{.Endpoints.docker.Host}}",
    ),
    `unix:///run/user/${process.getuid()}/docker.sock`,
  );
  assert.ok(
    docker("info", "--format", "{{json .SecurityOptions}}").includes(
      "name=rootless",
    ),
  );
  const env = {
    ...process.env,
    DOCKER_CONTEXT: "rootless",
    SANDBOX_PROJECT: project,
  };
  const access = departureAccess(
    JSON.parse(
      text(aiab, ["access", "--json"], {
        cwd: sandbox,
        env,
      }),
    ),
    project,
  );
  const [network] = JSON.parse(
    docker("network", "inspect", `${project}_atmosinabox`),
  );
  const rows = JSON.parse(
    docker("inspect", ...Object.keys(network.Containers ?? {})),
  );
  // The managed PDSes and pds3 run the recorded image; their launcher mount
  // must hold the reviewed snapshot's bytes.
  const recordedImageId = docker(
    "image",
    "inspect",
    pdsRelease.image,
    "--format",
    "{{.Id}}",
  );
  const launcherSha256 = sha256(
    run("git", ["show", `${revision}:tests/support/start-pds.mjs`], {
      cwd: root,
    }),
  );
  // The fork image is built from the Dockerfile committed in the snapshot; the
  // preparation script recorded the built image ID in its private directory.
  const dockerfileSha256 = sha256(
    run("git", ["show", `${revision}:tests/support/pds-moover/Dockerfile`], {
      cwd: root,
    }),
  );
  const forkImageId = readFileSync(
    join(dirname(sandbox), `${project}-preparation`, "fork-image-id.txt"),
    "utf8",
  ).trim();
  const runtime = fingerprintRuntime(network, rows, project, {
    recordedImageId,
    launcherSha256,
    dockerfileSha256,
    forkImageId,
    variant,
  });
  const byRole = (role) =>
    runtime.containers.find((item) => item.role === role).id;
  const dns = rows
    .find(({ Id }) => Id === byRole("dns"))
    .Mounts.find(({ Destination }) => Destination === "/config/Corefile");
  assert.ok(dns && !dns.RW);
  const corefile = readFileSync(dns.Source);
  const dnsRow = rows.find(({ Id }) => Id === byRole("dns"));
  assertNoCorefileEgress(corefile, dnsRow.Mounts ?? []);
  const configDigest = (role) =>
    docker(
      "exec",
      byRole(role),
      "node",
      "-e",
      `process.stdout.write(require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync('/config/config.json')).digest('hex'))`,
    );
  const config = configDigest("entryway");
  assert.equal(configDigest("browser"), config);
  // Each managed PDS has its own config volume. It must hold only that PDS's
  // credentials: run the reviewed snapshot's check inside the container.
  const ownCredentialsCheck = run(
    "git",
    ["show", `${revision}:tests/support/check-pds-config.mjs`],
    { cwd: root },
  );
  for (const role of ["pds1", "pds2"])
    assert.equal(
      text(
        "docker",
        [
          "--context",
          "rootless",
          "exec",
          "-i",
          "-e",
          "SERVICE_CONFIG_PATH=/config/config.json",
          byRole(role),
          "node",
          "--input-type=module",
        ],
        { input: ownCredentialsCheck },
      ),
      "stock PDS configuration contains only its own credentials",
    );
  const browser = byRole("browser");
  const issuer = byRole("entryway");
  const launcherFiles = [
    "tests/outgoing-moover.playwright.config.mjs",
    "tests/browser/outgoing-moover-journey.spec.mjs",
    "tests/support/outgoing-moover-gate.mjs",
    "tests/support/run-outgoing-moover.mjs",
    "tests/support/helpers/outgoing-moover.mjs",
    "tests/support/helpers/outgoing-source.mjs",
    "tests/browser/support/account-navigation.mjs",
    "tests/support/helpers/browser-oauth.mjs",
    "tests/support/browser-trust.sh",
    "tests/support/helpers/incoming-journey.mjs",
    "tests/support/helpers/outward-sandbox.mjs",
    "tests/atmosphere/project-incoming-access.mjs",
    "tests/atmosphere/pds-release.mjs",
    "tests/atmosphere/pds-release.json",
    "tests/support/sandbox-hosts.mjs",
    "tests/support/helpers/mailpit.mjs",
    "tests/support/outgoing-moover-preflight.mjs",
    "tests/support/outgoing-moover-fork-surface.mjs",
    "tests/support/outgoing-moover-traffic.mjs",
    "tests/support/outgoing-moover-legs.mjs",
    "tests/support/outgoing-moover-drivers.mjs",
    "tests/support/outgoing-moover-preflight-setup.mjs",
    "package-lock.json",
  ];
  for (const path of launcherFiles) {
    const expected = sha256(
      run("git", ["show", `${revision}:${path}`], { cwd: root }),
    );
    assert.equal(
      docker("exec", browser, "sha256sum", `/app/${path}`).split(" ")[0],
      expected,
    );
  }
  docker(
    "exec",
    issuer,
    "node",
    "--input-type=module",
    "-e",
    `
    import assert from 'node:assert/strict';
    import {loadConfig} from './dist/src/config.mjs';
    const c = await loadConfig();
    assert.equal(c.issuer, ${JSON.stringify(access.entrywayUrl)});
    assert.equal(c.privateNetworkClientMetadataUrl, ${JSON.stringify(clientMetadata)});
    assert.deepEqual(c.trustedClientIds, ${JSON.stringify(trustedClients)});
  `,
  );
  return {
    snapshot: {
      project,
      sandbox,
      revision,
      sandboxRevision,
      forkRevision,
      ...runtime,
      corefile: sha256(corefile),
      config,
    },
    browser,
    access,
  };
}

// TECH-690 A0 trust-boundary amendment: expose the unchanged inspector for
// the separate no-move preflight launcher. Export-only; behavior is untouched.
export { inspect as inspectOutwardRuntime };

export function resolveExpectSettled(env = process.env) {
  const raw = env.OUTGOING_MOOVER_EXPECT_SETTLED;
  if (raw === undefined || raw === "" || raw === "1") return "1";
  if (raw === "0") return "0";
  throw new Error(
    `Invalid OUTGOING_MOOVER_EXPECT_SETTLED value: expected "1" or "0"`,
  );
}

export function resolveSpacesMode(env = process.env) {
  const raw = env.OUTGOING_MOOVER_SPACES_MODE;
  if (raw === undefined || raw === "" || raw === "no-spaces")
    return "no-spaces";
  if (raw === "with-spaces") return "with-spaces";
  throw new Error(
    `Invalid OUTGOING_MOOVER_SPACES_MODE value: expected "no-spaces" or "with-spaces"`,
  );
}

export const SAFE_OUTGOING_MOOVER_LINE =
  /^outgoing-moover [a-z0-9 =_.:/-]{1,220}$/;

function launch() {
  const [mode, path, project, reviewPath, ...extra] = process.argv.slice(2);
  // Only an inspection may name the control variant: --inspect PATH PROJECT
  // [--variant control]. A run-once is always the main variant.
  const control = mode === "--inspect" && reviewPath === "--variant";
  assert.ok(
    (control ? extra.length === 1 && extra[0] === "control" : !extra.length) &&
      ((mode === "--inspect" && (!reviewPath || control)) ||
        (mode === "--run-once" && reviewPath)),
  );
  const sandbox = realpathSync(path);
  // A missing/insecure review cannot start a check or reserve a run.
  const review = mode === "--run-once" ? privateReview(reviewPath) : null;
  const { snapshot, browser, access } = inspect(
    sandbox,
    project,
    control ? "control" : "main",
  );
  if (!review) {
    process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    return;
  }
  const destinationRotationKey = assertReviewedRuntime(review, snapshot);
  const envelope = Buffer.from(
    JSON.stringify({
      access,
      forkRevision,
      destinationRotationKey,
      browserId: browser,
      config: snapshot.config,
    }),
  ).toString("base64url");
  const { started } = snapshot.containers.find(
    ({ role }) => role === "browser",
  );
  const expectSettled = resolveExpectSettled(process.env);
  const spacesMode = resolveSpacesMode(process.env);
  spendHostDepartureGuard(hostGuard(sandbox), project, started);
  // No arbitrary Playwright flags, no output of raw Docker/browser errors.
  const result = spawnSync(
    "docker",
    [
      "--context",
      "rootless",
      "exec",
      "-e",
      `OUTGOING_MOOVER_DISPATCH=${envelope}`,
      "-e",
      `OUTGOING_MOOVER_EXPECT_SETTLED=${expectSettled}`,
      "-e",
      `OUTGOING_MOOVER_SPACES_MODE=${spacesMode}`,
      "-e",
      "TMPDIR=/dev/shm",
      browser,
      "node",
      "node_modules/@playwright/test/cli.js",
      "test",
      "--config",
      "tests/outgoing-moover.playwright.config.mjs",
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
    },
  );
  for (const line of (result.stdout ?? "").split(/\r?\n/))
    if (SAFE_OUTGOING_MOOVER_LINE.test(line)) console.log(line);
  console.log(`outgoing-moover runner-exit=${result.status ?? "unavailable"}`);
  if (result.status !== 0) process.exitCode = 1;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    launch();
  } catch {
    console.error("outgoing-moover launcher refused or failed");
    process.exitCode = 1;
  }
}
