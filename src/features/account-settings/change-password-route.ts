import type { Express } from "express";

/** Password managers and 0.6.0 PDS hosts behind Entryway send users to
 * `/.well-known/change-password` (https://w3c.github.io/webappsec-change-password-url/).
 * A PDS with an Entryway configured redirects that path here, so Entryway
 * answers it with the existing password page. The page itself authenticates. */
export const accountPasswordPath = "/account/manage/password";

export function mountChangePasswordRoute({ app }: { app: Express }): void {
  app.get("/.well-known/change-password", (_req, res) => {
    res.redirect(accountPasswordPath);
  });
}
