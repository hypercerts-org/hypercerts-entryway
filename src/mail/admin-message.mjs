import { fail } from "../accounts/input.mjs";
import { htmlToPlainText, looksLikeHtml } from "./html-text.js";

export async function createAdminMessage({ mail }) {
  const sendEmail = async (
    row,
    { content, subject = "Message from your account service", senderDid },
  ) => {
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
    const sent = await mail.sendAdmin({
      email: row.email,
      subject,
      text,
      ...(isHtml ? { html: content } : {}),
    });
    return { sent };
  };
  return { sendEmail };
}
