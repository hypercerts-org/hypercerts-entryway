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
}
