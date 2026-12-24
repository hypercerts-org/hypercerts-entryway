import { HttpError } from "../http/http-error.mjs";
import { schemeCredential } from "../http/authorization-scheme.js";
import { mailRecipient } from "./admin-message.mjs";

export function mountMailXrpc({
  protocolOperations,
  authenticate,
  route,
  adminCaller,
}) {
  route("post", "admin.sendEmail", async (req) => {
    const { recipientDid, subject, content, senderDid } = req.body;
    if (schemeCredential(req.headers.authorization, "Basic") !== undefined) {
      const caller = await adminCaller(req, "com.atproto.admin.sendEmail");
      const { actor, ...scope } = caller.authority;
      return await protocolOperations.sendAdminEmail(
        actor,
        recipientDid,
        { subject, content, senderDid },
        scope,
      );
    }
    const recipient = await authenticate(req, "com.atproto.admin.sendEmail");
    if (!req.auth.service || recipient.did !== recipientDid)
      throw new HttpError(
        403,
        "Forbidden",
        "Expected recipient-bound PDS service authorization",
      );
    return await protocolOperations.sendEmail(
      mailRecipient(recipient),
      req.body,
    );
  });
}
