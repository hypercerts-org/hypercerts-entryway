import { isValidDid } from "@atproto/syntax";
import { HttpError } from "../../http/http-error.mjs";
import { hostCheckOf } from "../../accounts/admin-audit.js";
import { queryText } from "../../accounts/account-query.js";
import { emailAddress } from "../../accounts/input.mjs";
import { normalizeClientIp } from "../../accounts/rate-limit.js";
import { registrationAccountForEmail } from "./create-account.js";
import { readHeldInviteCode, readInviteHost } from "./invites.mjs";

async function verifiedRegistrationOwner({
  accounts,
  normalized,
  prior,
  session,
  sessionMatches,
  emailProofVerified,
}) {
  const savedIntent = await accounts.pendingRegistration(normalized);
  const savedOwner = savedIntent?.registrationIdentity;
  if ((prior || savedIntent) && (!savedIntent || !savedOwner))
    throw new HttpError(
      403,
      "AccountMismatch",
      "This account setup has no verified registration owner and cannot be resumed by email match",
    );
  if (
    savedOwner &&
    (savedOwner.email !== normalized || savedOwner.kind !== "better-auth")
  )
    throw new HttpError(
      409,
      "RegistrationProvenanceInvalid",
      "The saved registration owner does not match this email",
    );
  if (savedOwner) {
    const verifiedOwner = await accounts.storage.isVerifiedUserEmail({
      userId: savedOwner.userId,
      email: normalized,
    });
    const sessionMatchesOwner =
      sessionMatches && session.userId === savedOwner.userId;
    if (!verifiedOwner || (!sessionMatchesOwner && !emailProofVerified))
      throw new HttpError(
        403,
        "AccountMismatch",
        "The saved registration owner can no longer be verified",
      );
  }
  return savedOwner;
}

function assertNewAccountRequest(body) {
  if (
    Object.hasOwn(body, "pdsId") &&
    (typeof body.pdsId !== "string" || !body.pdsId.trim())
  )
    throw new HttpError(400, "InvalidPds", "Unknown PDS");
  if (body.plcOp)
    throw new HttpError(
      400,
      "InvalidRequest",
      "A supplied PLC operation requires an authenticated existing DID migration",
    );
}

function assertPasswordLength(password) {
  if (
    password !== undefined &&
    (typeof password !== "string" ||
      password.length < 12 ||
      password.length > 256)
  )
    throw new HttpError(
      400,
      "InvalidPassword",
      "Password must contain 12 to 256 characters",
    );
}

async function verifySignupProofs({
  protocolOperations,
  body,
  normalized,
  emailProofVerified,
}) {
  const { verificationCode, verificationPhone } = body;
  if (emailProofVerified)
    await protocolOperations.verifySignup({
      email: normalized,
      token: verificationPhone ? body.emailVerificationCode : verificationCode,
    });
  if (verificationPhone)
    await protocolOperations.verifyPhone({
      phoneNumber: verificationPhone,
      token: verificationCode,
    });
}

function pdsSelectionFor(savedRegistration, requestedPdsId) {
  if (savedRegistration && savedRegistration.pdsSelection === undefined)
    return undefined;
  return requestedPdsId === undefined ? "implicit" : "explicit";
}

const invalid = (message) => new HttpError(400, "InvalidRequest", message);

/** Refuses a field that the method does not have. Ignored, it would let the
 * request do more than was asked, as a `hostId` meant to limit it. */
function assertOnlyFields(body, fields) {
  if (!Object.keys(body).every((field) => fields.includes(field)))
    throw invalid(`Provide only ${fields.join(", ")}`);
}

const isTextList = (value) =>
  value === undefined ||
  (Array.isArray(value) && value.every((item) => typeof item === "string"));

/** The stock administrator methods for invite codes. The PDS refuses them
 * behind an Entryway, which owns the codes. */
function mountInviteAdministration({
  db,
  protocolOperations,
  route,
  adminCaller,
}) {
  route("post", "server.createInviteCode", async (req) => {
    const caller = await adminCaller(
      req,
      "com.atproto.server.createInviteCode",
    );
    // Any other field is ignored, as the stock method does.
    if (caller.input?.hostId !== undefined)
      throw invalid(
        "This method binds no code to a hostId; use org.hypercerts.entryway.admin.createInviteCodes",
      );
    return await protocolOperations.createInviteCode(caller.input, {
      ...caller.authority,
      assertOwnerHost: caller.assertHost,
      hostId: caller.hostId,
    });
  });
  route("post", "server.createInviteCodes", async (req) => {
    const caller = await adminCaller(
      req,
      "com.atproto.server.createInviteCodes",
    );
    assertOnlyFields(caller.input, ["codeCount", "useCount", "forAccounts"]);
    const { codeCount, useCount, forAccounts } = caller.input;
    if (!isTextList(forAccounts))
      throw invalid("Provide forAccounts as a list of DIDs");
    return await protocolOperations.createInviteCodes({
      codeCount,
      useCount,
      forAccounts,
      hostId: caller.hostId,
      ...caller.authority,
      assertOwnerHost: caller.assertHost,
    });
  });
  route("get", "admin.getInviteCodes", async (req) => {
    const { hostIds, input } = await adminCaller(
      req,
      "com.atproto.admin.getInviteCodes",
    );
    const limit = queryText(input, "limit");
    return await protocolOperations.getInviteCodes({
      hostIds,
      sort: queryText(input, "sort"),
      cursor: queryText(input, "cursor"),
      // Anything but plain digits is out of the bounds of the list.
      limit:
        limit === undefined || /^\d{1,3}$/.test(limit)
          ? limit && Number(limit)
          : 0,
    });
  });
  route("post", "admin.disableInviteCodes", async (req) => {
    const caller = await adminCaller(
      req,
      "com.atproto.admin.disableInviteCodes",
    );
    assertOnlyFields(caller.input, ["codes", "accounts"]);
    const { codes, accounts } = caller.input;
    if (!isTextList(codes) || !isTextList(accounts))
      throw invalid("Provide codes and accounts as lists of text");
    const { authority } = caller;
    const currentHostIds = hostCheckOf(authority, "currentHostIds", "pds");
    return await db.transact(async () =>
      protocolOperations.disableInviteCodes({
        codes,
        accounts,
        actor: authority.actor,
        hostIds: await currentHostIds?.(),
      }),
    );
  });
  for (const [name, disabled] of [
    ["disableAccountInvites", true],
    ["enableAccountInvites", false],
  ])
    route("post", `admin.${name}`, async (req) => {
      const caller = await adminCaller(req, `com.atproto.admin.${name}`);
      const { account: did, note } = caller.input;
      if (
        typeof did !== "string" ||
        !isValidDid(did) ||
        (note !== undefined && typeof note !== "string")
      )
        throw invalid("Provide the DID of an account and optionally a note");
      return await protocolOperations.setAccountInvitesDisabled({
        did,
        disabled,
        note,
        ...caller.authority,
      });
    });
}

export function mountAccountRegistrationXrpc({
  db,
  accounts,
  oauth,
  legacy,
  protocolOperations,
  migration,
  route,
  entrywayRoute,
  authenticatedRoute,
  migrationPrincipal,
  adminCaller,
}) {
  entrywayRoute("post", "signup.requestCode", async (req) => {
    await protocolOperations.rateLimit(
      `signup-ip:${normalizeClientIp(req.ip)}`,
      30,
    );
    return await protocolOperations.requestSignup(req.body);
  });
  route("post", "server.createAccount", async (req) => {
    await protocolOperations.rateLimit(
      `create-ip:${normalizeClientIp(req.ip)}`,
      30,
    );
    if (req.body.did) {
      const result = await migration.importAccount(
        await migrationPrincipal(req),
        req.body,
      );
      return {
        ...(await legacy.createAccountSession(result.did)),
        migration: result,
      };
    }
    const {
      email,
      handle,
      pdsId: requestedPdsId,
      password,
      recoveryKey,
      inviteCode,
    } = req.body;
    assertNewAccountRequest(req.body);
    const normalized = emailAddress(email);
    const session = await oauth.requireSession(req);
    assertPasswordLength(password);
    const sessionMatches =
      session?.emailVerified && session.email.toLowerCase() === normalized;
    const emailProofVerified = !sessionMatches;
    await verifySignupProofs({
      protocolOperations,
      body: req.body,
      normalized,
      emailProofVerified,
    });
    const prior = await registrationAccountForEmail(
      accounts.storage,
      normalized,
    );
    if (prior && prior.status !== "provisioning")
      throw new HttpError(
        409,
        "AccountExists",
        "This email already has an account",
      );
    const savedOwner = await verifiedRegistrationOwner({
      accounts,
      normalized,
      prior,
      session,
      sessionMatches,
      emailProofVerified,
    });
    const userId =
      savedOwner?.userId ??
      (sessionMatches
        ? session.userId
        : await accounts.storage.ensureVerifiedEmailUser(normalized));
    const registrationIdentity = {
      kind: "better-auth",
      userId,
      email: normalized,
    };
    const savedRegistration = await accounts.pendingRegistration(normalized);
    const pdsSelection = pdsSelectionFor(savedRegistration, requestedPdsId);
    const pdsId =
      requestedPdsId ??
      savedRegistration?.pdsId ??
      (await readInviteHost(
        db,
        inviteCode || (await readHeldInviteCode(db, normalized)),
      )) ??
      (await accounts.selectRegistrationPds());
    if (!pdsId)
      throw new HttpError(
        409,
        "PdsLifecycleIneligible",
        "No PDS is available for a new account",
      );
    const account = await accounts.create({
      email: normalized,
      handle,
      pdsId,
      pdsSelection,
      recoveryKey,
      inviteCode,
      registrationIdentity,
    });
    if (password) await legacy.setPassword(account.did, password);
    await protocolOperations.completeInvite(account);
    return await legacy.createAccountSession(account.did);
  });
  authenticatedRoute(
    "get",
    "server.getAccountInviteCodes",
    async (req, a) =>
      await protocolOperations.getAccountInviteCodes(a, {
        includeUsed: req.query.includeUsed !== "false",
      }),
  );
  mountInviteAdministration({ db, protocolOperations, route, adminCaller });
  authenticatedRoute("get", "temp.checkSignupQueue", (_req, a) => ({
    activated: a.status === "active",
    ...(a.status === "provisioning" ? { placeInQueue: 1 } : {}),
  }));
  route("post", "temp.requestPhoneVerification", async (req) => {
    await protocolOperations.rateLimit(
      `phone-ip:${normalizeClientIp(req.ip)}`,
      30,
    );
    return await protocolOperations.requestPhoneVerification(req.body);
  });
}
