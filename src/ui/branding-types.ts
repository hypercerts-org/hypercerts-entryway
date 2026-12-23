export type BrandId = "entryway" | "hypercerts" | "hypercerts-secondary";

export interface BrandTokens {
  id: BrandId;
  name: string;
  page: string;
  surface: string;
  text: string;
  muted: string;
  border: string;
  accent: string;
  accentText: string;
  focus: string;
}

export interface TrustedBrandClientIds {
  primary: string;
  secondary: string;
}

export interface PageFavicons {
  light: string;
  dark?: string;
  origin?: string;
}

export interface PageThemeColors {
  light?: string;
  dark?: string;
}

export interface PagePolicy {
  formOrigin?: string;
  scriptNonce?: string;
  /** Lets the page's script request this origin (connect-src 'self'). */
  connectSelf?: boolean;
  layout?: "oauth" | "standalone" | "settings" | "account";
  /**
   * Hypercerts identity for admin and signed-in account screens. The "settings"
   * and "account" layouts always use it; a signed-in "standalone" page asks.
   */
  theme?: "hypercerts";
  customCss?: string;
  favicons?: PageFavicons;
  brandColor?: string;
  themeColors?: PageThemeColors;
  colorScheme?: "light" | "dark";
  /**
   * False leaves out the script that shows a pressed button as busy. For a
   * page that submits itself, so it ships only its own script.
   */
  submitFeedback?: false;
  /**
   * Which sign-in screen the page is: `sign-in` (email form, code form),
   * `handle` (choose a handle) or `authorize` (the account chooser and
   * consent). Only the sign-in shell reads it; other layouts ignore it.
   */
  screen?: "sign-in" | "handle" | "authorize";
  /**
   * A trusted client's logo for the top of the card. The renderer keeps it
   * only when `url` is https without credentials and its origin is a strict
   * CSP source, which it then adds to `img-src`; otherwise the Certified
   * brandmark shows.
   */
  logo?: PageLogo;
  /**
   * The deployment's terms of service and privacy policy. The line shows
   * only when both are https URLs.
   */
  terms?: PageTerms;
}

export interface PageLogo {
  url: string;
  alt: string;
}

export interface PageTerms {
  termsOfServiceUrl: string;
  privacyPolicyUrl: string;
}
