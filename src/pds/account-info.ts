import { isValidDatetime } from "@atproto/syntax";
import { z } from "zod";
import type { TakedownPds } from "./account-takedown.js";
import { registryXrpc } from "./client.mjs";
import {
  invalidAdminResponse,
  pinnedAdminTargetOf,
  pinnedReadFailure,
  rejectAdminCredentials,
  type PinnedAdminDependencies,
} from "./pinned-admin-read.js";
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

/** Reads accounts from their PDS in one request, for at most 100 DIDs. An
 * account that the PDS does not have is missing in the answer. */
export function createAccountInfoClient(
  deps: PinnedAdminDependencies,
): ReadAccountInfos {
  return async (pds, dids) => {
    const query = new URLSearchParams(dids.map((did) => ["dids", did]));
    let raw: unknown;
    try {
      const { internalUrl, authorization } = await pinnedAdminTargetOf(
        deps,
        pds,
      );
      raw = await registryXrpc(
        internalUrl,
        `${METHOD}?${query.toString()}`,
        undefined,
        authorization,
        deps.registryVerifier,
        deps.registryTransport ?? registryPdsFetch,
      );
    } catch (error) {
      throw pinnedReadFailure(error, METHOD);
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
