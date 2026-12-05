import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Secp256k1Keypair } from "@atproto/crypto";
import {
  assertLocalDepartureEnvironment,
  assertNoCorefileEgress,
  assertReviewedRuntime,
  assertSandboxRegistry,
  clientMetadata,
  departureAccess,
  departureRunnerLifetimeSeconds,
  fingerprintRuntime,
  forkOrigin,
  forkRevision,
  forkUpstreamBase,
  launcherCommand,
  launcherDestination,
  routes,
  sandboxRevision,
  spendDepartureGuard,
  spendHostDepartureGuard,
  trustedClients,
} from "./outgoing-moover-gate.mjs";

const project = "hypercerts-entryway-tech690-departure-abcdefghijkl";
const networkName = `${project}_atmosinabox`;
const digest = (letter) => letter.repeat(64);
const image = `sha256:${digest("a")}`;
const recordedImage = `sha256:${digest("c")}`;
const launcherSha256 = digest("d");
const launcherOptions = {
  recordedImageId: recordedImage,
  launcherSha256,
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
      Image: ["pds1", "pds2", "pds3"].includes(role) ? recordedImage : image,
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
    `BROWSER_CLIENT_METADATA_URL=${clientMetadata}`,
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
  fork.Labels["local.entryway.archive-sha256"] = digest("b");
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
        "BROWSER_CLIENT_METADATA_URL=https://browser.atmosbox.internal/oauth-client-metadata.json";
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
    "fork archive label missing": (_, r) => {
      delete r[5].Config.Labels["local.entryway.archive-sha256"];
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
    archiveBuiltImages: true,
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
    /whole-line directive|unexpected Corefile import/,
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
