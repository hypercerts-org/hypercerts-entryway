export function mountOauthAuthorizationXrpc({
  protocolOperations,
  route,
  entrywayRoute,
  admin,
}) {
  route(
    "get",
    "temp.dereferenceScope",
    async (req) => await protocolOperations.dereferenceScope(req.query.scope),
  );
  entrywayRoute("post", "admin.registerScopeReference", async (req) => {
    await admin(req);
    return await protocolOperations.registerScope(req.body.scope);
  });
}
