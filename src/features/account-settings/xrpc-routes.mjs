import { HttpError } from "../../http/http-error.mjs";

export function mountAccountSettingsXrpc({
  accounts,
  security,
  protocolOperations,
  route,
  authenticatedRoute,
  adminCaller,
  accountInfo,
  config,
}) {
  authenticatedRoute(
    "post",
    "server.requestEmailConfirmation",
    async (req) => await security.requestEmailConfirmation(req.auth),
  );
  authenticatedRoute(
    "post",
    "server.confirmEmail",
    async (req) => await security.confirmEmail(req.auth, req.body),
  );
  authenticatedRoute("post", "server.requestEmailUpdate", (req) =>
    security.requestEmailUpdate(req.auth),
  );
  authenticatedRoute(
    "post",
    "server.updateEmail",
    async (req) => await security.updateEmail(req.auth, req.body),
  );
  for (const [name, status] of [
    ["activateAccount", "active"],
    ["deactivateAccount", "deactivated"],
  ])
    authenticatedRoute("post", `server.${name}`, async (req, a) => {
      // A token never schedules a deletion. The user chooses the date in
      // account settings and confirms it with a code sent by email.
      if (status === "deactivated" && req.body?.deleteAfter !== undefined)
        throw new HttpError(
          400,
          "InvalidRequest",
          `Deletion is scheduled in account settings, with a code sent by email. Sign in at ${new URL("/account", config.issuer).href} and open Account, then "Account status and deletion". To deactivate only, leave out deleteAfter`,
        );
      const retainedKey = req.auth?.retainedSource;
      await accounts.setStatus(a.did, status, {
        // Authentication accepted the former key; the DID may have moved
        // again, e.g. back to a managed host, before the write. As at
        // authentication, a failed lookup refuses the token.
        ...(retainedKey
          ? {
              confirm: async () =>
                (await accounts
                  .retainedSourceSigningKey(a.did)
                  .catch(() => null)) === retainedKey,
            }
          : {}),
      });
      // A token belongs to one DID and proves no mailbox, while the browser
      // sign-in can cover other accounts of the person, also on other hosts.
      if (status === "deactivated")
        await security.revokeAccount(a.did, { preserveBrowserSessions: true });
      return {};
    });
  authenticatedRoute("get", "server.checkAccountStatus", (_req, a) =>
    protocolOperations.checkAccountStatus(a),
  );
  route("post", "admin.updateAccountEmail", async (req) => {
    const caller = await adminCaller(
      req,
      "com.atproto.admin.updateAccountEmail",
    );
    const account = await accounts.get(caller.input.account);
    caller.assertHost(account?.pdsId);
    if (!account)
      throw new HttpError(404, "AccountNotFound", "Account not found");
    const { did } = account;
    return security.adminUpdateEmail(caller.actorFor(did), {
      did,
      email: caller.input.email,
    });
  });
  route("post", "admin.updateAccountPassword", async (req) => {
    const caller = await adminCaller(
      req,
      "com.atproto.admin.updateAccountPassword",
    );
    const { did, password } = caller.input;
    return security.adminUpdatePassword(caller.actorFor(did), {
      did,
      password,
    });
  });
  route("get", "admin.getAccountInfo", async (req) => {
    const caller = await adminCaller(req, "com.atproto.admin.getAccountInfo");
    return caller.whileCallingPds(() =>
      accountInfo.readOne(caller.input.did, caller),
    );
  });
  route("get", "admin.getAccountInfos", async (req) => {
    const caller = await adminCaller(req, "com.atproto.admin.getAccountInfos");
    // Not `req.query`, which makes an object of a long list.
    const { searchParams } = new URL(req.originalUrl, config.issuer);
    return {
      infos: await caller.whileCallingPds(() =>
        accountInfo.readMany(searchParams.getAll("dids"), caller),
      ),
    };
  });
  route("get", "admin.searchAccounts", async (req) => {
    const caller = await adminCaller(req, "com.atproto.admin.searchAccounts");
    return caller.whileCallingPds(() =>
      accountInfo.search(caller.input, caller),
    );
  });
}
