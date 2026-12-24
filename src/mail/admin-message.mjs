import { randomUUID } from "node:crypto";
import { adminAuditEvent, changeCheckOf } from "../accounts/admin-audit.js";
import { fail } from "../accounts/input.mjs";
import { htmlToPlainText, looksLikeHtml } from "./html-text.js";

/** The account an operator's mail goes to. A deleted or departed one has none. */
export function mailRecipient(row) {
  if (!row || row.status === "deleted" || row.status === "departed")
    fail("AccountNotFound", "Recipient account not found", 404);
  return row;
}

function composeMessage(
  row,
  { content, subject = "Message from your account service", senderDid },
) {
  if (
    typeof content !== "string" ||
    !content ||
    content.length > 16_000 ||
    content.includes("\0") ||
    typeof senderDid !== "string"
  )
    fail("InvalidRequest", "Provide bounded email content and senderDid");
  if (
    typeof subject !== "string" ||
    !subject ||
    subject.length > 256 ||
    /[\r\n\0]/.test(subject)
  )
    fail("InvalidRequest", "Provide a bounded email subject");
  // Like the stock PDS, HTML content is the HTML part with a text copy.
  // Content without markup stays plain text, line breaks and all.
  const isHtml = looksLikeHtml(content);
  const text = isHtml ? htmlToPlainText(content) : content;
  if (!text.trim())
    fail("InvalidRequest", "Provide email content with readable text");
  return {
    email: row.email,
    subject,
    text,
    ...(isHtml ? { html: content } : {}),
  };
}

export async function createAdminMessage({ mail, db, config, accounts }) {
  const deliver = async (message) => ({ sent: await mail.sendAdmin(message) });
  const sendEmail = async (row, input) => deliver(composeMessage(row, input));
  /** An administrator's mail. The record is written before the send, so a crash
   * between the two leaves a record of mail that was not sent, never mail
   * without a record. A `senderDid` in `input`, even an undefined one, is
   * checked as the stock method checks it; without one the actor is the sender.
   * `scope` is the rest of the authority of a host-scoped actor. */
  const sendAdminEmail = async (actor, did, input, scope) => {
    const authorize = changeCheckOf({ ...scope, actor });
    const message = await db.transact(async () => {
      const found = await accounts.get(did);
      await authorize?.("admin-mail", did, found?.pdsId);
      const row = mailRecipient(found);
      const composed = composeMessage(row, {
        senderDid: actor.did ?? config.serviceDid,
        ...input,
      });
      await db.set(
        "security:events",
        randomUUID(),
        adminAuditEvent("admin-mail", row.did, actor),
      );
      return composed;
    });
    return await deliver(message);
  };
  return { sendEmail, sendAdminEmail };
}
