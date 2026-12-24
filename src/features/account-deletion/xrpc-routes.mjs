import { isValidDid } from "@atproto/syntax";
import { HttpError } from "../../http/http-error.mjs";
import { normalizeClientIp } from "../../accounts/rate-limit.js";

export function mountAccountDeletionXrpc({
  security,
  protocolOperations,
  route,
  authenticatedRoute,
  adminCaller,
}) {
  authenticatedRoute(
    "post",
    "server.requestAccountDelete",
    async (req) => await security.requestAccountDelete(req.auth),
  );
  route("post", "server.deleteAccount", async (req) => {
    if (protocolOperations?.rateLimit)
      await protocolOperations.rateLimit(
        `delete-ip:${normalizeClientIp(req.ip)}`,
        30,
      );
    return await security.deleteAccount(req.body);
  });
  route("post", "admin.deleteAccount", async (req) => {
    const caller = await adminCaller(req, "com.atproto.admin.deleteAccount");
    const { did } = caller.input;
    if (typeof did !== "string" || !isValidDid(did))
      throw new HttpError(400, "InvalidRequest", "Provide a valid DID");
    return await caller.whileCallingPds(() =>
      security.adminDeleteAccount(caller.actorFor(did), { did }),
    );
  });
}
