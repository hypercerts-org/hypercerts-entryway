import type { BrandTokens, TrustedBrandClientIds } from "./branding-types.js";

/** The neutral Certified palette, used when no trusted client is selected.
 * The sign-in values are ePDS's. End users see "Certified"; the id stays
 * `entryway` for `data-brand` and operator tooling. */
export const DEFAULT_BRAND: BrandTokens = {
  id: "entryway",
  name: "Certified",
  page: "#e8e8e8",
  surface: "#f8f8f8",
  text: "#1a130f",
  muted: "#6b6b6b",
  border: "#e5e5e5",
  accent: "#1a130f",
  accentText: "#f8f8f8",
  focus: "#1a130f",
};

// Tokens the trusted palettes share. They are not derived from the neutral
// palette, so changing it does not restyle a trusted client.
const TRUSTED_BASE = {
  surface: "#ffffff",
  border: "#c8d1cb",
  accentText: "#ffffff",
} as const;

const TRUSTED_BRANDS: Readonly<Record<"primary" | "secondary", BrandTokens>> = {
  primary: {
    ...TRUSTED_BASE,
    id: "hypercerts",
    name: "Hypercerts",
    page: "#f5f6fb",
    text: "#19233d",
    muted: "#59657b",
    accent: "#3757c8",
    focus: "#2844ac",
  },
  secondary: {
    ...TRUSTED_BASE,
    id: "hypercerts-secondary",
    name: "Hypercerts test client",
    page: "#f1f7f7",
    text: "#193333",
    muted: "#536969",
    accent: "#087e7e",
    focus: "#006767",
  },
};

export function resolveBrand(
  clientId: unknown,
  clients: TrustedBrandClientIds,
): BrandTokens {
  if (typeof clientId !== "string") return DEFAULT_BRAND;
  if (clientId === clients.primary) return TRUSTED_BRANDS.primary;
  if (clientId === clients.secondary) return TRUSTED_BRANDS.secondary;
  return DEFAULT_BRAND;
}
