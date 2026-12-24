import { didDocForSession } from "../../plc/session-document.js";
import { normalizeClientIp } from "../../accounts/rate-limit.js";
export function mountEmailLoginXrpc({
  app,
  accounts,
  legacy,
  protocolOperations,
  authenticate,
  route,
}) {
  app.get("/xrpc/com.atproto.server.getSession", async (req, res, next) => {
    try {
      const a = await authenticate(req, "com.atproto.server.getSession");
      res.json({
        did: a.did,
        handle: a.handle,
        ...(!req.permissions ||
        req.permissions.allowsAccount({ attr: "email", action: "read" })
          ? { email: a.email, emailConfirmed: a.emailVerified !== false }
          : {}),
        active: a.status === "active",
        ...(a.status === "deactivated" ? { status: "deactivated" } : {}),
        didDoc: await didDocForSession(accounts.plcClient, a.did),
      });
    } catch (e) {
      next(e);
    }
  });
  route("post", "server.createSession", async (req) => {
    await protocolOperations.rateLimit(
      `login-ip:${normalizeClientIp(req.ip)}`,
      60,
    );
    return legacy.createSession(req.body);
  });
  route("post", "server.refreshSession", (req) =>
    legacy.refreshSession(req.headers.authorization),
  );
  route("post", "server.deleteSession", (req) =>
    legacy.deleteSession(req.headers.authorization),
  );
}
