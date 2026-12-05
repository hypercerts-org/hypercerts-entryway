import { httpsOrigin } from "../../atmosphere/project-incoming-access.mjs";

const serviceDid = (origin) =>
  `did:web:${new URL(origin).host.replaceAll(":", "%3A")}`;

// `config` is the sandbox fixture view from readSandboxConfig(): the Entryway
// public config merged with { pds: hosts } from /fixture/hosts.json, which
// tests/support/configure.mjs writes as [{ id, url, internalUrl, did, ... }]
// for pds1 and pds2 with url = PDS1_URL/PDS2_URL, the cluster1/cluster2 route
// URLs of the stack definition, and did = did:web of that origin. The raw
// /config/config.json has no `pds` key and is rejected here.
export function outwardSandbox(access, config, { project, mailpitUrl }) {
  if (
    !/^hypercerts-entryway-[a-z0-9_-]+$/.test(project ?? "") ||
    project !== access?.project ||
    access.schemaVersion !== 1 ||
    access.entrywayUrl !== httpsOrigin(config.issuer) ||
    access.plcUrl !== httpsOrigin(config.plcUrl) ||
    access.mailpitUrl !== httpsOrigin(mailpitUrl) ||
    access.destinationUrls?.length !== 2 ||
    !Array.isArray(config.pds) ||
    config.pds.length !== 2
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
