import { InvalidRequestError } from "@atproto/oauth-provider/errors";
import { rateLimit } from "express-rate-limit";
import { HttpError } from "../../http/http-error.mjs";
import {
  createRateLimit,
  normalizeClientIp,
} from "../../accounts/rate-limit.js";
import { matchesFlowHints } from "../../accounts/rules.js";
import { creationFailure } from "./auto-provision.mjs";
import { registrationAccountForEmail } from "./create-account.js";
import { readInviteHost } from "./invites.mjs";
import {
  HANDLE_GENERATION_FAILED_MESSAGE,
  assignHandle,
  effectiveHandleMode,
  generateAvailableHandle,
  isHandleGenerationFailure,
  submittedHandleDomain,
} from "./handle-selection.mjs";

// A handle taken between assigning and creating is replaced this many times.
const ASSIGNED_HANDLE_ATTEMPTS = 3;
async function registrationInput({
  db,
  existing,
  savedIntent,
  email,
  body,
  accounts,
  registrationIdentity,
  handleDomain,
  assignedHandle,
}) {
  if (existing)
    return {
      email: existing.email,
      handle: existing.handle,
      pdsId: existing.pdsId,
      ...(savedIntent?.pdsSelection
        ? { pdsSelection: savedIntent.pdsSelection }
        : {}),
      recoveryKey: existing.recoveryKey,
      inviteCode:
        (await db.get("entryway:invite-reservations", existing.email))?.code ??
        body.inviteCode,
      registrationIdentity,
    };
  return {
    email,
    recoveryKey: savedIntent?.recoveryKey ?? undefined,
    handle: savedIntent?.handle
      ? String(savedIntent.handle).trim().toLowerCase()
      : (assignedHandle ?? withHandleDomain(body.handle, handleDomain)),
    // The browser form never chooses a server: a submitted `pdsId` is ignored.
    // A code that an administrator bound to a host does.
    pdsId: String(
      savedIntent?.pdsId ??
        (await readInviteHost(db, body.inviteCode)) ??
        (await accounts.selectRegistrationPds()) ??
        "",
    ),
    ...(savedIntent
      ? savedIntent.pdsSelection && {
          pdsSelection: savedIntent.pdsSelection,
        }
      : { pdsSelection: "implicit" }),
    inviteCode: body.inviteCode,
    registrationIdentity,
  };
}

// The signup form shows the hosted domain as a fixed suffix, so a bare name
// (no dot) gets that domain; a full handle is kept as typed.
function withHandleDomain(value, handleDomain) {
  const handle = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!handle || handle.includes(".") || !handleDomain) return handle;
  return `${handle}.${handleDomain.replace(/^\./, "")}`;
}

function matchesRegistrationOwner(owner, session, email) {
  return (
    owner?.kind === "better-auth" &&
    owner.userId === session.userId &&
    owner.email === email
  );
}

function assertRegistrationAcquirable(existing, savedIntent, ownerMatches) {
  if (existing && existing.status !== "provisioning")
    throw new HttpError(
      409,
      "AccountUnavailable",
      "This account cannot be registered again",
    );
  if (savedIntent && !ownerMatches)
    throw new HttpError(
      403,
      "AccountMismatch",
      "This saved registration belongs to a different verified identity",
    );
  if (existing && (!savedIntent || !ownerMatches))
    throw new HttpError(
      403,
      "AccountMismatch",
      "This account setup cannot be acquired through email sign-in",
    );
}

// A handle query is a name or a handle: letters, digits, hyphens and dots only.
// Whether it is a usable handle is for the account rules to say.
const HANDLE_QUERY = /^[a-z0-9.-]{1,253}$/;

export function mountSignupRoutes({
  app,
  db,
  config,
  accounts,
  accountAccess,
  authentication,
  flows,
  signupForm,
  authenticated,
  defaultHandleMode,
}) {
  const { getFlow, pageForFlow, guarded, form, loadBrowser, readFlow } = flows;
  // The signup form after no free handle could be found; it offers a retry.
  const retryPage = async (res, flow, browser, status) => {
    const { title, body, policy } = await signupForm(flow, browser, {
      error: HANDLE_GENERATION_FAILED_MESSAGE,
      unassigned: true,
    });
    return pageForFlow(res, title, body, flow, status, policy);
  };
  // Both routes answer a question a script asks while the user types, and each
  // answer is a lookup in the account table, so they are limited per client.
  const handleLookupLimit = rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) =>
      res
        .status(429)
        .set("Cache-Control", "no-store")
        .json({ error: "RateLimitExceeded" }),
  });
  // The flow of a browser that has verified the email it is signing up with.
  const assertVerifiedSignup = async (req, flow) => {
    if (!flow.authEmail)
      throw new InvalidRequestError(
        "Verify your email before choosing a handle",
      );
    const session = await authentication.requireSession(req);
    if (
      session?.email.toLowerCase() !== flow.authEmail ||
      !session.emailVerified
    )
      throw new InvalidRequestError("Sign-in session expired");
  };
  app.get("/auth/check-handle", handleLookupLimit, async (req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    let flow;
    try {
      const browser = await loadBrowser(req, res);
      if (typeof req.query?.flow !== "string")
        throw new InvalidRequestError("A sign-in flow is required");
      flow = await readFlow(req.query.flow, browser);
      await assertVerifiedSignup(req, flow);
    } catch (error) {
      if (error instanceof InvalidRequestError || error?.status === 410)
        return res
          .status(error.status === 410 ? 410 : 403)
          .json({ error: "InvalidFlow" });
      return next(error);
    }
    // Nobody types a handle in `random` mode, so there is nothing to look up.
    if (
      (await effectiveHandleMode({
        flow,
        config,
        accounts,
        defaultHandleMode,
      })) === "random"
    )
      return res.status(403).json({ error: "HandleChoiceNotOffered" });
    const handle =
      typeof req.query.handle === "string"
        ? req.query.handle.trim().toLowerCase()
        : "";
    if (!HANDLE_QUERY.test(handle))
      return res.status(400).json({ error: "InvalidHandle" });
    const domain = await submittedHandleDomain({
      submitted: req.query.domain,
      config,
      accounts,
    });
    if (domain === null)
      return res.json({ available: false, reason: "invalid" });
    try {
      await accounts.validateHandle(withHandleDomain(handle, domain));
      return res.json({ available: true });
    } catch (error) {
      // Taken, claimed and reserved handles all answer the same way, so the
      // reply says nothing about whose account holds one.
      if (error?.error === "HandleNotAvailable")
        return res.json({ available: false, reason: "unavailable" });
      if (
        error?.error === "InvalidHandle" ||
        error?.error === "UnsupportedDomain"
      )
        return res.json({ available: false, reason: "invalid" });
      return next(error);
    }
  });
  // The fallback for the "Generate random handle" button when the page's script
  // did not run: the form comes back with a free random handle filled in.
  app.post(
    "/auth/generate-handle",
    handleLookupLimit,
    form,
    guarded(async (req, res) => {
      const { flow, browser } = await getFlow(req, res);
      await assertVerifiedSignup(req, flow);
      if (
        (await effectiveHandleMode({
          flow,
          config,
          accounts,
          defaultHandleMode,
        })) !== "picker-with-random"
      )
        throw new InvalidRequestError(
          "Random handles are not offered for this sign-in",
        );
      let generated;
      try {
        generated = (await generateAvailableHandle({ accounts, config })).label;
      } catch (error) {
        if (!isHandleGenerationFailure(error)) throw error;
        return await retryPage(res, flow, browser, error.status);
      }
      const { title, body, policy } = await signupForm(flow, browser, {
        handle: generated,
      });
      return await pageForFlow(res, title, body, flow, 200, policy);
    }),
  );
  const BROWSER_CREATE_IP_LIMIT = 150;
  const createIpRateLimit = createRateLimit(db);
  app.post(
    "/auth/account",
    form,
    guarded(async (req, res) => {
      const { flow, browser } = await getFlow(req, res);
      if (typeof db?.set === "function")
        await createIpRateLimit(
          `browser-create-ip:${normalizeClientIp(req.ip)}`,
          BROWSER_CREATE_IP_LIMIT,
        );
      if (!flow.authEmail)
        throw new InvalidRequestError(
          "Verify your email before creating an account",
        );
      const session = await authentication.requireSession(req);
      if (
        session?.email.toLowerCase() !== flow.authEmail ||
        !session.emailVerified
      )
        throw new InvalidRequestError("Sign-in session expired");
      const email = session.email.toLowerCase();
      const identity = {
        kind: "better-auth",
        userId: session.userId,
        email,
        emailVerified: true,
      };
      const existing = await registrationAccountForEmail(
        accounts.storage,
        flow.authEmail,
      );
      const savedIntent = await accounts.pendingRegistration(flow.authEmail);
      const savedOwner = savedIntent?.registrationIdentity;
      const ownerMatches = matchesRegistrationOwner(savedOwner, session, email);
      if (existing?.status === "active") {
        const row = await accountAccess.requireBoundAccount(
          identity,
          existing.did,
        );
        return await authenticated(req, res, flow, browser, row, { identity });
      }
      assertRegistrationAcquirable(existing, savedIntent, ownerMatches);
      const registrationIdentity = savedOwner ?? identity;
      // In `random` mode the user never chooses a handle: a new account gets
      // the one stored on the flow, whatever the form submitted. A saved setup
      // keeps its own handle.
      let assignedHandle;
      const assignment = { db, flows, accounts, config, flow, browser };
      if (
        !existing &&
        !savedIntent &&
        (await effectiveHandleMode({
          flow,
          config,
          accounts,
          defaultHandleMode,
        })) === "random"
      ) {
        try {
          assignedHandle = await assignHandle(assignment);
        } catch (error) {
          if (!isHandleGenerationFailure(error)) throw error;
          return await retryPage(res, flow, browser, error.status);
        }
      }
      const handleDomain = await submittedHandleDomain({
        submitted: req.body.handleDomain,
        config,
        accounts,
      });
      // The page being submitted showed a domain that is no longer hosted.
      if (
        handleDomain === null &&
        !existing &&
        !savedIntent &&
        !assignedHandle
      ) {
        const { title, body, policy } = await signupForm(flow, browser, {
          error: "The handle domain changed. Check the handle and try again.",
        });
        return pageForFlow(res, title, body, flow, 409, policy);
      }
      const input = await registrationInput({
        db,
        existing,
        savedIntent,
        email: flow.authEmail,
        body: req.body,
        accounts,
        registrationIdentity,
        handleDomain,
        assignedHandle,
      });
      if (!input.pdsId) {
        // The form itself says that no data server is available.
        const { title, body, policy } = await signupForm(flow, browser);
        return pageForFlow(res, title, body, flow, 409, policy);
      }
      // A signup started for a requested DID or handle may only create that account.
      if (!matchesFlowHints({ did: existing?.did, handle: input.handle }, flow))
        throw new HttpError(
          403,
          "AccountMismatch",
          "This sign-in can only create the account requested by the application",
        );
      let row;
      for (let attempt = 1; !row; attempt += 1) {
        try {
          row = await accounts.create(input);
        } catch (error) {
          // The domain list changed after the page showed this handle: it is
          // replaced, and the form shows the replacement before anything is
          // created under it.
          if (
            assignedHandle &&
            (error?.error === "InvalidHandle" ||
              error?.error === "UnsupportedDomain")
          ) {
            try {
              await assignHandle({ ...assignment, replacing: assignedHandle });
            } catch (failure) {
              if (!isHandleGenerationFailure(failure)) throw failure;
              return await retryPage(res, flow, browser, failure.status);
            }
          } else if (
            assignedHandle &&
            error?.error === "HandleNotAvailable" &&
            attempt < ASSIGNED_HANDLE_ATTEMPTS
          ) {
            try {
              assignedHandle = await assignHandle({
                ...assignment,
                replacing: assignedHandle,
              });
            } catch (failure) {
              if (!isHandleGenerationFailure(failure)) throw failure;
              return await retryPage(res, flow, browser, failure.status);
            }
            input.handle = assignedHandle;
            continue;
          }
          const { message, status } = await creationFailure(
            accounts,
            flow.authEmail,
            error,
          );
          const { title, body, policy } = await signupForm(flow, browser, {
            error: message,
          });
          return pageForFlow(res, title, body, flow, status, policy);
        }
      }
      await authenticated(req, res, flow, browser, row, {
        identity,
        newAccount: true,
      });
    }),
  );
}
