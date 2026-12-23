import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { parseDidKey } from "@atproto/crypto";
import { assertContainerUsesImage } from "../atmosphere/pds-release.mjs";
import { projectIncomingAccess } from "../atmosphere/project-incoming-access.mjs";

export const departureTestTimeoutMs = 900_000;
export const departureRunnerLifetimeSeconds = 3600;
// Keep time for dispatch startup and the bounded passive reads on failure.
const departureRunnerMarginMs = 120_000;

export const forkRevision = "6272819b01f64516d4eded9dbe6cfeda69bb1171";
// The upstream main commit the two fork commits sit on (keep-current check).
export const forkUpstreamBase = "3a99cb8b6f7b5ab2bc149b1307392d4077401b09";
// Equals tests/atmosphere/PIN and pds-release.json aiabRevision (native test).
export const sandboxRevision = "e3b32aab6b177b9c6727ba42c9304397a800add4";
// SHA-256 of the `aiab` binary extracted from the checksum-verified
// `aiab_v1.0.0_linux_amd64.tar.gz` release archive.
export const aiabBinarySha256 = Object.freeze({
  "v1.0.0-linux_amd64":
    "9c147c43305cfc56a77c12f3e85537db62e39c4e9b9d41f01a7accd45cdfb9d5",
});
// The component registry the pinned `aiab` release writes before the consumer
// installer appends the four repository-owned applications.
export const aiabBaseComponents = Object.freeze([
  { id: "networking", file: "compose/networking.yaml" },
  { id: "plc", file: "compose/plc.yaml" },
  { id: "pds", file: "compose/pds.yaml" },
  { id: "runner", file: "compose/runner.yaml" },
  ...["vanillajs-oauth-web-app", "lexicon-authority", "full-stack"].map(
    (id) => ({
      id,
      file: `stacks/${id}.yaml`,
      application: id,
      definition: `stacks/${id}.definition.json`,
    }),
  ),
]);
export const forkOrigin = "https://moover.atmosbox.internal";
export const clientMetadata = `${forkOrigin}/oauth-client-metadata.json`;

// The managed PDSes' launcher: install.py bind-mounts the reviewed
// tests/support/start-pds.mjs here and runs it as root in the recorded image.
export const launcherDestination = "/app/services/pds/start-pds.mjs";
export const launcherCommand = ["node", launcherDestination];
const pdsRelease = JSON.parse(
  readFileSync(
    new URL("../atmosphere/pds-release.json", import.meta.url),
    "utf8",
  ),
);
export const routes = {
  sourceUrl: "https://pds3.atmosbox.test",
  entrywayUrl: "https://entryway.atmosbox.test",
  destinationUrls: [
    "https://cluster1.atmosbox.test",
    "https://cluster2.atmosbox.test",
  ],
  plcUrl: "https://plc.atmosbox.test",
  mailpitUrl: "https://mailpit.atmosbox.test",
};
export const trustedClients = [
  "https://client.entryway.example.com/client-metadata.json",
  "https://client.entryway.example.com/client-metadata-secondary.json",
];

export function assertDepartureProject(project) {
  assert.match(
    project,
    /^hypercerts-entryway-tech690-departure-[a-z0-9]{12,32}$/,
  );
}

export function assertLocalDepartureEnvironment(env = process.env) {
  assert.ok(!env.CI && !env.GITHUB_ACTIONS && !env.DOCKER_HOST);
  for (const context of [env.DOCKER_CONTEXT, env.ENTRYWAY_DOCKER_CONTEXT])
    assert.ok(!context || context === "rootless");
}

export function assertSandboxRegistry(base, installed) {
  const apps = [
    "hypercerts-entryway",
    "entryway-fixtures",
    "entryway-oauth-web-app",
    "entryway-browser-client",
  ];
  assert.deepEqual(installed, [
    ...base,
    ...apps.map((id) => ({
      id,
      file: `stacks/${id}.yaml`,
      application: id,
      definition: `stacks/${id}.definition.json`,
    })),
  ]);
}

// What tests/atmosphere/install.py makes of the `compose/pds.yaml` a fresh
// `aiab init` writes: its one PDS image line names the recorded image and
// nothing else changes.
export function recordedPdsCompose(written, image) {
  const imageLine = /^( {4}image: )ghcr\.io\/bluesky-social\/pds:\S+$/gm;
  assert.equal(written.match(imageLine)?.length, 1);
  return written.replace(imageLine, (_line, key) => `${key}${image}`);
}

export function departureAccess(access, project) {
  assertDepartureProject(project);
  const projected = projectIncomingAccess(access, project, routes);
  const hostname = new URL(forkOrigin).hostname;
  const fork = access.endpoints.filter((item) => item.hostname === hostname);
  assert.equal(fork.length, 1);
  assert.ok(
    fork[0].kind === "exact" &&
      fork[0].service === "pds-moover" &&
      fork[0].serviceType === "application" &&
      fork[0].url === forkOrigin,
  );
  return projected;
}

export function spendDepartureGuard(path, project) {
  assertDepartureProject(project);
  writeFileSync(path, `${project}\n`, { flag: "wx", mode: 0o600 });
}

export function spendHostDepartureGuard(
  path,
  project,
  startedAt,
  now = Date.now(),
) {
  // Docker's StartedAt precedes the trust bootstrap and the final sleep, so
  // counting from it gives a conservative lower bound on the idle lifetime.
  const started = Date.parse(startedAt);
  const elapsed = now - started;
  assert.ok(Number.isFinite(elapsed) && elapsed >= 0);
  assert.ok(
    departureRunnerLifetimeSeconds * 1000 - elapsed >=
      departureTestTimeoutMs + departureRunnerMarginMs,
    "Insufficient reviewed browser runner lifetime",
  );
  spendDepartureGuard(path, project);
}

export const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");
/**
 * The Corefile may contain only the pinned stack's inert zone import. The
 * stack writes `import /config/zones/*.server`, but the dns service mounts
 * nothing at /config/zones, so the glob matches no file. Accept that exact
 * whole-line directive only when no zone file can be resolved; any other
 * import, and any forward/proxy/rewrite, is still refused as egress.
 */
export function assertNoCorefileEgress(corefile, dnsMounts) {
  const lines = corefile.toString().split(/\r?\n/);
  const isImport = (line) => /^\s*import\b/i.test(line);
  const imports = lines.filter(isImport);
  assert.ok(
    imports.every((line) => line.trim() === "import /config/zones/*.server"),
    "unexpected Corefile import",
  );
  assert.ok(
    !lines.some((line) => /\bimport\b/i.test(line) && !isImport(line)),
    "Corefile import must be a whole-line directive",
  );
  const remaining = lines.filter((line) => !isImport(line)).join("\n");
  assert.ok(
    !/\b(?:forward|proxy|rewrite)\b/i.test(remaining),
    "Corefile must not forward, proxy or rewrite",
  );
  if (!imports.length) return;
  const zonesDirectory = "/config/zones";
  const normalized = (destination) => {
    let end = destination.length;
    while (end > 0 && destination[end - 1] === "/") end -= 1;
    return destination.slice(0, end) || "/";
  };
  // A mount above or below the zones directory can supply zone files without
  // being the mount this function inspects, so it is refused outright.
  assert.ok(
    dnsMounts.every(({ Destination }) => {
      const destination = normalized(Destination);
      return (
        destination === zonesDirectory ||
        !(
          zonesDirectory.startsWith(`${destination}/`) ||
          destination === "/" ||
          destination.startsWith(`${zonesDirectory}/`)
        )
      );
    }),
    "no dns mount may cover or sit inside /config/zones",
  );
  const zoneMounts = dnsMounts.filter(
    ({ Destination }) => normalized(Destination) === zonesDirectory,
  );
  assert.ok(zoneMounts.length <= 1, "multiple /config/zones mounts");
  // No mount leaves the glob unmatched: the import is inert.
  const [zoneMount] = zoneMounts;
  if (!zoneMount) return;
  assert.ok(!zoneMount.RW, "/config/zones must be read-only");
  assert.ok(
    zoneMount.Type === "bind" && typeof zoneMount.Source === "string",
    "/config/zones must be a host bind the inspector can read",
  );
  const imported = readdirSync(zoneMount.Source).filter((name) =>
    name.endsWith(".server"),
  );
  assert.deepEqual(imported, [], "/config/zones must hold no zone file");
}

const hex = /^[a-f0-9]{64}$/;
const requiredRoles = [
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

// The no-fallback control points the fork's two resolution settings at a
// wrong but valid in-sandbox HTTPS origin that is neither a handle resolver nor
// a PLC directory (plan 012 K1a). Those two values are the only difference
// between the variants.
export const controlWrongOrigin = routes.mailpitUrl;
export const runtimeVariants = ["main", "control"];

export function assertRuntimeVariant(variant) {
  assert.ok(runtimeVariants.includes(variant), "unknown runtime variant");
}

const moverPublicEnvFor = (variant) => ({
  PUBLIC_APP_URL: forkOrigin,
  PUBLIC_HANDLE_RESOLVER_URL:
    variant === "control" ? controlWrongOrigin : routes.entrywayUrl,
  PUBLIC_PLC_DIRECTORY_URL:
    variant === "control" ? controlWrongOrigin : routes.plcUrl,
  PUBLIC_XRPC_BASE: "xrpc.invalid",
  PUBLIC_SENTRY_DSN: "",
  // Base values of the pds-moover service in hypercerts-entryway.yaml.
  PUBLIC_AVATAR_CDN: "https://avatars.invalid",
  PUBLIC_HUBBLE_URL: "https://hubble.invalid",
});

const hashFile = (path) => sha256(readFileSync(path));

// The snapshot deliberately omits environment values, mount paths and network
// addresses from its output. Their hashes still bind the reviewed runtime.
//
// `recordedImageId` is the local image ID of pds-release.json's image, resolved
// by the launcher; `launcherSha256` is the digest of the reviewed snapshot's
// tests/support/start-pds.mjs. `hashMountSource` reads the bytes behind the
// launcher bind mount and is injectable for tests.
//
// The fork image is built from the pinned commit by the committed
// tests/support/pds-moover/Dockerfile, which fetches and verifies that commit.
// `dockerfileSha256` is the digest of the snapshot's committed Dockerfile bytes
// (the build stamps it as a label); `forkImageId` is the image ID the
// preparation script recorded right after its build. `variant` is "main"
// unless the no-fallback control runtime is being inspected.
export function fingerprintRuntime(
  network,
  rows,
  project,
  {
    recordedImageId,
    launcherSha256,
    dockerfileSha256,
    forkImageId,
    hashMountSource = hashFile,
    variant = "main",
  },
) {
  assertDepartureProject(project);
  assertRuntimeVariant(variant);
  assert.match(recordedImageId, /^sha256:[a-f0-9]{64}$/);
  assert.match(launcherSha256, hex);
  assert.match(dockerfileSha256, hex);
  assert.match(forkImageId, /^sha256:[a-f0-9]{64}$/);
  const recordedImage = (name, row) =>
    assertContainerUsesImage(pdsRelease, {
      name,
      containerImage: row.Image,
      imageId: recordedImageId,
    });
  assert.equal(network.Name, `${project}_atmosinabox`);
  assert.equal(network.Labels["com.docker.compose.project"], project);
  assert.equal(network.Internal, true);
  assert.equal(network.Driver, "bridge");
  assert.match(network.Id, hex);
  assert.deepEqual(
    Object.keys(network.Containers).sort(
      (a, b) => Number(a > b) - Number(a < b),
    ),
    rows.map(({ Id }) => Id).sort(),
  );
  const roles = new Set();
  const containers = rows
    .map((row) => {
      const { Config: config, HostConfig: host, State: state } = row;
      const role = config.Labels["com.docker.compose.service"];
      assert.match(role, /^[a-z][a-z0-9-]+$/);
      assert.ok(!roles.has(role) && !/appview|host-access/.test(role));
      roles.add(role);
      assert.equal(config.Labels["com.docker.compose.project"], project);
      assert.equal(state.Running, true);
      assert.ok(!state.Health || state.Health.Status === "healthy");
      assert.ok(
        !host.Privileged &&
          !host.PublishAllPorts &&
          !Object.keys(host.PortBindings ?? {}).length &&
          !host.ExtraHosts?.length &&
          !host.CapAdd?.length &&
          !host.Devices?.length,
      );
      assert.ok(
        !host.PidMode &&
          !host.IpcMode?.startsWith("container:") &&
          !host.NetworkMode?.startsWith("container:"),
      );
      assert.deepEqual(Object.keys(row.NetworkSettings.Networks), [
        network.Name,
      ]);
      assert.equal(
        row.NetworkSettings.Networks[network.Name].NetworkID,
        network.Id,
      );
      assert.ok(
        !row.Mounts.some(({ Destination }) =>
          Destination.includes("docker.sock"),
        ),
      );
      // Only the managed PDSes may mount under /app: the reviewed launcher,
      // read-only, with the snapshot's bytes behind it.
      const launcher = role === "pds1" || role === "pds2";
      const appMounts = row.Mounts.filter(
        ({ Destination }) =>
          Destination === "/app" ||
          (Destination.startsWith("/app/") &&
            (launcher || Destination !== "/app/artifacts")),
      );
      if (launcher) {
        assert.equal(appMounts.length, 1, `${role} /app mounts`);
        const [mount] = appMounts;
        assert.ok(
          mount.Destination === launcherDestination &&
            mount.Type === "bind" &&
            mount.RW === false &&
            typeof mount.Source === "string",
          `${role} launcher mount must be a read-only bind`,
        );
        assert.equal(
          hashMountSource(mount.Source),
          launcherSha256,
          `${role} launcher bytes differ from the reviewed snapshot`,
        );
      } else {
        assert.deepEqual(appMounts, []);
      }
      const env = Object.fromEntries(
        config.Env.map((pair) => [
          pair.slice(0, pair.indexOf("=")),
          pair.slice(pair.indexOf("=") + 1),
        ]),
      );
      assert.equal(Object.keys(env).length, config.Env.length);
      assert.ok(
        !Object.keys(env).some((name) =>
          /^(?:https?|all)_proxy$|appview|^(?:NODE_OPTIONS|NODE_USE_ENV_PROXY|DEBUG|PWDEBUG)$/i.test(
            name,
          ),
        ),
      );
      assert.notEqual(env.NODE_TLS_REJECT_UNAUTHORIZED, "0");
      if (role === "entryway") {
        assert.deepEqual(config.Cmd, ["node", "dist/src/main.mjs"]);
        // Entryway's own image must not be the recorded PDS image.
        assert.throws(() => recordedImage(role, row));
        assert.equal(env.PRIVATE_NETWORK_CLIENT_METADATA_URL, clientMetadata);
        assert.equal(env.OAUTH_TRUSTED_CLIENTS, trustedClients.join(","));
      } else if (role === "pds-moover") {
        assert.deepEqual(config.Cmd, ["node", "build"]);
        assert.equal(config.User, "node");
        assert.equal(
          config.Labels["org.opencontainers.image.revision"],
          forkRevision,
        );
        assert.equal(
          config.Labels["local.entryway.dockerfile-sha256"],
          dockerfileSha256,
          "fork image was not built from the snapshot's Dockerfile",
        );
        // A re-tagged or foreign image has another ID than the one recorded
        // at build time.
        assert.equal(row.Image, forkImageId, "fork image is not the built one");
        assert.equal(env.ORIGIN, forkOrigin);
        assert.equal(env.PORT, "3000");
        assert.deepEqual(
          Object.fromEntries(
            Object.entries(env).filter(([name]) => name.startsWith("PUBLIC_")),
          ),
          moverPublicEnvFor(variant),
        );
        assert.ok(
          row.Mounts.every(
            ({ Destination, RW }) => Destination === "/ca" && !RW,
          ),
        );
      } else if (role === "pds3") {
        recordedImage(role, row);
        assert.deepEqual(config.Entrypoint, ["dumb-init", "--"]);
        assert.deepEqual(config.Cmd, [
          "node",
          "--enable-source-maps",
          "index.ts",
        ]);
        assert.equal(env.PDS_HOSTNAME, new URL(routes.sourceUrl).hostname);
        assert.equal(env.PDS_EMAIL_SMTP_URL, "smtp://mail-capture:2525");
        assert.ok(!Object.keys(env).some((name) => /^PDS_ENTRYWAY/.test(name)));
        for (const [name, value] of Object.entries(pdsRelease.imageEnv)) {
          assert.equal(env[name], value, `pds3 ${name}`);
        }
      } else if (launcher) {
        recordedImage(role, row);
        assert.deepEqual(config.Cmd, launcherCommand);
        assert.equal(config.User, "0:0");
        assert.equal(env.PDS_ID, role);
      } else if (role === "browser") {
        assert.deepEqual(config.Entrypoint, [
          "sh",
          "/app/tests/support/browser-trust.sh",
        ]);
        assert.deepEqual(config.Cmd, [
          "sleep",
          String(departureRunnerLifetimeSeconds),
        ]);
        assert.equal(env.SERVICE_CONFIG_PATH, "/config/config.json");
        assert.equal(env.MAILPIT_URL, routes.mailpitUrl);
        assert.equal(env.NODE_EXTRA_CA_CERTS, "/ca/root.crt");
        assert.equal(config.WorkingDir, "/app");
        assert.equal(config.Hostname, row.Id.slice(0, 12));
      }
      assert.match(row.Id, hex);
      assert.match(row.Image, /^sha256:[a-f0-9]{64}$/);
      assert.ok(Number.isFinite(Date.parse(state.StartedAt)));
      return {
        role,
        id: row.Id,
        image: row.Image,
        started: state.StartedAt,
        fingerprint: sha256(
          JSON.stringify([
            config,
            host,
            row.Mounts,
            row.NetworkSettings.Networks,
          ]),
        ),
      };
    })
    .sort((a, b) => a.role.localeCompare(b.role));
  assert.ok(requiredRoles.every((role) => roles.has(role)));
  return { network: network.Id, containers };
}

export function assertReviewedRuntime(review, actual) {
  const { checks, destinationRotationKey, ...snapshot } = review;
  assert.deepEqual(snapshot, actual);
  assert.deepEqual(checks, {
    freshOwnedProject: true,
    pinnedSourceBuiltImages: true,
    registryEnrolled: true,
    exactLocalTlsRoutesAndNoEgress: true,
    unchangedStockPdsAndNoAppView: true,
    exactMetadataReplacementNoTrustChange: true,
  });
  parseDidKey(destinationRotationKey);
  return destinationRotationKey;
}
