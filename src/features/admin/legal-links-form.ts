import {
  PRIVACY_POLICY_URL,
  TERMS_OF_SERVICE_URL,
  isLegalUrl,
} from "../../accounts/legal-links.js";
import { HttpError } from "../../http/http-error.mjs";

export const LEGAL_LINKS_INVALID =
  "Enter https web addresses of at most 2048 characters, without spaces, a user name or a password, such as https://certified.app/terms";

export interface LegalLinkSettings {
  [TERMS_OF_SERVICE_URL]: string | null;
  [PRIVACY_POLICY_URL]: string | null;
}

/** A stored setting as the form shows it: the URL, or blank when unset or unusable. */
export function storedLegalLink(value: unknown): string {
  return isLegalUrl(value) ? value : "";
}

function legalLinksNotice(hasTerms: boolean, hasPrivacy: boolean): string {
  if (hasTerms && hasPrivacy)
    return "Updated the terms of service and privacy policy links.";
  if (hasTerms)
    return "Saved the terms of service link. Sign-in pages hide the terms line until both links are set.";
  if (hasPrivacy)
    return "Saved the privacy policy link. Sign-in pages hide the terms line until both links are set.";
  return "Removed the terms of service and privacy policy links.";
}

/**
 * Reads the Admin form with both links. A blank field removes its setting.
 * One link without the other is saved: sign-in pages then show neither, and
 * the notice says so.
 */
export function readLegalLinkForm(fields: Record<string, string>): {
  settings: LegalLinkSettings;
  notice: string;
} {
  const termsOfServiceUrl = fields[TERMS_OF_SERVICE_URL]?.trim() ?? "";
  const privacyPolicyUrl = fields[PRIVACY_POLICY_URL]?.trim() ?? "";
  if (
    (termsOfServiceUrl && !isLegalUrl(termsOfServiceUrl)) ||
    (privacyPolicyUrl && !isLegalUrl(privacyPolicyUrl))
  )
    throw new HttpError(400, "InvalidRequest", LEGAL_LINKS_INVALID);
  return {
    settings: {
      [TERMS_OF_SERVICE_URL]: termsOfServiceUrl || null,
      [PRIVACY_POLICY_URL]: privacyPolicyUrl || null,
    },
    notice: legalLinksNotice(
      Boolean(termsOfServiceUrl),
      Boolean(privacyPolicyUrl),
    ),
  };
}
