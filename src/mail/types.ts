export type MailPurpose = "sign-in" | "proof";

export interface MailMessage {
  recipient: string;
  purpose: string;
  subject: string;
  text: string;
  html: string;
  fromName?: string;
  /** Extra SMTP headers, none of which identifies the recipient. */
  headers?: Record<string, string>;
}

export interface MailError extends Error {
  readonly code: "MailDeliveryFailed" | "MailInputInvalid";
}

export interface OtpEmailBranding {
  /** A trusted client's name, for the sign-in code mail. */
  appName?: string;
  subject?: string;
  text?: string;
  html?: string;
  fromName?: string;
  isNewUser?: boolean;
}

export interface OtpMailRequest {
  email: string;
  otp: string;
  type: string;
  branding?: OtpEmailBranding;
}

export interface ProofMailRequest {
  email: string;
  token: string;
  purpose: string;
}
