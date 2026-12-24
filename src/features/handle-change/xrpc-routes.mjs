import { isValidDid } from "@atproto/syntax";
import { HttpError } from "../../http/http-error.mjs";
import { isTakenDown } from "../../accounts/takedown.js";

export function mountHandleChangeXrpc({
  app,
  accounts,
  security,
  authenticate,
  route,
  adminCaller,
}) {
  app.get(
    "/xrpc/com.atproto.identity.resolveHandle",
    async (req, res, next) => {
      try {
        const row = await accounts.storage.getByHandle(
          String(req.query.handle ?? "").toLowerCase(),
        );
        if (
          !row ||
          ["deleted", "provisioning", "departed"].includes(row.status) ||
          isTakenDown(row)
        )
          return next(new HttpError(400, "HandleNotFound", "Handle not found"));
        res.json({ did: row.did });
      } catch (error) {
        next(error);
      }
    },
  );
  app.post(
    "/xrpc/com.atproto.identity.updateHandle",
    async (req, res, next) => {
      try {
        const a = await authenticate(req, "com.atproto.identity.updateHandle");
        await accounts.updateHandle(a.did, req.body.handle);
        res.json({});
      } catch (e) {
        next(e);
      }
    },
  );
  route("post", "admin.updateAccountHandle", async (req) => {
    const caller = await adminCaller(
      req,
      "com.atproto.admin.updateAccountHandle",
    );
    const { did, handle } = caller.input;
    if (typeof did !== "string" || !isValidDid(did))
      throw new HttpError(400, "InvalidRequest", "Provide a valid DID");
    const actor = caller.actorFor(did);
    await caller.whileCallingPds(() =>
      accounts.updateHandle(did, handle, {
        admin: {
          actor: actor.admin,
          authorize: () =>
            security.authorizeAccount(actor, did, "admin-handle-change"),
        },
      }),
    );
  });
}
