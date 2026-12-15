// Contributors: render the ingress's "service unavailable" page with the
// application's own renderer. Run after `npm run build`; `--check` fails when
// the committed page, the Caddyfile's policy header or its status URL drift.
import { readFile, writeFile } from "node:fs/promises";
import { renderExperiencePage } from "../dist/src/ui/experience.js";

const statusUrl = "https://certified.instatus.com";
const title = "Service unavailable";
const sentence = "The service is currently unavailable.";
const linkText = "Service status";

const pagePath = "ingress/unavailable.html";
const caddyfilePath = "ingress/Caddyfile";
const check = process.argv.includes("--check");

const { html, contentSecurityPolicy } = renderExperiencePage({
  title,
  body: `<p>${sentence}</p><p><a href="${statusUrl}">${linkText}</a></p>`,
  policy: { layout: "standalone" },
});
const page = `${html}\n`;

if (check) {
  if (page !== (await readFile(pagePath, "utf8")))
    throw Error("IngressPageMismatch:page");
  const caddyfile = await readFile(caddyfilePath, "utf8");
  if (!caddyfile.includes(contentSecurityPolicy))
    throw Error("IngressPageMismatch:policy");
  if (!caddyfile.includes(statusUrl))
    throw Error("IngressPageMismatch:status-url");
} else await writeFile(pagePath, page);
