import assert from "node:assert/strict";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  verify,
} from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cidForCbor } from "@atproto/common";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import {
  assertLocalDepartureEnvironment,
  assertNoCorefileEgress,
  assertReviewedRuntime,
  assertSandboxRegistry,
  clientMetadata,
  controlWrongOrigin,
  departureAccess,
  departureRunnerLifetimeSeconds,
  fingerprintRuntime,
  forkOrigin,
  forkRevision,
  forkUpstreamBase,
  launcherCommand,
  launcherDestination,
  recordedPdsCompose,
  routes,
  sandboxRevision,
  spendDepartureGuard,
  spendHostDepartureGuard,
  trustedClients,
} from "./outgoing-moover-gate.mjs";
import { forkSurface } from "./outgoing-moover-fork-surface.mjs";
import {
  assertDepartureAudit,
  assertPausedInventory,
  assertPlcDocument,
  assertSuccessor,
  callWithDpop,
  createDpopSigner,
  formatFailureSummary,
  isAuthRefusal,
  isDepartedDeletionRefusal,
  isDepartedLegacyAccessRefusal,
  isDepartedPasswordLoginRefusal,
  isDepartedRefreshRefusal,
  isDpopNonceChallenge,
  isRevokedOAuthRefusal,
  jwtExp,
  matchDepartureAttempts,
  moveSettings,
  observePartial,
  sessionObservation,
  sourceHead,
} from "./helpers/outgoing-moover.mjs";
import {
  resolveExpectSettled,
  resolveSpacesMode,
  SAFE_OUTGOING_MOOVER_LINE,
} from "./run-outgoing-moover.mjs";
import { consumeRunnerDeparture } from "./run-outgoing-moover.mjs";

const project = "hypercerts-entryway-tech690-departure-abcdefghijkl";
const networkName = `${project}_atmosinabox`;
const digest = (letter) => letter.repeat(64);
const image = `sha256:${digest("a")}`;
const recordedImage = `sha256:${digest("c")}`;
const launcherSha256 = digest("d");
const dockerfileSha256 = digest("b");
const forkImage = `sha256:${digest("9")}`;
const launcherOptions = {
  recordedImageId: recordedImage,
  launcherSha256,
  dockerfileSha256,
  forkImageId: forkImage,
  hashMountSource: () => launcherSha256,
};
const check = (network, rows, options = launcherOptions) =>
  fingerprintRuntime(network, rows, project, options);
const atmosphere = new URL("../atmosphere/", import.meta.url);
const release = JSON.parse(
  readFileSync(new URL("pds-release.json", atmosphere), "utf8"),
);
const runtimeRoles = [
  "entryway",
  "entryway-ingress",
  "pds1",
  "pds2",
  "pds3",
  "pds-moover",
  "plc",
  "mail-capture",
  "gateway",
  "dns",
  "browser",
];
const roleIndex = (role) => runtimeRoles.indexOf(role);

function accessFixture() {
  return {
    schemaVersion: 1,
    project,
    observations: { configuration: "current" },
    network: { internal: true, physicalName: networkName },
    trust: { certificateExists: true },
    endpoints: [
      ["pds", "pds3", routes.sourceUrl],
      ["application", "entryway-ingress", routes.entrywayUrl],
      ["application", "pds1", routes.destinationUrls[0]],
      ["application", "pds2", routes.destinationUrls[1]],
      ["application", "mail-capture", routes.mailpitUrl],
      ["plc", "plc", routes.plcUrl],
      ["application", "pds-moover", forkOrigin],
    ].map(([serviceType, service, url]) => ({
      serviceType,
      service,
      url,
      kind: "exact",
      hostname: new URL(url).hostname,
    })),
  };
}

function runtimeFixture() {
  const network = {
    Name: networkName,
    Labels: { "com.docker.compose.project": project },
    Internal: true,
    Driver: "bridge",
    Id: digest("f"),
    Containers: {},
  };
  const rows = runtimeRoles.map((role, index) => {
    const Id = digest(index.toString(16));
    network.Containers[Id] = {};
    return {
      Id,
      Image: ["pds1", "pds2", "pds3"].includes(role)
        ? recordedImage
        : role === "pds-moover"
          ? forkImage
          : image,
      Config: {
        Labels: {
          "com.docker.compose.project": project,
          "com.docker.compose.service": role,
        },
        Env: [],
      },
      HostConfig: {},
      Mounts: [],
      State: { Running: true, StartedAt: "2025-03-05T12:30:00Z" },
      NetworkSettings: {
        Networks: { [networkName]: { NetworkID: network.Id } },
      },
    };
  });
  const [entryway, , first, second, stock, fork] = rows.map(
    ({ Config }) => Config,
  );
  entryway.Cmd = ["node", "dist/src/main.mjs"];
  entryway.Env = [
    `PRIVATE_NETWORK_CLIENT_METADATA_URL=${clientMetadata}`,
    `OAUTH_TRUSTED_CLIENTS=${trustedClients.join(",")}`,
  ];
  [first, second].forEach((config, index) => {
    config.User = "0:0";
    config.Cmd = launcherCommand;
    config.Env = [`PDS_ID=pds${index + 1}`];
    rows[index + 2].Mounts.push({
      Type: "bind",
      Source: "/reviewed/start-pds.mjs",
      Destination: launcherDestination,
      RW: false,
    });
  });
  stock.Entrypoint = ["dumb-init", "--"];
  stock.Cmd = ["node", "--enable-source-maps", "index.ts"];
  stock.Env = [
    "PDS_HOSTNAME=pds3.atmosbox.test",
    "PDS_EMAIL_SMTP_URL=smtp://mail-capture:2525",
    ...Object.entries(release.imageEnv).map(
      ([name, value]) => `${name}=${value}`,
    ),
  ];
  fork.User = "node";
  fork.Cmd = ["node", "build"];
  fork.Labels["org.opencontainers.image.revision"] = forkRevision;
  fork.Labels["local.entryway.dockerfile-sha256"] = dockerfileSha256;
  fork.Env = [
    "PORT=3000",
    `ORIGIN=${forkOrigin}`,
    `PUBLIC_APP_URL=${forkOrigin}`,
    `PUBLIC_HANDLE_RESOLVER_URL=${routes.entrywayUrl}`,
    `PUBLIC_PLC_DIRECTORY_URL=${routes.plcUrl}`,
    "PUBLIC_XRPC_BASE=xrpc.invalid",
    "PUBLIC_SENTRY_DSN=",
    "PUBLIC_AVATAR_CDN=https://avatars.invalid",
    "PUBLIC_HUBBLE_URL=https://hubble.invalid",
  ];
  rows.at(-1).Config.Entrypoint = ["sh", "/app/tests/support/browser-trust.sh"];
  rows.at(-1).Config.Cmd = ["sleep", String(departureRunnerLifetimeSeconds)];
  rows.at(-1).Config.WorkingDir = "/app";
  rows.at(-1).Config.Hostname = rows.at(-1).Id.slice(0, 12);
  rows.at(-1).Config.Env = [
    "SERVICE_CONFIG_PATH=/config/config.json",
    `MAILPIT_URL=${routes.mailpitUrl}`,
    "NODE_EXTRA_CA_CERTS=/ca/root.crt",
  ];
  return { network, rows };
}

test("departureAccess requires current owned, exact private roles including the fork", () => {
  assert.deepEqual(departureAccess(accessFixture(), project), {
    schemaVersion: 1,
    project,
    ...routes,
  });
  for (const change of [
    (access) => {
      access.project = `${project}a`;
    },
    (access) => {
      access.observations.configuration = "stale";
    },
    (access) => {
      access.network.internal = false;
    },
    (access) => {
      access.endpoints[0].url = "https://public.example";
    },
    (access) => {
      access.endpoints[3].service = "pds3";
    },
    (access) => {
      access.endpoints.at(-1).kind = "wildcard";
    },
    (access) => {
      access.endpoints.push(access.endpoints.at(-1));
    },
  ]) {
    const candidate = accessFixture();
    change(candidate);
    assert.throws(() => departureAccess(candidate, project));
  }
  assert.throws(() => departureAccess(accessFixture(), "hypercerts-entryway"));
});

test("runtime fingerprint accepts the managed-0.6.0 platform shape", () => {
  const { network, rows } = runtimeFixture();
  const checked = check(network, rows);
  assert.equal(checked.containers.length, 11);
  assert.equal(checked.network, network.Id);
  // The digest form of the recorded image is accepted for hosts that run it.
  rows[roleIndex("pds3")].Image = release.image.slice(
    release.image.indexOf("@") + 1,
  );
  assert.doesNotThrow(() => check(network, rows));
});

test("runtime fingerprint refuses metadata trust, role, image, launcher and isolation false positives", () => {
  const roleOf = (rows, role) => rows[roleIndex(role)];
  const mutations = {
    "network not internal": (n) => {
      n.Internal = false;
    },
    "extra network container": (n) => {
      n.Containers[digest("b")] = {};
    },
    "metadata url changed": (_, r) => {
      r[0].Config.Env[0] =
        "PRIVATE_NETWORK_CLIENT_METADATA_URL=https://browser.atmosbox.internal/oauth-client-metadata.json";
    },
    "trusted clients widened": (_, r) => {
      r[0].Config.Env[1] += `,${clientMetadata}`;
    },
    "published port": (_, r) => {
      r[3].HostConfig.PortBindings = { "443/tcp": [{}] };
    },
    "pds1 on Entryway's image": (_, r) => {
      roleOf(r, "pds1").Image = image;
    },
    "pds2 on Entryway's image": (_, r) => {
      roleOf(r, "pds2").Image = image;
    },
    "pds3 on another image": (_, r) => {
      roleOf(r, "pds3").Image = image;
    },
    "Entryway on the recorded image": (_, r) => {
      roleOf(r, "entryway").Image = recordedImage;
    },
    "pds3 jitter window missing": (_, r) => {
      roleOf(r, "pds3").Config.Env = roleOf(r, "pds3").Config.Env.filter(
        (pair) => !pair.startsWith("PDS_SPACES_MIGRATION_JITTER_WINDOW_MS="),
      );
    },
    "pds1 old command": (_, r) => {
      roleOf(r, "pds1").Config.Cmd = ["node", "tests/support/start-pds.mjs"];
    },
    "pds2 wrong user": (_, r) => {
      roleOf(r, "pds2").Config.User = "node";
    },
    "pds1 no user": (_, r) => {
      delete roleOf(r, "pds1").Config.User;
    },
    "launcher mount writable": (_, r) => {
      roleOf(r, "pds1").Mounts[0].RW = true;
    },
    "launcher mount absent": (_, r) => {
      roleOf(r, "pds2").Mounts = [];
    },
    "launcher mount not a bind": (_, r) => {
      roleOf(r, "pds1").Mounts[0].Type = "volume";
    },
    "launcher mount at another path": (_, r) => {
      roleOf(r, "pds1").Mounts[0].Destination = "/app/start-pds.mjs";
    },
    "second /app mount on a managed PDS": (_, r) => {
      roleOf(r, "pds1").Mounts.push({ Destination: "/app/artifacts" });
    },
    "any /app mount on the browser": (_, r) => {
      r.at(-1).Mounts.push({ Destination: "/app/tests" });
    },
    "launcher mount on the browser": (_, r) => {
      r.at(-1).Mounts.push({ Destination: launcherDestination });
    },
    "/app mount on Entryway": (_, r) => {
      roleOf(r, "entryway").Mounts.push({ Destination: "/app" });
    },
    "wrong fork revision label": (_, r) => {
      r[5].Config.Labels["org.opencontainers.image.revision"] = "old";
    },
    "fork revision label missing": (_, r) => {
      delete r[5].Config.Labels["org.opencontainers.image.revision"];
    },
    "fork dockerfile label missing": (_, r) => {
      delete r[5].Config.Labels["local.entryway.dockerfile-sha256"];
    },
    "fork dockerfile label wrong": (_, r) => {
      r[5].Config.Labels["local.entryway.dockerfile-sha256"] = digest("e");
    },
    "fork image id differs from the recorded one": (_, r) => {
      r[5].Image = `sha256:${digest("8")}`;
    },
    "tls verification disabled": (_, r) => {
      r[5].Config.Env.push("NODE_TLS_REJECT_UNAUTHORIZED=0");
    },
    "missing PUBLIC_ key": (_, r) => {
      r[5].Config.Env = r[5].Config.Env.filter(
        (pair) => !pair.startsWith("PUBLIC_HUBBLE_URL="),
      );
    },
    "extra PUBLIC_ key": (_, r) => {
      r[5].Config.Env.push("PUBLIC_EXTRA=1");
    },
    "PUBLIC_ value changed": (_, r) => {
      r[5].Config.Env = r[5].Config.Env.map((pair) =>
        pair.startsWith("PUBLIC_AVATAR_CDN=")
          ? "PUBLIC_AVATAR_CDN=https://avatars.example"
          : pair,
      );
    },
    "fork port changed": (_, r) => {
      r[5].Config.Env[0] = "PORT=3001";
    },
    "browser proxy": (_, r) => {
      r.at(-1).Config.Env.push("HTTP_PROXY=http://outside");
    },
    "browser lifetime": (_, r) => {
      r.at(-1).Config.Cmd = ["sleep", "900"];
    },
    "browser entrypoint": (_, r) => {
      r.at(-1).Config.Entrypoint = ["sh", "/other-entrypoint.sh"];
    },
  };
  for (const [name, change] of Object.entries(mutations)) {
    const fixture = runtimeFixture();
    change(fixture.network, fixture.rows);
    assert.throws(() => check(fixture.network, fixture.rows), undefined, name);
  }
  const { network, rows } = runtimeFixture();
  for (const [name, options] of Object.entries({
    "launcher bytes differ": {
      ...launcherOptions,
      hashMountSource: () => digest("e"),
    },
    "recorded image id malformed": {
      ...launcherOptions,
      recordedImageId: "recorded",
    },
    "launcher digest malformed": { ...launcherOptions, launcherSha256: "x" },
    "Dockerfile bytes changed after the build": {
      ...launcherOptions,
      dockerfileSha256: digest("e"),
    },
    "Dockerfile digest malformed": {
      ...launcherOptions,
      dockerfileSha256: "x",
    },
    "recorded fork image id malformed": {
      ...launcherOptions,
      forkImageId: "built",
    },
    "recorded fork image id is another image": {
      ...launcherOptions,
      forkImageId: image,
    },
  })) {
    assert.throws(() => check(network, rows, options), undefined, name);
  }
});

test("platform constants are bound to the pinned sandbox and the reviewed fork", () => {
  const pin = readFileSync(new URL("PIN", atmosphere), "utf8").trim();
  assert.equal(sandboxRevision, pin);
  assert.equal(sandboxRevision, release.aiabRevision);
  assert.match(forkRevision, /^[a-f0-9]{40}$/);
  assert.match(forkUpstreamBase, /^[a-f0-9]{40}$/);
});

test("review must bind the exact current runtime rather than a tag or an inspection alone", async () => {
  const { network, rows } = runtimeFixture();
  const actual = check(network, rows);
  const destinationRotationKey = (await Secp256k1Keypair.create()).did();
  const checks = {
    freshOwnedProject: true,
    pinnedSourceBuiltImages: true,
    registryEnrolled: true,
    exactLocalTlsRoutesAndNoEgress: true,
    unchangedStockPdsAndNoAppView: true,
    exactMetadataReplacementNoTrustChange: true,
  };
  const receipt = { ...actual, destinationRotationKey, checks };
  assert.equal(assertReviewedRuntime(receipt, actual), destinationRotationKey);
  assert.throws(() => assertReviewedRuntime(actual, actual));
  for (const name of Object.keys(checks)) {
    assert.throws(
      () =>
        assertReviewedRuntime(
          { ...receipt, checks: { ...checks, [name]: false } },
          actual,
        ),
      undefined,
      name,
    );
    const { [name]: _omitted, ...missing } = checks;
    assert.throws(
      () => assertReviewedRuntime({ ...receipt, checks: missing }, actual),
      undefined,
      `${name} missing`,
    );
  }
  rows[0].State.StartedAt = "2025-03-05T13:30:00Z";
  assert.throws(() => assertReviewedRuntime(receipt, check(network, rows)));
});

test("one-shot guard cannot be overwritten", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "moover-offline-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const guard = join(dir, "spent");
  assert.throws(() => spendDepartureGuard(guard, "hypercerts-entryway"));
  spendDepartureGuard(guard, project);
  assert.throws(() => spendDepartureGuard(guard, project), { code: "EEXIST" });
  assert.equal(readFileSync(guard, "utf8"), `${project}\n`);
});

test("departure preparation accepts explicit rootless only and refuses hosted or foreign settings", () => {
  assertLocalDepartureEnvironment({});
  assertLocalDepartureEnvironment({
    DOCKER_CONTEXT: "rootless",
    ENTRYWAY_DOCKER_CONTEXT: "rootless",
  });
  for (const env of [
    { CI: "1" },
    { GITHUB_ACTIONS: "true" },
    { DOCKER_HOST: "unix:///var/run/docker.sock" },
    { DOCKER_CONTEXT: "default" },
    { ENTRYWAY_DOCKER_CONTEXT: "remote" },
  ]) {
    assert.throws(() => assertLocalDepartureEnvironment(env));
  }
});

test("pinned AiaB registry may add only the consumer's four template registrations", () => {
  const base = [{ id: "pinned-base" }];
  const installed = [
    ...base,
    ...[
      "hypercerts-entryway",
      "entryway-fixtures",
      "entryway-oauth-web-app",
      "entryway-browser-client",
    ].map((id) => ({
      id,
      file: `stacks/${id}.yaml`,
      application: id,
      definition: `stacks/${id}.definition.json`,
    })),
  ];
  assertSandboxRegistry(base, installed);
  assert.throws(() => assertSandboxRegistry(base, installed.slice(1)));
  assert.throws(() =>
    assertSandboxRegistry(base, [...installed, { id: "additional" }]),
  );
  assert.throws(() =>
    assertSandboxRegistry(base, [
      ...installed.slice(0, -1),
      { ...installed.at(-1), file: "foreign.yaml" },
    ]),
  );
});

test("the expected PDS service differs from the pinned AiaB file only in its image", () => {
  const image = "ghcr.io/bluesky-social/pds:0.4.7001@sha256:abc";
  const service = (name) =>
    `services:\n  pds3:\n    image: ${name}\n    user: "0:0"\n`;
  const stock = service("ghcr.io/bluesky-social/pds:0.4");
  assert.equal(recordedPdsCompose(stock, image), service(image));
  // A file whose image line is missing or ambiguous has no expected form.
  assert.throws(() => recordedPdsCompose(service("other/pds:1"), image));
  assert.throws(() => recordedPdsCompose(stock + stock, image));
});

test("runner lifetime boundary refuses before spending the host guard", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "moover-runner-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "guard");
  const started = "2025-03-05T12:30:00Z";
  const start = Date.parse(started);
  const latest = start + (3600 - 900 - 120) * 1000;
  for (const [timestamp, now] of [
    [started, latest + 1],
    [started, start + 3_600_000],
    [started, start - 1],
    ["invalid", latest],
  ]) {
    assert.throws(() => spendHostDepartureGuard(path, project, timestamp, now));
    assert.throws(() => readFileSync(path), { code: "ENOENT" });
  }
  spendHostDepartureGuard(path, project, started, latest);
  assert.equal(readFileSync(path, "utf8"), `${project}\n`);
  assert.throws(() => spendHostDepartureGuard(path, project, started, latest), {
    code: "EEXIST",
  });
});

test("Corefile egress check accepts only the pinned stack's inert zone import", (t) => {
  const stackCorefile =
    ".:53 {\n  errors\n  hosts {\n    172.19.3.2 plc.atmosbox.test\n  }\n}\nimport /config/zones/*.server\n";
  const corefileOnly = [
    { Destination: "/config/Corefile", RW: false, Type: "bind" },
  ];
  const dir = mkdtempSync(join(tmpdir(), "corefile-zones-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bindZones = (source) => [
    ...corefileOnly,
    { Destination: "/config/zones", RW: false, Type: "bind", Source: source },
  ];

  // The pinned stack's Corefile with no zones mount: the glob matches nothing.
  assert.doesNotThrow(() =>
    assertNoCorefileEgress(stackCorefile, corefileOnly),
  );
  // A mounted but empty zones directory is equally inert.
  assert.doesNotThrow(() =>
    assertNoCorefileEgress(stackCorefile, bindZones(dir)),
  );
  // A Corefile without any import still passes as before.
  assert.doesNotThrow(() =>
    assertNoCorefileEgress(".:53 {\n  errors\n}\n", []),
  );

  // A mount above or below the zones directory can hide a zone file from the
  // exact-destination check, so every such mount is refused.
  const parent = mkdtempSync(join(tmpdir(), "corefile-parent-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  mkdirSync(join(parent, "zones"));
  writeFileSync(join(parent, "zones", "records.server"), ".:53 {\n}\n");
  for (const Destination of ["/config", "/config/", "/", "/config/zones/x"])
    assert.throws(
      () =>
        assertNoCorefileEgress(stackCorefile, [
          ...corefileOnly,
          { Destination, RW: false, Type: "bind", Source: parent },
        ]),
      /no dns mount may cover or sit inside \/config\/zones/,
      Destination,
    );
  // An unrelated sibling mount stays accepted.
  assert.doesNotThrow(() =>
    assertNoCorefileEgress(stackCorefile, [
      ...corefileOnly,
      { Destination: "/config/zones-other", RW: false, Type: "bind" },
    ]),
  );

  // A real zone file behind the import is resolvable configuration.
  writeFileSync(join(dir, "records.server"), ".:53 {\n}\n");
  assert.throws(
    () => assertNoCorefileEgress(stackCorefile, bindZones(dir)),
    /no zone file/,
  );
  rmSync(join(dir, "records.server"));

  // Any other import target, or import used inline, is refused.
  assert.throws(
    () =>
      assertNoCorefileEgress(
        stackCorefile.replace("/config/zones/*.server", "/etc/coredns/*.conf"),
        corefileOnly,
      ),
    /unexpected Corefile import/,
  );
  assert.throws(
    () =>
      assertNoCorefileEgress(
        ".:53 {\n  import /tmp/x.server\n}\n",
        corefileOnly,
      ),
    /unexpected Corefile import/,
  );
  // An allowed target after another token is not a whole-line directive and
  // never reaches the import-target check.
  assert.throws(
    () =>
      assertNoCorefileEgress(
        ".:53 {\n  errors import /config/zones/*.server\n}\n",
        corefileOnly,
      ),
    /^AssertionError.*Corefile import must be a whole-line directive/,
  );

  // Egress keywords are still refused with or without the zone import.
  for (const directive of [
    "forward . 8.8.8.8",
    "proxy / https://example.net",
    "rewrite name suffix atmosbox.test example.net",
  ]) {
    assert.throws(
      () =>
        assertNoCorefileEgress(`${stackCorefile}${directive}\n`, corefileOnly),
      /must not forward, proxy or rewrite/,
    );
  }
  // A writable or unreadable zones mount is not accepted.
  assert.throws(
    () =>
      assertNoCorefileEgress(
        stackCorefile,
        bindZones(dir).map((mount) => ({ ...mount, RW: true })),
      ),
    /read-only/,
    "the Corefile mount itself being read-only does not license a writable zones mount",
  );
  assert.throws(
    () =>
      assertNoCorefileEgress(stackCorefile, [
        ...corefileOnly,
        { Destination: "/config/zones", RW: false, Type: "volume" },
      ]),
    /host bind/,
  );
});

test("moveSettings permits only destination host replacement with separate ordered public key roles", async () => {
  const [offline, hot, generated, stockKey, repoKey, priorRepoKey, other] =
    await Promise.all(
      Array.from({ length: 7 }, async () =>
        (await Secp256k1Keypair.create()).did(),
      ),
    );
  const initial = {
    cid: "source-head",
    operation: {
      rotationKeys: [offline, hot],
      verificationMethods: { atproto: priorRepoKey },
    },
  };
  const destination = routes.sourceUrl;
  const handle = "out-short.pds3.atmosbox.test";
  const recommendation = {
    verificationMethods: { atproto: repoKey },
    rotationKeys: [stockKey],
    services: {
      atproto_pds: { type: "AtprotoPersonalDataServer", endpoint: destination },
    },
    alsoKnownAs: [`at://${handle}`],
  };
  const plan = {
    destination,
    handle,
    destinationRotationKey: stockKey,
    selected: [generated, offline, stockKey],
  };
  const expected = moveSettings(initial, recommendation, plan);
  assert.deepEqual(expected.rotationKeys, plan.selected);
  for (const selected of [
    [generated, stockKey, offline],
    [generated, hot, stockKey],
    [repoKey, offline, stockKey],
    [generated, stockKey],
    [generated, offline, stockKey, hot],
  ]) {
    assert.throws(() =>
      moveSettings(initial, recommendation, { ...plan, selected }),
    );
  }
  assert.throws(() =>
    moveSettings(initial, recommendation, {
      ...plan,
      destination: routes.destinationUrls[0],
    }),
  );
  assert.throws(() =>
    moveSettings(initial, recommendation, {
      ...plan,
      destinationRotationKey: other,
    }),
  );
  assert.throws(() =>
    moveSettings(initial, recommendation, {
      ...plan,
      handle: "another.pds3.atmosbox.test",
    }),
  );
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const doc = plc.formatDidDoc({ did, ...expected });
  assertPlcDocument(doc, did, expected);
  assert.throws(() =>
    assertPlcDocument(doc, "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", expected),
  );
  assert.throws(() =>
    assertPlcDocument(
      plc.formatDidDoc({
        did,
        ...expected,
        verificationMethods: { atproto: hot },
      }),
      did,
      expected,
    ),
  );
  await assert.rejects(
    assertSuccessor({
      initial,
      expected,
      did,
      document: doc,
      operation: {
        ...expected,
        type: "plc_operation",
        prev: "unexpected-head",
        sig: "forged",
      },
      audit: [],
    }),
  );
  await assert.rejects(
    assertSuccessor({
      initial,
      expected,
      did,
      document: doc,
      operation: {
        ...expected,
        type: "plc_operation",
        prev: initial.cid,
        sig: "forged",
      },
      audit: [],
    }),
  );
});

test("sourceHead, moveSettings, assertSuccessor and assertPlcDocument enforce #atproto_kem and cooperative settlement key retirement", async () => {
  const [
    offlineKeypair,
    hotKeypair,
    generatedKeypair,
    stockKeypair,
    destRepoKeypair,
    sourceRepoKeypair,
    extraKeypair,
  ] = await Promise.all(
    Array.from({ length: 7 }, () => Secp256k1Keypair.create()),
  );
  const [sourceKemKeypair, destKemKeypair] = await Promise.all([
    P256Keypair.create(),
    P256Keypair.create(),
  ]);
  const offline = offlineKeypair.did();
  const hot = hotKeypair.did();
  const generated = generatedKeypair.did();
  const stockKey = stockKeypair.did();
  const destRepo = destRepoKeypair.did();
  const sourceRepo = sourceRepoKeypair.did();
  const sourceKem = sourceKemKeypair.did();
  const destKem = destKemKeypair.did();
  const extra = extraKeypair.did();

  const sourceOrigin = routes.destinationUrls[0];
  const destination = routes.sourceUrl;
  const sourceHandle = "out-source.entryway.atmosbox.test";
  const destHandle = "out-dest.pds3.atmosbox.test";
  const config = {
    plcRecoveryKeyDid: offline,
    plcRotationKeyDid: hot,
  };

  const makeGenesis = async (withSourceKem) => {
    const unsigned = {
      type: "plc_operation",
      prev: null,
      rotationKeys: [offline, hot],
      verificationMethods: {
        atproto: sourceRepo,
        ...(withSourceKem ? { atproto_kem: sourceKem } : {}),
      },
      alsoKnownAs: [`at://${sourceHandle}`],
      services: {
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          endpoint: sourceOrigin,
        },
      },
    };
    const operation = await plc.addSignature(unsigned, hotKeypair);
    const did = await plc.didForCreateOp(operation);
    const cid = String(await cidForCbor(operation));
    const document = plc.formatDidDoc({ did, ...operation });
    const audit = [{ did, cid, operation, nullified: false }];
    const read = async (suffix = "") => {
      if (suffix === "") return document;
      if (suffix === "/log/last") return operation;
      if (suffix === "/log/audit") return audit;
      throw new Error(`unexpected suffix ${suffix}`);
    };
    const initial = await sourceHead(read, {
      did,
      handle: sourceHandle,
      source: sourceOrigin,
      config,
    });
    assert.equal(initial.kemKey, withSourceKem ? sourceKem : null);
    return { did, initial };
  };

  const makeRecommendation = (kemKey) => ({
    verificationMethods: {
      atproto: destRepo,
      ...(kemKey === undefined ? {} : { atproto_kem: kemKey }),
    },
    rotationKeys: [stockKey],
    services: {
      atproto_pds: { type: "AtprotoPersonalDataServer", endpoint: destination },
    },
    alsoKnownAs: [`at://${destHandle}`],
  });

  const signMove = async (did, initial, expected) => {
    const operation = await plc.addSignature(
      { type: "plc_operation", prev: initial.cid, ...expected },
      hotKeypair,
    );
    const cid = String(await cidForCbor(operation));
    const audit = [
      { did, cid: initial.cid, operation: initial.operation, nullified: false },
      { did, cid, operation, nullified: false },
    ];
    const document = plc.formatDidDoc({ did, ...operation });
    return { operation, audit, document };
  };

  // (a) Destination with #atproto_kem succeeds under cooperative settlement
  //     (dropping operatorOffline and formerHot, keeping [fresh, stockKey]).
  const withSourceKem = await makeGenesis(true);
  const expectedWithKem = moveSettings(
    withSourceKem.initial,
    makeRecommendation(destKem),
    {
      destination,
      handle: destHandle,
      destinationRotationKey: stockKey,
      selected: [generated, stockKey],
      cooperativeSettlement: true,
    },
  );
  assert.deepEqual(expectedWithKem.rotationKeys, [generated, stockKey]);
  assert.equal(expectedWithKem.verificationMethods.atproto_kem, destKem);
  const signedWithKem = await signMove(
    withSourceKem.did,
    withSourceKem.initial,
    expectedWithKem,
  );
  await assertSuccessor({
    initial: withSourceKem.initial,
    expected: expectedWithKem,
    did: withSourceKem.did,
    cooperativeSettlement: true,
    ...signedWithKem,
  });

  // (b) Destination with no #atproto_kem succeeds (both with and without source KEM).
  for (const genesis of [withSourceKem, await makeGenesis(false)]) {
    const expectedNoKem = moveSettings(
      genesis.initial,
      makeRecommendation(undefined),
      {
        destination,
        handle: destHandle,
        destinationRotationKey: stockKey,
        selected: [generated, stockKey],
        cooperativeSettlement: true,
      },
    );
    assert.deepEqual(expectedNoKem.verificationMethods, { atproto: destRepo });
    const signedNoKem = await signMove(
      genesis.did,
      genesis.initial,
      expectedNoKem,
    );
    await assertSuccessor({
      initial: genesis.initial,
      expected: expectedNoKem,
      did: genesis.did,
      cooperativeSettlement: true,
      ...signedNoKem,
    });
    // Document with an unexpected #atproto_kem fails when destination recommended none.
    const docWithUnexpectedKem = plc.formatDidDoc({
      did: genesis.did,
      ...expectedNoKem,
      verificationMethods: { atproto: destRepo, atproto_kem: destKem },
    });
    assert.throws(() =>
      assertPlcDocument(docWithUnexpectedKem, genesis.did, expectedNoKem),
    );
  }

  // (c) Destination retaining former host's #atproto_kem (or any former managed key) fails.
  for (const badKem of [
    sourceKem,
    sourceRepo,
    destRepo,
    offline,
    hot,
    generated,
    stockKey,
    "not-a-did-key",
  ]) {
    assert.throws(
      () =>
        moveSettings(withSourceKem.initial, makeRecommendation(badKem), {
          destination,
          handle: destHandle,
          destinationRotationKey: stockKey,
          selected: [generated, stockKey],
          cooperativeSettlement: true,
        }),
      undefined,
      `bad kemKey ${badKem}`,
    );
  }
  // Extra unexpected verification method in recommendation is refused.
  assert.throws(() =>
    moveSettings(
      withSourceKem.initial,
      {
        ...makeRecommendation(destKem),
        verificationMethods: {
          atproto: destRepo,
          atproto_kem: destKem,
          other: extra,
        },
      },
      {
        destination,
        handle: destHandle,
        destinationRotationKey: stockKey,
        selected: [generated, stockKey],
        cooperativeSettlement: true,
      },
    ),
  );
  // assertSuccessor and assertPlcDocument independently reject a former managed
  // KEM key even if passed directly in expected.
  const forgedWithFormerKem = {
    ...makeRecommendation(sourceKem),
    rotationKeys: [generated, stockKey],
  };
  const signedFormerKem = await signMove(
    withSourceKem.did,
    withSourceKem.initial,
    forgedWithFormerKem,
  );
  await assert.rejects(
    assertSuccessor({
      initial: withSourceKem.initial,
      expected: forgedWithFormerKem,
      did: withSourceKem.did,
      cooperativeSettlement: true,
      ...signedFormerKem,
    }),
  );
  assert.throws(() =>
    assertPlcDocument(
      signedFormerKem.document,
      withSourceKem.did,
      forgedWithFormerKem,
      { retiredKeys: [sourceKem, sourceRepo, hot, offline] },
    ),
  );
  // Document missing expected #atproto_kem fails.
  assert.throws(() =>
    assertPlcDocument(
      plc.formatDidDoc({
        did: withSourceKem.did,
        ...expectedWithKem,
        verificationMethods: { atproto: destRepo },
      }),
      withSourceKem.did,
      expectedWithKem,
    ),
  );

  // Document carrying rotationKeys is checked against expected and retired keys.
  assertPlcDocument(
    { ...signedWithKem.document, rotationKeys: expectedWithKem.rotationKeys },
    withSourceKem.did,
    expectedWithKem,
    { retiredKeys: [sourceKem, sourceRepo, hot, offline] },
  );
  assert.throws(() =>
    assertPlcDocument(
      { ...signedWithKem.document, rotationKeys: [generated, offline] },
      withSourceKem.did,
      expectedWithKem,
      { retiredKeys: [sourceKem, sourceRepo, hot, offline] },
    ),
  );
  assert.throws(() =>
    assertPlcDocument(
      { ...signedWithKem.document, rotationKeys: [generated, extra] },
      withSourceKem.did,
      expectedWithKem,
    ),
  );

  // (d) Destination retaining operatorOffline fails under cooperative-settlement mode.
  for (const badSelected of [
    [generated, offline, stockKey],
    [offline, stockKey],
    [generated, offline],
    [generated, hot, stockKey],
    [sourceKem, stockKey],
  ]) {
    assert.throws(() =>
      moveSettings(withSourceKem.initial, makeRecommendation(destKem), {
        destination,
        handle: destHandle,
        destinationRotationKey: stockKey,
        selected: badSelected,
        cooperativeSettlement: true,
      }),
    );
  }
  // assertSuccessor also rejects a signed successor that retained operatorOffline
  // when cooperativeSettlement is enabled.
  const retainedOfflineExpected = {
    ...makeRecommendation(destKem),
    rotationKeys: [generated, offline, stockKey],
  };
  const signedRetainedOffline = await signMove(
    withSourceKem.did,
    withSourceKem.initial,
    retainedOfflineExpected,
  );
  await assert.rejects(
    assertSuccessor({
      initial: withSourceKem.initial,
      expected: retainedOfflineExpected,
      did: withSourceKem.did,
      cooperativeSettlement: true,
      ...signedRetainedOffline,
    }),
  );
});

test("paused import requires actual commit, all records and no missing blob or hidden page", () => {
  const status = {
    activated: false,
    repoCommit: "signed-source-car-root",
    indexedRecords: 2,
    expectedBlobs: 1,
    importedBlobs: 1,
  };
  const report = {
    status,
    missing: { blobs: [] },
    inventory: { records: [{}, {}], blobs: [{}] },
    initialCommit: "signed-source-car-root",
  };
  assertPausedInventory(report);
  assert.throws(() =>
    assertPausedInventory({
      ...report,
      missing: { blobs: [], cursor: "other-page" },
    }),
  );
  assert.throws(() =>
    assertPausedInventory({
      ...report,
      missing: { blobs: [{ cid: "missing" }] },
    }),
  );
  for (const delta of [
    { repoCommit: "empty" },
    { activated: true },
    { indexedRecords: 1 },
    { importedBlobs: 0 },
    { expectedBlobs: 0, importedBlobs: 0 },
  ]) {
    assert.throws(() =>
      assertPausedInventory({ ...report, status: { ...status, ...delta } }),
    );
  }
});

test("old-source access distinguishes inactive identity, known refusal and unrelated errors", () => {
  const identity = {
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    email: "synthetic@example.test",
  };
  const response = (status, body) => ({
    status,
    content: Buffer.from(JSON.stringify(body)),
  });
  assert.deepEqual(
    sessionObservation(response(400, { error: "InvalidToken" }), identity),
    { state: "denied" },
  );
  assert.deepEqual(
    sessionObservation(response(200, { ...identity, active: false }), identity),
    { state: "inactive" },
  );
  assert.throws(() =>
    sessionObservation(
      response(200, { ...identity, active: false }),
      identity,
      true,
    ),
  );
  assert.throws(() =>
    sessionObservation(response(200, { ...identity, active: true }), identity),
  );
  assert.throws(() =>
    sessionObservation(
      response(200, { ...identity, did: "other", active: false }),
      identity,
    ),
  );
  assert.throws(() =>
    sessionObservation(response(503, { error: "InvalidToken" }), identity),
  );
});

test("partial observation is read-only and does not confuse unavailable, diverged or active with success", async (t) => {
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const source = routes.destinationUrls[0];
  const destination = routes.sourceUrl;
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push([url.origin, url.pathname, options.method]);
    if (url.origin === source) throw new Error("unavailable");
    assert.equal(url.origin, destination);
    return Response.json({ did, active: true });
  });
  const read = async (suffix) =>
    suffix
      ? { prev: "foreign" }
      : {
          id: did,
          service: [
            {
              id: "#atproto_pds",
              type: "AtprotoPersonalDataServer",
              serviceEndpoint: destination,
            },
          ],
        };
  assert.deepEqual(
    await observePartial({
      read,
      initial: { cid: "saved" },
      source,
      destination,
      did,
    }),
    ["diverged", "destination", "unavailable", "active"],
  );
  assert.deepEqual(
    calls,
    [source, destination].map((origin) => [
      origin,
      "/xrpc/com.atproto.sync.getRepoStatus",
      "GET",
    ]),
  );
});

test("exact audit excludes added, duplicated and nullified history", () => {
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const history = [
    { cid: "genesis", operation: { prev: null } },
    { cid: "successor", operation: { prev: "genesis" } },
  ];
  const audit = history.map((entry) => ({ ...entry, did, nullified: false }));
  assertDepartureAudit(audit, did, history);
  assert.throws(() =>
    assertDepartureAudit([audit[0], audit[0], audit[1]], did, history),
  );
  assert.throws(() =>
    assertDepartureAudit(
      [audit[0], { ...audit[1], nullified: true }],
      did,
      history,
    ),
  );
  assert.throws(() =>
    assertDepartureAudit(
      [audit[0], { ...audit[1], did: "different" }],
      did,
      history,
    ),
  );
  assert.throws(() => assertDepartureAudit(audit.slice(1), did, history));
});

const writeEndpoint = {
  origin: routes.destinationUrls[0],
  pathname: "/xrpc/com.atproto.server.deactivateAccount",
  method: "POST",
};
const attempt = (result) => ({ ...writeEndpoint, result });
const validNonceChallenge = {
  status: 401,
  nonce: true,
  error: "InvalidToken",
  wwwAuthenticate: 'DPoP error="use_dpop_nonce"',
};
const accepted = { ...writeEndpoint, outcome: 200 };

test("one verified DPoP challenge followed by success is one accepted write", () => {
  const success = attempt({ status: 200 });
  assert.deepEqual(
    matchDepartureAttempts([attempt(validNonceChallenge), success], [accepted]),
    [success],
  );
  const bodyChallenge = attempt({
    status: 400,
    nonce: true,
    error: "use_dpop_nonce",
  });
  assert.deepEqual(
    matchDepartureAttempts([bodyChallenge, success], [accepted]),
    [success],
  );
  assert.throws(() =>
    matchDepartureAttempts(
      [attempt(validNonceChallenge), { ...success, origin: routes.sourceUrl }],
      [accepted],
    ),
  );
});

test("a lone or malformed DPoP challenge is no accepted write", () => {
  for (const challenge of [
    validNonceChallenge,
    { ...validNonceChallenge, nonce: false },
    { ...validNonceChallenge, wwwAuthenticate: undefined },
    {
      ...validNonceChallenge,
      wwwAuthenticate: 'Bearer error="use_dpop_nonce"',
    },
  ]) {
    assert.throws(() =>
      matchDepartureAttempts([attempt(challenge)], [accepted]),
    );
  }
});

test("a refused deactivation is no accepted write, even when a retry succeeds", () => {
  const success = attempt({ status: 200 });
  for (const result of [
    { status: 403, nonce: true, error: "ScopeMissingError" },
    {
      status: 401,
      nonce: true,
      error: "InvalidToken",
      wwwAuthenticate: 'DPoP error="invalid_token"',
    },
  ]) {
    assert.throws(() => matchDepartureAttempts([attempt(result)], [accepted]));
    assert.throws(() =>
      matchDepartureAttempts([attempt(result), success], [accepted]),
    );
  }
});

test("a missing scope is no evidence of a denied session", () => {
  assert.throws(() =>
    sessionObservation(
      { status: 403, content: Buffer.from('{"error":"ScopeMissingError"}') },
      {},
    ),
  );
});

test("duplicate success cannot qualify as one accepted write", () => {
  const success = attempt({ status: 200 });
  assert.throws(() => matchDepartureAttempts([success, success], [accepted]));
  assert.throws(() =>
    matchDepartureAttempts(
      [attempt(validNonceChallenge), success, success],
      [accepted],
    ),
  );
});

test("a request missing its response is ambiguous even when another request succeeded", () => {
  const success = attempt({ status: 200 });
  for (const attempts of [
    [attempt(), success],
    [success, attempt()],
    [attempt(validNonceChallenge), attempt()],
    [attempt()],
  ]) {
    assert.throws(() => matchDepartureAttempts(attempts, [accepted]), {
      name: "AssertionError",
    });
  }
});

test("selection alone does not authorize the runner", () => {
  assert.throws(() => consumeRunnerDeparture());
});

test("the launcher hashes every file the browser runner imports", () => {
  const testsRoot = new URL("../", import.meta.url);
  const launcher = readFileSync(
    new URL("run-outgoing-moover.mjs", import.meta.url),
    "utf8",
  );
  const inventory = new Set(
    [...launcher.matchAll(/^ {4}"(tests\/[^"]+|package-lock\.json)",$/gm)].map(
      ([, path]) => path,
    ),
  );
  const closure = new Set();
  const visit = (relative) => {
    if (closure.has(relative)) return;
    closure.add(relative);
    const source = readFileSync(
      new URL(relative, new URL("../", testsRoot)),
      "utf8",
    );
    for (const [, specifier] of source.matchAll(
      /(?:from|import\()\s*"(\.{1,2}\/[^"]+\.mjs)"/g,
    )) {
      visit(join(relative, "..", specifier).replaceAll("\\", "/"));
    }
  };
  visit("tests/outgoing-moover.playwright.config.mjs");
  visit("tests/browser/outgoing-moover-journey.spec.mjs");
  for (const path of closure) {
    assert.ok(inventory.has(path), `launcher does not hash ${path}`);
  }
  // pds-release.mjs reads the release record; the record is bound too.
  assert.ok(inventory.has("tests/atmosphere/pds-release.json"));
  assert.ok(!inventory.has("tests/support/helpers/outgoing-goat.mjs"));
  assert.ok(inventory.has("tests/support/helpers/outward-sandbox.mjs"));
});

test("the departure spec signs in and stages through the shared drivers and reads rejections from the recorder", () => {
  const spec = readFileSync(
    new URL("../browser/outgoing-moover-journey.spec.mjs", import.meta.url),
    "utf8",
  );
  const inventory = readFileSync(
    new URL("run-outgoing-moover.mjs", import.meta.url),
    "utf8",
  );
  for (const call of [
    "signInThroughFork(",
    "stageWizardToReview(",
    "terminalOauthLeg(",
    "sessionsLeg(",
    "zeroMoveLeg(",
    "recordTraffic(",
  ])
    assert.ok(spec.includes(call), call);
  // The shared modules the spec reaches are hashed by the departure inspector.
  for (const path of [
    "outgoing-moover-drivers",
    "outgoing-moover-fork-surface",
    "outgoing-moover-legs",
    "outgoing-moover-preflight",
    "outgoing-moover-traffic",
  ])
    assert.ok(inventory.includes(`"tests/support/${path}.mjs",`), path);
  // The sign-in is no longer spelled in the spec, and a rejection's headers
  // and body are no longer read lazily after the fact.
  for (const leftover of [
    "sign-in-handle",
    "/auth/verify",
    "/auth/consent",
    "enterSignInCode",
    "#new-pds",
    '.headerValue("www-authenticate")',
    '.headerValue("dpop-nonce")',
    ".json().catch(",
  ])
    assert.ok(!spec.includes(leftover), leftover);
  // The staged account is the spec's own destination identity.
  assert.match(spec, /account: \{\s*email: destIdentity\.email,/);
});

test("the departure wires D-CR-2 Spaces admission, cooperative rotation-key removal, #atproto_kem checks and late writes while control stays fail-closed", () => {
  const read = (name) =>
    readFileSync(new URL(`../browser/${name}`, import.meta.url), "utf8");
  const journey = read("outgoing-moover-journey.spec.mjs");
  const control = read("outgoing-moover-control.spec.mjs");
  const main = read("outgoing-moover-preflight.spec.mjs");
  // The control variant stays strictly fail-closed on Spaces probes.
  assert.doesNotMatch(control, /spacesJudgedByRun|spacesLeg/);
  // The preflight opts in at run level and judges Spaces on its closing snapshot.
  const optIn = /zeroMoveLeg\(records, \{ spacesJudgedByRun: true \}\)/g;
  assert.equal(main.match(optIn)?.length, 2);
  assert.equal(main.match(/zeroMoveLeg\(/g).length, 2);
  const closing = main.slice(main.indexOf('"natural-token-refresh"'));
  assert.match(closing, /spacesLeg\(records, traffic\.destinationMarks\(\)\)/);
  assert.match(
    closing,
    /zeroMoveLeg\(records, \{ spacesJudgedByRun: true \}\)/,
  );
  assert.equal(closing.match(/traffic\.snapshot\(\)/g).length, 1);
  // D-CR-2: the departure spec opts in to Spaces judgement, marks destination
  // choice and transfer start, and filters admitted Spaces probes in onlyOperations.
  assert.equal(
    journey.match(/zeroMoveLeg\([^)]*\{ spacesJudgedByRun: true \}\)/g)?.length,
    2,
  );
  assert.equal(journey.match(/zeroMoveLeg\(/g)?.length, 2);
  assert.match(journey, /admitDepartureSpacesOperations\(/);
  assert.match(journey, /spacesLeg\(/);
  assert.match(journey, /traffic\.markDestinationChosen\(\)/);
  assert.match(journey, /traffic\.beginTransfer\(\)/);
  // M2: the warning is looked for through its surface entry, never accepted.
  assert.match(journey, /wizard\.spacesLeftBehind\.selector\)\.count\(\)/);
  assert.doesNotMatch(
    journey,
    /#accept-spaces-left-behind|#spaces-left-behind/,
  );
  // Cooperative settlement: operatorOffline is removed via forkSurface.ui.signing
  // and cooperativeSettlement: true is passed to moveSettings & assertSuccessor.
  assert.equal(forkSurface.ui.signing.advancedTab.name, "Advanced");
  assert.equal(forkSurface.ui.signing.removeRotationKey.name, "Remove");
  assert.equal(forkSurface.ui.signing.undoRotationKey.name, "Undo");
  assert.match(journey, /signingUi\.removeRotationKey\.role/);
  assert.match(journey, /signingUi\.undoRotationKey\.role/);
  assert.equal(journey.match(/cooperativeSettlement: true/g)?.length, 2);
  assert.match(journey, /atproto_kem/);
  assert.match(journey, /assertPostSettlementRetainedSourceRefusals/);
  assert.match(journey, /assertUnsettledRetainedSourceObservation/);
  assert.match(journey, /acquireLoopbackOAuthSession/);
  assert.match(journey, /callWithDpop/);
  assert.match(journey, /isRevokedOAuthRefusal/);
  assert.match(journey, /isDepartedDeletionRefusal/);
  assert.doesNotMatch(
    journey,
    /generateKeyPairSync|if \(oauthAccessToken\)|oauthGrantResponse/,
  );
  // m3: the operation check refuses a recorder-classified unexpected write.
  assert.match(journey, /kind === "write-unexpected"/);
  // m4: the final check also runs after the browser has closed.
  assert.match(
    journey,
    /await browser\.close\(\);\s*browser = undefined;\s*(\/\/[^\n]*\n\s*)*await traffic\.onlyOperations\(cutoverOperations\);/,
  );
});

test("the launcher resolves the recorded image and launcher bytes and keeps managed config separate", () => {
  const launcher = readFileSync(
    new URL("run-outgoing-moover.mjs", import.meta.url),
    "utf8",
  );
  assert.match(launcher, /recordedImageId/);
  assert.match(launcher, /tests\/support\/start-pds\.mjs/);
  assert.match(launcher, /assert\.equal\(configDigest\("browser"\), config\)/);
  assert.ok(!/\["pds1", "pds2", "browser"\]/.test(launcher));
});

// Plan 012 K1a: the no-fallback control runtime differs from the main one in
// exactly the fork's two resolution settings.
const withControlOrigins = (rows) => {
  const { Env } = rows[roleIndex("pds-moover")].Config;
  for (const name of ["PUBLIC_HANDLE_RESOLVER_URL", "PUBLIC_PLC_DIRECTORY_URL"])
    Env[Env.findIndex((pair) => pair.startsWith(`${name}=`))] =
      `${name}=${controlWrongOrigin}`;
};

test("the control origin is a wrong but valid in-sandbox HTTPS origin and no resolver, directory or production host", () => {
  const origin = new URL(controlWrongOrigin);
  assert.equal(origin.protocol, "https:");
  assert.ok(origin.hostname.endsWith(".atmosbox.test"));
  assert.ok(
    ![routes.entrywayUrl, routes.plcUrl, forkOrigin].includes(
      controlWrongOrigin,
    ),
  );
  assert.equal(controlWrongOrigin, routes.mailpitUrl);
});

test("control fingerprint differs from the main one only in the fork container, and each launcher refuses the other's runtime", async () => {
  const main = runtimeFixture();
  const control = runtimeFixture();
  withControlOrigins(control.rows);
  const mainOptions = { ...launcherOptions, variant: "main" };
  const controlOptions = { ...launcherOptions, variant: "control" };
  // Omitting the variant is the main variant, unchanged.
  assert.deepEqual(
    check(main.network, main.rows),
    check(main.network, main.rows, mainOptions),
  );
  const mainPrint = check(main.network, main.rows);
  const controlPrint = check(control.network, control.rows, controlOptions);
  assert.equal(mainPrint.network, controlPrint.network);
  const differing = mainPrint.containers
    .filter(
      (item, index) =>
        item.fingerprint !== controlPrint.containers[index].fingerprint,
    )
    .map(({ role }) => role);
  assert.deepEqual(differing, ["pds-moover"]);
  // Cross refusal: neither variant accepts the other's environment.
  assert.throws(() => check(control.network, control.rows));
  assert.throws(() => check(main.network, main.rows, controlOptions));
  // A control with only one wrong value, or an unknown variant, is refused.
  const half = runtimeFixture();
  withControlOrigins(half.rows);
  const env = half.rows[roleIndex("pds-moover")].Config.Env;
  env[env.findIndex((pair) => pair.startsWith("PUBLIC_PLC_DIRECTORY_URL="))] =
    `PUBLIC_PLC_DIRECTORY_URL=${routes.plcUrl}`;
  assert.throws(() => check(half.network, half.rows, controlOptions));
  assert.throws(() =>
    check(main.network, main.rows, { ...launcherOptions, variant: "other" }),
  );
  // A review recorded for one variant does not match the other's runtime.
  const checks = {
    freshOwnedProject: true,
    pinnedSourceBuiltImages: true,
    registryEnrolled: true,
    exactLocalTlsRoutesAndNoEgress: true,
    unchangedStockPdsAndNoAppView: true,
    exactMetadataReplacementNoTrustChange: true,
  };
  const destinationRotationKey = (await Secp256k1Keypair.create()).did();
  const mainReview = { ...mainPrint, destinationRotationKey, checks };
  const controlReview = { ...controlPrint, destinationRotationKey, checks };
  assert.equal(
    assertReviewedRuntime(mainReview, mainPrint),
    destinationRotationKey,
  );
  assert.equal(
    assertReviewedRuntime(controlReview, controlPrint),
    destinationRotationKey,
  );
  assert.throws(() => assertReviewedRuntime(mainReview, controlPrint));
  assert.throws(() => assertReviewedRuntime(controlReview, mainPrint));
});

test("the launcher takes the control variant only for an inspection", () => {
  const launcher = readFileSync(
    new URL("run-outgoing-moover.mjs", import.meta.url),
    "utf8",
  );
  assert.match(launcher, /mode === "--inspect" && reviewPath === "--variant"/);
  assert.match(launcher, /control \? "control" : "main"/);
});

test("post-settlement refusal helpers require exact probe-specific codes and reject pre-settlement or vacuous responses", () => {
  // Default settlement enforcement is ON; opt-out requires explicit "0".
  assert.equal(resolveExpectSettled({}), "1");
  assert.equal(
    resolveExpectSettled({ OUTGOING_MOOVER_EXPECT_SETTLED: "" }),
    "1",
  );
  assert.equal(
    resolveExpectSettled({ OUTGOING_MOOVER_EXPECT_SETTLED: "1" }),
    "1",
  );
  assert.equal(
    resolveExpectSettled({ OUTGOING_MOOVER_EXPECT_SETTLED: "0" }),
    "0",
  );
  assert.throws(() =>
    resolveExpectSettled({ OUTGOING_MOOVER_EXPECT_SETTLED: "false" }),
  );
  assert.equal(resolveSpacesMode({}), "no-spaces");
  assert.equal(
    resolveSpacesMode({ OUTGOING_MOOVER_SPACES_MODE: "" }),
    "no-spaces",
  );
  assert.equal(
    resolveSpacesMode({ OUTGOING_MOOVER_SPACES_MODE: "no-spaces" }),
    "no-spaces",
  );
  assert.equal(
    resolveSpacesMode({ OUTGOING_MOOVER_SPACES_MODE: "with-spaces" }),
    "with-spaces",
  );
  assert.throws(() =>
    resolveSpacesMode({ OUTGOING_MOOVER_SPACES_MODE: "other" }),
  );

  // Password login probes (waitForDepartureSettlement / fresh-password / app-password-login).
  assert.equal(
    isDepartedPasswordLoginRefusal(401, "AuthenticationRequired"),
    true,
  );
  for (const [status, error] of [
    [400, "AccountDeactivated"],
    [403, "AccountUnavailable"],
    [400, "ExpiredToken"],
    [401, "InvalidToken"],
    [401, "AuthRequired"],
    [403, "Forbidden"],
    [401, "AccountNotFound"],
    [404, "AccountNotFound"],
  ]) {
    assert.equal(
      isDepartedPasswordLoginRefusal(status, error),
      false,
      `password login probe must reject ${status} ${error}`,
    );
  }

  // Legacy refresh probes (asserted unexpired beforehand).
  assert.equal(isDepartedRefreshRefusal(400, "ExpiredToken"), true);
  for (const [status, error] of [
    [400, "AccountDeactivated"],
    [400, "InvalidToken"],
    [401, "InvalidToken"],
    [403, "AccountUnavailable"],
    [401, "AuthenticationRequired"],
  ]) {
    assert.equal(
      isDepartedRefreshRefusal(status, error),
      false,
      `refresh probe must reject ${status} ${error}`,
    );
  }

  // Legacy access-token probes on Entryway-served methods and authenticated export.
  assert.equal(isDepartedLegacyAccessRefusal(401, "InvalidToken"), true);
  assert.equal(isDepartedLegacyAccessRefusal(403, "AccountUnavailable"), true);
  for (const [status, error] of [
    [400, "AccountDeactivated"],
    [400, "RepoDeactivated"],
    [400, "ExpiredToken"],
    [400, "InvalidToken"],
    [401, "AuthRequired"],
    [403, "Forbidden"],
    [404, "AccountNotFound"],
    [500, "InvalidToken"],
  ]) {
    assert.equal(
      isDepartedLegacyAccessRefusal(status, error),
      false,
      `legacy access probe must reject ${status} ${error}`,
    );
  }

  assert.equal(isAuthRefusal(401, "AccountNotFound"), false);
  assert.equal(isAuthRefusal(404, "AccountNotFound"), false);

  assert.equal(isDepartedDeletionRefusal(400, "InvalidToken"), true);
  assert.equal(isDepartedDeletionRefusal(404, "AccountNotFound"), true);
  assert.equal(isDepartedDeletionRefusal(401, "AuthenticationRequired"), true);
  for (const [status, error] of [
    [400, "InvalidRequest"],
    [400, "ExpiredToken"],
    [401, "AccountNotFound"],
    [403, "Forbidden"],
    [500, "AccountNotFound"],
  ]) {
    assert.equal(
      isDepartedDeletionRefusal(status, error),
      false,
      `deleteAccount must not accept ${status} ${error} as departed refusal`,
    );
  }

  const makeResponse = (status, body, headers = {}) => ({
    status,
    content: Buffer.from(JSON.stringify(body)),
    headers: new Headers(headers),
  });
  const revokedChallenge =
    'DPoP algs="ES256", error="invalid_token", error_description="Token has been revoked"';
  const nonceChallenge = makeResponse(
    401,
    { error: "use_dpop_nonce" },
    {
      "dpop-nonce": "nonce-1",
      "www-authenticate": 'DPoP error="use_dpop_nonce"',
    },
  );
  assert.equal(isDpopNonceChallenge(nonceChallenge), true);
  assert.equal(isRevokedOAuthRefusal(nonceChallenge), false);
  assert.equal(
    isRevokedOAuthRefusal(
      makeResponse(
        401,
        { error: "invalid_token" },
        { "dpop-nonce": "nonce-2", "www-authenticate": revokedChallenge },
      ),
    ),
    true,
  );
  for (const [what, response] of [
    ["the old name", makeResponse(401, { error: "InvalidToken" })],
    [
      "the old name with the header",
      makeResponse(
        401,
        { error: "InvalidToken" },
        { "www-authenticate": revokedChallenge },
      ),
    ],
    ["no challenge header", makeResponse(401, { error: "invalid_token" })],
    [
      "a challenge for another error",
      makeResponse(
        401,
        { error: "invalid_token" },
        { "www-authenticate": 'DPoP error="invalid_dpop_proof"' },
      ),
    ],
    [
      "a Bearer challenge",
      makeResponse(
        401,
        { error: "invalid_token" },
        { "www-authenticate": 'Bearer error="invalid_token"' },
      ),
    ],
    [
      "another status",
      makeResponse(
        403,
        { error: "invalid_token" },
        { "www-authenticate": revokedChallenge },
      ),
    ],
    [
      "a server error",
      makeResponse(
        500,
        { error: "invalid_token" },
        { "www-authenticate": revokedChallenge },
      ),
    ],
    ["another name", makeResponse(403, { error: "AccountUnavailable" })],
    ["a missing account", makeResponse(401, { error: "AccountNotFound" })],
  ])
    assert.equal(isRevokedOAuthRefusal(response), false, what);

  // Failure summaries preserve assertion context while redacting tokens/secrets
  // and passing the runner's safe stdout filter.
  const summary = formatFailureSummary(
    Object.assign(
      new Error(
        "existing-access failed status=200 token=eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJkaWQ6cGxjOmFhYSJ9.c2lnbmF0dXJlMTIz password=supersecret hex=0123456789abcdef0123456789abcdef",
      ),
      { name: "AssertionError", code: "ERR_ASSERTION" },
    ),
  );
  assert.match(summary, /assertionerror/);
  assert.match(summary, /code=err_assertion/);
  assert.match(summary, /existing-access failed status=200/);
  assert.ok(!summary.includes("supersecret"));
  assert.ok(!summary.includes("eyJhbGci"));
  assert.ok(!summary.includes("0123456789abcdef"));
  assert.match(
    `outgoing-moover failure-stage=destination ${summary}`,
    SAFE_OUTGOING_MOOVER_LINE,
  );
});

test("createDpopSigner, callWithDpop and jwtExp verify proofs and retry use_dpop_nonce challenges", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const privateJwk = privateKey.export({ format: "jwk" });
  const publicOnly = { ...privateJwk, d: undefined };
  assert.throws(() => createDpopSigner(publicOnly));
  const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  assert.throws(() =>
    createDpopSigner(p384.privateKey.export({ format: "jwk" })),
  );
  // @atproto/oauth-client 0.8 generates secp256k1 DPoP keys (ES256K).
  const k1 = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const k1Proof = createDpopSigner(
    k1.privateKey.export({ format: "jwk" }),
  ).proof({ method: "POST", url: `${routes.entrywayUrl}/oauth/token` });
  const [k1Header, k1Payload, k1Sig] = k1Proof.split(".");
  assert.equal(
    JSON.parse(Buffer.from(k1Header, "base64url").toString()).alg,
    "ES256K",
  );
  assert.equal(
    verify(
      "sha256",
      Buffer.from(`${k1Header}.${k1Payload}`),
      { key: k1.publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(k1Sig, "base64url"),
    ),
    true,
  );

  const signer = createDpopSigner(privateJwk);
  const accessToken = `${Buffer.from('{"alg":"ES256"}').toString("base64url")}.${Buffer.from('{"exp":1893456000}').toString("base64url")}.sig`;
  assert.equal(jwtExp(accessToken), 1893456000);
  assert.throws(() => jwtExp("not-a-jwt"));
  assert.throws(() =>
    jwtExp(
      `${Buffer.from("{}").toString("base64url")}.${Buffer.from("{}").toString("base64url")}.sig`,
    ),
  );

  const proof = signer.proof({
    method: "GET",
    url: `${routes.entrywayUrl}/xrpc/com.atproto.server.getSession?foo=bar`,
    accessToken,
    nonce: "n-1",
    nowMs: 1_700_000_000_000,
  });
  const [rawHeader, rawPayload, rawSig] = proof.split(".");
  const header = JSON.parse(Buffer.from(rawHeader, "base64url").toString());
  const payload = JSON.parse(Buffer.from(rawPayload, "base64url").toString());
  assert.equal(header.typ, "dpop+jwt");
  assert.equal(header.alg, "ES256");
  assert.equal(payload.htm, "GET");
  assert.equal(
    payload.htu,
    `${routes.entrywayUrl}/xrpc/com.atproto.server.getSession`,
  );
  assert.equal(payload.nonce, "n-1");
  assert.equal(
    payload.ath,
    createHash("sha256").update(accessToken).digest("base64url"),
  );
  assert.deepEqual(header.jwk, {
    kty: publicKey.export({ format: "jwk" }).kty,
    crv: publicKey.export({ format: "jwk" }).crv,
    x: publicKey.export({ format: "jwk" }).x,
    y: publicKey.export({ format: "jwk" }).y,
  });
  assert.equal(
    verify(
      "sha256",
      Buffer.from(`${rawHeader}.${rawPayload}`),
      {
        key: createPublicKey({ key: header.jwk, format: "jwk" }),
        dsaEncoding: "ieee-p1363",
      },
      Buffer.from(rawSig, "base64url"),
    ),
    true,
  );

  const seenNonces = [];
  const nonces = new Map();
  let calls = 0;
  const mockFetch = async (_url, init) => {
    calls += 1;
    const [, payloadB64] = init.headers.dpop.split(".");
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString());
    seenNonces.push(parsed.nonce ?? null);
    if (calls === 1) {
      return new Response(JSON.stringify({ error: "use_dpop_nonce" }), {
        status: 401,
        headers: {
          "content-type": "application/json",
          "dpop-nonce": "fresh-nonce-1",
          "www-authenticate": 'DPoP error="use_dpop_nonce"',
        },
      });
    }
    if (calls === 2) {
      return new Response(
        JSON.stringify({ did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "dpop-nonce": "fresh-nonce-2",
          },
        },
      );
    }
    return new Response(
      JSON.stringify({
        error: "invalid_token",
        message: "Token has been revoked",
      }),
      {
        status: 401,
        headers: {
          "content-type": "application/json",
          "dpop-nonce": "fresh-nonce-3",
          "www-authenticate":
            'DPoP algs="ES256", error="invalid_token", error_description="Token has been revoked"',
        },
      },
    );
  };

  const preCutover = await callWithDpop({
    origin: routes.entrywayUrl,
    nsid: "com.atproto.server.getSession",
    accessToken,
    dpopJwk: privateJwk,
    nonces,
    fetchImpl: mockFetch,
  });
  assert.equal(preCutover.status, 200);
  assert.deepEqual(seenNonces, [null, "fresh-nonce-1"]);
  assert.equal(nonces.get(routes.entrywayUrl), "fresh-nonce-2");

  const postSettlement = await callWithDpop({
    origin: routes.entrywayUrl,
    nsid: "com.atproto.server.getSession",
    accessToken,
    dpopJwk: privateJwk,
    nonces,
    fetchImpl: mockFetch,
  });
  assert.equal(calls, 3);
  assert.deepEqual(seenNonces, [null, "fresh-nonce-1", "fresh-nonce-2"]);
  assert.equal(isRevokedOAuthRefusal(postSettlement), true);
});

test("a FIFO review path refuses the one-shot launch at once instead of hanging", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "run-once-fifo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fifo = join(dir, "review.json");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const launcher = join(import.meta.dirname, "run-outgoing-moover.mjs");
  const result = spawnSync(
    process.execPath,
    [launcher, "--run-once", dir, "project", fifo],
    { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  assert.equal(result.error, undefined, "the launcher must not hang");
  assert.equal(result.status, 1);
});

test("incoming-journey call() sends refreshSession as bodiless POST and respects httpMethod", async (t) => {
  const { call } = await import("./helpers/incoming-journey.mjs");
  const originalFetch = globalThis.fetch;
  const requests = [];
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url, init) => {
    requests.push({
      url: String(url),
      method: init.method,
      headers: init.headers,
      body: init.body,
    });
    return new Response(JSON.stringify({ error: "ExpiredToken" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  };

  await call(routes.entrywayUrl, "com.atproto.server.refreshSession", {
    token: "refresh-jwt-1",
  });
  await call(routes.entrywayUrl, "com.atproto.server.refreshSession", {
    token: "refresh-jwt-2",
    httpMethod: "POST",
  });
  await call(routes.entrywayUrl, "com.atproto.server.getSession", {
    token: "access-jwt-1",
  });

  assert.equal(requests.length, 3);
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].headers.authorization, "Bearer refresh-jwt-1");
  assert.equal(requests[0].headers["content-type"], undefined);
  assert.equal(requests[0].body, undefined);
  assert.equal(requests[1].method, "POST");
  assert.equal(requests[1].headers.authorization, "Bearer refresh-jwt-2");
  assert.equal(requests[1].body, undefined);
  assert.equal(requests[2].method, "GET");
});
