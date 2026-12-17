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
  layout?: "oauth" | "standalone" | "settings" | "account";
  customCss?: string;
  favicons?: PageFavicons;
  brandColor?: string;
  themeColors?: PageThemeColors;
  colorScheme?: "light" | "dark";
}
