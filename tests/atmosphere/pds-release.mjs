// Layer 2 and 3 drift checks for the reference PDS image (see docs/testing.md,
// "Bumping the reference PDS"). The functions are pure; the CLI at the bottom is
// what tests/local.sh calls, so Docker access stays in the shell.
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DIGEST_REFERENCE = /^[^@\s]+@(sha256:[0-9a-f]{64})$/;
const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

/** The `image:` of one service in an AiaB compose file, without a YAML parser. */
export function parseComposeImage(composeText, service = "pds") {
  let servicesIndent = -1;
  let serviceIndent = -1;
  for (const line of composeText.split(/\r?\n/)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    const indent = line.length - line.trimStart().length;
    const body = line.trim();
    if (servicesIndent < 0) {
      if (indent === 0 && body === "services:") servicesIndent = 0;
      continue;
    }
    if (indent <= servicesIndent) break;
    if (serviceIndent < 0) {
      if (body === `${service}:`) serviceIndent = indent;
      continue;
    }
    if (indent <= serviceIndent) {
      if (body !== `${service}:`) break;
      continue;
    }
    const match =
      /^image:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))\s*(?:#.*)?$/.exec(body);
    if (match) return match[1] ?? match[2] ?? match[3];
  }
  throw new Error(`No image for service ${service} in the compose file`);
}

/** Fails unless the record's image is exactly the pinned checkout's image. */
export function assertRecordMatchesCompose(record, composeText) {
  if (!DIGEST_REFERENCE.test(record.image ?? "")) {
    throw new Error("Release record image is not a digest-pinned reference");
  }
  const pinned = parseComposeImage(composeText);
  if (pinned !== record.image) {
    throw new Error(
      `Release record image ${record.image} differs from the pinned AiaB compose/pds.yaml image ${pinned}`,
    );
  }
}

/**
 * The @atproto/pds version the image's service wrapper depends on, from its
 * /app/package.json. The wrapper pins it exactly.
 */
export function libraryVersionFromPackage(packageText) {
  const version = JSON.parse(packageText).dependencies?.["@atproto/pds"];
  if (!EXACT_VERSION.test(version ?? "")) {
    throw new Error("/app/package.json does not pin @atproto/pds exactly");
  }
  return version;
}

export function assertImageVersionMatchesRecord(record, packageText) {
  const actual = libraryVersionFromPackage(packageText);
  if (actual !== record.atprotoPdsVersion) {
    throw new Error(
      `Image ${record.image} carries @atproto/pds ${actual}, the record names ${record.atprotoPdsVersion}`,
    );
  }
}

/**
 * Whether a container was created from its expected image. A daemon reports
 * either the image ID or, with the containerd image store, its digest. The
 * recorded image's digest is accepted only for hosts that run the recorded
 * image; the staged pds1 must run the staged image's own ID, so a container
 * still on the recorded image cannot pass for it.
 */
export function assertContainerUsesImage(
  record,
  { name, containerImage, imageId, staged = false },
) {
  const reference = staged ? record.stagedImage : record.image;
  const digest = DIGEST_REFERENCE.exec(reference ?? "")?.[1];
  const accepted = new Set([imageId, digest].filter(Boolean));
  if (!containerImage || !accepted.has(containerImage)) {
    throw new Error(
      staged
        ? `${name} runs image ${containerImage || "(unknown)"}, not the staged image ${imageId}`
        : `${name} runs image ${containerImage || "(unknown)"}, not the recorded ${record.image}`,
    );
  }
}

/**
 * The image's /xrpc/_health version is a wrapper string (distribution
 * version, not the library's), so runtime sameness compares the library
 * version read from each container's /app/package.json instead.
 */
export function assertSameLibraryVersion(versions) {
  const entries = Object.entries(versions);
  const distinct = new Set(entries.map(([, version]) => version));
  if (entries.length < 2 || distinct.size !== 1) {
    throw new Error(
      `PDSes disagree on @atproto/pds: ${entries.map(([name, version]) => `${name}=${version}`).join(" ")}`,
    );
  }
  return [...distinct][0];
}

const read = (path) => readFileSync(path, "utf8");
const readRecord = (path) => JSON.parse(read(path));

// Commands (arguments after the record path):
//   record-vs-pin <compose/pds.yaml>
//   image-version <package.json>
//   container <name> <container-image> <image-id> [staged]
//   same-version <name>=<package.json> ...
// The entry check compares real paths so a symlinked or percent-encoded path
// cannot skip the checks and exit 0.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  const [command, recordPath, ...rest] = process.argv.slice(2);
  const record = readRecord(recordPath);
  if (command === "record-vs-pin") {
    assertRecordMatchesCompose(record, read(rest[0]));
  } else if (command === "image-version") {
    assertImageVersionMatchesRecord(record, read(rest[0]));
  } else if (command === "container") {
    const [name, containerImage, imageId, role] = rest;
    assertContainerUsesImage(record, {
      name,
      containerImage,
      imageId,
      staged: role === "staged",
    });
  } else if (command === "same-version") {
    const versions = Object.fromEntries(
      rest.map((pair) => {
        const split = pair.indexOf("=");
        return [
          pair.slice(0, split),
          libraryVersionFromPackage(read(pair.slice(split + 1))),
        ];
      }),
    );
    const version = assertSameLibraryVersion(versions);
    if (version !== record.atprotoPdsVersion) {
      throw new Error(
        `PDSes run ${version}, the record names ${record.atprotoPdsVersion}`,
      );
    }
  } else {
    throw new Error("usage: pds-release.mjs <command> <record> ...");
  }
}
