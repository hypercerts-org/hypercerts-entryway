import { isValidDid } from "@atproto/syntax";
import { HttpError } from "../../http/http-error.mjs";

export function mountAccountDeletionXrpc({
  security,
  route,
  authenticatedRoute,
  adminCaller,
}) {
  authenticatedRoute(
    "post",
    "server.requestAccountDelete",
    async (req) => await security.requestAccountDelete(req.auth),
  );
  route("post", "server.deleteAccount", (req) =>
    security.deleteAccount(req.body),
  );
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
