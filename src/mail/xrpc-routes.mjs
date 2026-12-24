import { HttpError } from "../http/http-error.mjs";
import { schemeCredential } from "../http/authorization-scheme.js";
import { mailRecipient } from "./admin-message.mjs";

export function mountMailXrpc({
  protocolOperations,
  authenticate,
  route,
  admin,
}) {
  route("post", "admin.sendEmail", async (req) => {
    const { recipientDid, subject, content, senderDid } = req.body;
    if (schemeCredential(req.headers.authorization, "Basic") !== undefined) {
      const actor = await admin(req, recipientDid);
      return await protocolOperations.sendAdminEmail(
        actor.admin,
        recipientDid,
        { subject, content, senderDid },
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
