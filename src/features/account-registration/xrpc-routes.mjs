import { HttpError } from "../../http/http-error.mjs";
import { emailAddress } from "../../accounts/input.mjs";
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
    await protocolOperations.rateLimit(`signup-ip:${req.ip}`, 30);
    return await protocolOperations.requestSignup(req.body);
  });
  route("post", "server.createAccount", async (req) => {
    await protocolOperations.rateLimit(`create-ip:${req.ip}`, 30);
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
  route("post", "server.createInviteCode", async (req) => {
    const caller = await adminCaller(
      req,
      "com.atproto.server.createInviteCode",
    );
    const { admin, authorizeHosts } = caller.actorFor(req.body.forAccount);
    return await protocolOperations.createInviteCode(req.body, {
      actor: admin,
      authorizeHosts,
      hostId: caller.hostId,
    });
  });
  authenticatedRoute("get", "temp.checkSignupQueue", (_req, a) => ({
    activated: a.status === "active",
    ...(a.status === "provisioning" ? { placeInQueue: 1 } : {}),
  }));
  route("post", "temp.requestPhoneVerification", async (req) => {
    await protocolOperations.rateLimit(`phone-ip:${req.ip}`, 30);
    return await protocolOperations.requestPhoneVerification(req.body);
  });
}
