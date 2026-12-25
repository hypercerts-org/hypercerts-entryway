import { normalizeClientIp } from "../../accounts/rate-limit.js";

export function mountAccountRecoveryXrpc({
  security,
  protocolOperations,
  route,
}) {
  route("post", "server.requestPasswordReset", async (req) => {
    await protocolOperations.rateLimit(
      `reset-ip:${normalizeClientIp(req.ip)}`,
      30,
    );
    return await security.requestPasswordReset(req.body);
  });
  route("post", "server.resetPassword", async (req) => {
    await protocolOperations.rateLimit(
      `recover-verify-ip:${normalizeClientIp(req.ip)}`,
      60,
    );
    return await security.resetPassword(req.body);
  });
}
