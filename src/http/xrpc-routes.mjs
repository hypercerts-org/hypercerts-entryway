import { HttpError } from "./http-error.mjs";

export function mountHttpXrpc({ app, config, accounts, reconcile, admin }) {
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
  app.post("/admin/reconcile", async (req, res, next) => {
    try {
      await admin(req, undefined, true);
      if (req.body?.did !== undefined) {
        if (
          typeof req.body.did !== "string" ||
          !/^did:plc:[a-z2-7]{24}$/.test(req.body.did)
        )
          throw new HttpError(
            400,
            "InvalidRequest",
            "Expected a valid did:plc identifier",
          );
        res.json(await accounts.observeDeparture(req.body.did));
        return;
      }
      res.json(await reconcile());
    } catch (e) {
      next(e);
    }
  });
}
