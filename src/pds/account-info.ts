import { isValidDatetime } from "@atproto/syntax";
import { z } from "zod";
import { DomainError } from "../accounts/errors.js";
import type { createPdsPlacement } from "../database/drizzle/pds-placement.js";
import { HttpError } from "../http/http-error.mjs";
import type { TakedownPds } from "./account-takedown.js";
import { registryXrpc } from "./client.mjs";
import {
  adminReadFailure,
  invalidAdminResponse,
  rejectAdminCredentials,
  resolvePinnedAdminTarget,
} from "./pinned-admin-read.js";
import type { snapshotPdsRegistryVerifier } from "./registry-targets.mjs";
import { registryPdsFetch } from "./registry-transport.mjs";

const METHOD = "com.atproto.admin.getAccountInfos";

const datetime = z.string().refine(isValidDatetime);

const answerSchema = z.object({
  infos: z.array(
    z.object({
      did: z.string(),
      indexedAt: datetime,
      deactivatedAt: datetime.optional(),
      email: z.string().optional(),
      emailConfirmedAt: datetime.optional(),
    }),
  ),
});

/** What a PDS says of one of its accounts, and nothing else of its answer. */
export type PdsAccountInfo = z.infer<typeof answerSchema>["infos"][number];

export type ReadAccountInfos = (
  pds: TakedownPds,
  dids: readonly string[],
) => Promise<Map<string, PdsAccountInfo>>;

/** The failure of the whole read. No text of the PDS or the network is in it. */
function readFailure(error: unknown): unknown {
  if (error instanceof DomainError || error instanceof HttpError)
    return adminReadFailure(error, METHOD);
  return new DomainError(
    "UpstreamUnavailable",
    503,
    `The source PDS is unavailable for ${METHOD}`,
  );
}

/** Reads accounts from their PDS in one request, for at most 100 DIDs. An
 * account that the PDS does not have is missing in the answer. */
export function createAccountInfoClient(deps: {
  placement: ReturnType<typeof createPdsPlacement>;
  registryVerifier: ReturnType<typeof snapshotPdsRegistryVerifier>;
  registryTransport?: typeof registryPdsFetch | undefined;
}): ReadAccountInfos {
  return async (pds, dids) => {
    const query = new URLSearchParams(dids.map((did) => ["dids", did]));
    let raw: unknown;
    try {
      const { internalUrl, authorization } = await resolvePinnedAdminTarget({
        placement: deps.placement,
        registryVerifier: deps.registryVerifier,
        hostId: pds.id,
        revision: pds.revision,
        serviceDid: pds.did,
        publicUrl: pds.url,
        internalUrl: pds.internalUrl,
      });
      raw = await registryXrpc(
        internalUrl,
        `${METHOD}?${query.toString()}`,
        undefined,
        authorization,
        deps.registryVerifier,
        deps.registryTransport ?? registryPdsFetch,
      );
    } catch (error) {
      throw readFailure(error);
    }
    rejectAdminCredentials(raw, METHOD);
    const answer = answerSchema.safeParse(raw);
    if (!answer.success) throw invalidAdminResponse(METHOD);
    const asked = new Set(dids);
    return new Map(
      answer.data.infos
        .filter(({ did }) => asked.has(did))
        .map((info) => [info.did, info]),
    );
  };
}
