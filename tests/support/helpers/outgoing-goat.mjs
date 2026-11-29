import { httpsOrigin } from "../../atmosphere/project-incoming-access.mjs";

const serviceDid = (origin) =>
  `did:web:${new URL(origin).host.replaceAll(":", "%3A")}`;

export function outgoingGoatSandbox(access, config, { project, mailpitUrl }) {
  if (
    !/^hypercerts-entryway-[a-z0-9_-]+$/.test(project ?? "") ||
    project !== access?.project ||
    access.schemaVersion !== 1 ||
    access.entrywayUrl !== httpsOrigin(config.issuer) ||
    access.plcUrl !== httpsOrigin(config.plcUrl) ||
    access.mailpitUrl !== httpsOrigin(mailpitUrl) ||
    access.destinationUrls?.length !== 2 ||
    config.pds?.length !== 2
  )
    throw new Error("Expected the owned sandbox access projection and config");
  // The projection is named for the incoming flow. Its standalone pds3 is
  // the destination in this direction; only pds1 and pds2 are managed.
  const independentDestination = { origin: httpsOrigin(access.sourceUrl) };
  independentDestination.did = serviceDid(independentDestination.origin);
  const managed = config.pds.map(({ id, did, url }, index) => {
    const origin = httpsOrigin(url);
    if (
      id !== `pds${index + 1}` ||
      origin !== access.destinationUrls[index] ||
      did !== serviceDid(origin)
    )
      throw new Error("Managed PDS did not match the sandbox configuration");
    return { origin, did };
  });
  if (
    new Set([
      ...managed.map(({ origin }) => origin),
      independentDestination.origin,
      access.entrywayUrl,
      access.plcUrl,
      access.mailpitUrl,
    ]).size !== 6
  )
    throw new Error("Expected distinct sandbox origins");
  return { independentDestination, managed };
}

export function managedSourceForDid(managed, document, did) {
  const endpoints = document?.service?.filter(
    ({ id }) => id === "#atproto_pds" || id === `${did}#atproto_pds`,
  );
  if (
    document?.id !== did ||
    endpoints?.length !== 1 ||
    endpoints[0].type !== "AtprotoPersonalDataServer"
  )
    throw new Error("Invalid public DID document for the managed account");
  const origin = httpsOrigin(endpoints[0].serviceEndpoint);
  const managedSource = managed.find(
    (candidate) => candidate.origin === origin,
  );
  if (!managedSource)
    throw new Error("DID does not point to an owned managed PDS");
  return managedSource;
}

// Only the pinned CLI's top-level error prefixes can produce a diagnostic.
// Error message, arguments, stdout, stderr and response data never escape.
const migrationStages = [
  ["failed connecting to new host", "destination-describe"],
  ["failed getting service auth token from old host", "source-service-auth"],
  ["failed creating new account", "destination-create"],
  ["new account DID not a match", "destination-create-did"],
  ["failed login to newly created account on new host", "destination-login"],
  ["failed exporting repo", "source-repo-export"],
  ["failed importing repo", "destination-repo-import"],
  ["failed fetching old preferences", "source-preferences-read"],
  ["failed importing preferences", "destination-preferences-write"],
  ["failed listing blobs", "source-blob-list"],
  ["failed checking account status", "destination-account-status"],
  ["failed fetching new credentials", "destination-recommended-credentials"],
  ["failed parsing PLC op", "destination-recommended-credentials"],
  ["failed requesting PLC operation signature", "source-plc-sign"],
  ["failed submitting PLC operation", "destination-plc-submit"],
  ["failed activating new host", "destination-activate"],
  ["failed deactivating old host", "source-deactivate"],
];

export function stockGoatFailure(error) {
  const exit =
    Number.isInteger(error?.code) && error.code > 0 && error.code <= 255
      ? error.code
      : "unavailable";
  const terminalErrors =
    typeof error?.stderr === "string"
      ? error.stderr.split(/\r?\n/).filter((line) => line.startsWith("error: "))
      : [];
  const stage =
    terminalErrors.length === 1
      ? migrationStages.find(([prefix]) =>
          terminalErrors[0].startsWith(`error: ${prefix}:`),
        )?.[1]
      : undefined;
  return { exit, stage: stage ?? "unclassified" };
}
