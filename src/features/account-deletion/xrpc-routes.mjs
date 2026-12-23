import { isValidDid } from "@atproto/syntax";
import { HttpError } from "../../http/http-error.mjs";

export function mountAccountDeletionXrpc({
  security,
  route,
  authenticatedRoute,
  admin,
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
    const actor = await admin(req, req.body.did);
    if (typeof req.body.did !== "string" || !isValidDid(req.body.did))
      throw new HttpError(400, "InvalidRequest", "Provide a valid DID");
    return await security.adminDeleteAccount(actor, { did: req.body.did });
  });
}
