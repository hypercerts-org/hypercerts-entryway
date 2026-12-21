import { readFileSync } from "node:fs";
import type { Express } from "express";

const SVG = "image/svg+xml";
const WOFF2 = "font/woff2";

const hypercerts = (file: string, type: string) =>
  [`/hypercerts/${file}`, `#entryway-hypercerts/${file}`, type] as const;

const ASSETS = [
  ["/favicon.ico", "#entryway-favicon", SVG],
  ["/favicon.svg", "#entryway-favicon", SVG],
  ["/favicon-dark.svg", "#entryway-favicon-dark", SVG],
  hypercerts("logo.svg", SVG),
  hypercerts("logo-inverted.svg", SVG),
  hypercerts("favicon.svg", SVG),
  hypercerts("favicon-dark.svg", SVG),
  hypercerts("instrument-serif.woff2", WOFF2),
  hypercerts("hanken-grotesk.woff2", WOFF2),
] as const;

/** Serve the icons, logos and fonts the rendered pages ask for. Every app that
 * renders pages needs these, the registry bootstrap app included. */
export function mountBrandAssets(app: Express): void {
  for (const [path, specifier, type] of ASSETS) {
    const body = readFileSync(new URL(import.meta.resolve(specifier)));
    app.get(path, (_req, res) => {
      res.set("Cache-Control", "public, max-age=86400").type(type).send(body);
    });
  }
}
