import { HttpError } from "./http-error.mjs";

export function mountHttpXrpc({
  app,
  config,
  accounts,
  reconcile,
  admin,
  entrywayRoute,
}) {
  app.get("/xrpc/com.atproto.server.describeServer", (_req, res) =>
    res.json({
      did: config.serviceDid,
      availableUserDomains: config.handleDomains,
      inviteCodeRequired: Boolean(config.inviteCodeRequired),
      links: {
        privacyPolicy: `${config.issuer}/`,
        termsOfService: `${config.issuer}/`,
      },
    }),
  );
  entrywayRoute("post", "admin.reconcile", async (req) => {
    await admin(req);
    if (req.body.did === undefined) return { results: await reconcile() };
    if (
      typeof req.body.did !== "string" ||
      !/^did:plc:[a-z2-7]{24}$/.test(req.body.did)
    )
      throw new HttpError(
        400,
        "InvalidRequest",
        "Expected a valid did:plc identifier",
      );
    return { observation: await accounts.observeDeparture(req.body.did) };
  });
}
