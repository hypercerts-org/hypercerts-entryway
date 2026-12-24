import { isValidDid } from "@atproto/syntax";
import { DomainError } from "../../accounts/errors.js";
import { HttpError } from "../../http/http-error.mjs";
import { parseContentName, parseContentRef } from "./content-takedown.js";

const REPO_REF = "com.atproto.admin.defs#repoRef";

const invalid = (message) => new HttpError(400, "InvalidRequest", message);

const repoSubject = (did) => {
  if (typeof did !== "string" || !isValidDid(did))
    throw invalid("The subject must be a repoRef with a valid DID");
  return { $type: REPO_REF, did };
};

const takedownOf = ({ applied, ref }) => ({
  applied,
  ...(applied && ref !== null ? { ref } : {}),
});

const assertTakedown = (takedown) => {
  if (
    typeof takedown?.applied !== "boolean" ||
    (takedown.ref !== undefined &&
      (typeof takedown.ref !== "string" ||
        takedown.ref.length < 1 ||
        takedown.ref.length > 256))
  )
    throw invalid("takedown needs applied; ref is 1 to 256 characters");
};

const parseAccountStatusUpdate = ({ subject, takedown, deactivated }) => {
  const parsedSubject = repoSubject(subject.did);
  if (takedown === undefined && deactivated === undefined)
    throw invalid("Provide takedown, deactivated or both");
  if (takedown !== undefined) assertTakedown(takedown);
  if (deactivated !== undefined && typeof deactivated?.applied !== "boolean")
    throw invalid("deactivated needs applied");
  // The rule and the order of the stock PDS.
  if (takedown?.applied === true && deactivated?.applied === false)
    throw invalid("Cannot activate and takedown an account at the same time");
  return { subject: parsedSubject, takedown, deactivated };
};

const applySubjectTakedown = async (
  accountTakedown,
  actor,
  did,
  takedown,
  hasDeactivated,
) => {
  const { admin, authorizeHosts, currentHostIds, hostScoped } = actor;
  const result = await accountTakedown.set(did, {
    applied: takedown.applied,
    ref: takedown.ref,
    actor: admin,
    authorizeHosts,
    currentHostIds,
    hostScoped,
  });
  // Not a 503, whose text the client never sees: a retry alone may not help.
  if (hasDeactivated && result.error === "OperationPending")
    throw new HttpError(
      409,
      "OperationPending",
      "The takedown change is in force at Entryway. Entryway could not confirm it with the PDS now, because another operation on the account is unfinished and may need its recovery authorized. This request did not change the deactivation; repeat it when that operation has finished.",
    );
  if (!result.confirmed)
    throw new HttpError(
      503,
      "PdsTakedownPending",
      "The takedown change is in force at Entryway. The PDS has not confirmed it yet; Entryway keeps trying.",
    );
  return takedownOf(result);
};

const applySubjectDeactivation = async (
  security,
  actor,
  did,
  deactivated,
  hadTakedown,
) => {
  try {
    await security.adminSetStatus(actor, {
      did,
      status: deactivated.applied ? "deactivated" : "active",
    });
  } catch (error) {
    const refused = error instanceof HttpError || error instanceof DomainError;
    if (!hadTakedown || !refused) throw error;
    throw new HttpError(
      error.status,
      error.error,
      `The takedown change is in force, but the deactivation change is not complete. ${error.message}`,
    );
  }
};

/** The stock admin methods for the status of an account, a record or a blob. */
export function mountAccountTakedownXrpc({
  accountTakedown,
  contentTakedown,
  security,
  route,
  adminCaller,
}) {
  const updateContent = async (caller, { subject, takedown, deactivated }) => {
    const owned = await parseContentRef(subject);
    if (deactivated !== undefined)
      throw invalid("Only an account can be deactivated");
    assertTakedown(takedown);
    const { admin, authorizeHosts } = caller.actorFor(owned.did);
    return contentTakedown.set(owned, {
      applied: takedown.applied,
      ref: takedown.ref,
      actor: admin,
      authorizeHosts,
    });
  };
  route("post", "admin.updateSubjectStatus", async (req) => {
    const caller = await adminCaller(
      req,
      "com.atproto.admin.updateSubjectStatus",
    );
    if (req.body.subject?.$type !== REPO_REF)
      return updateContent(caller, req.body);
    const { subject, takedown, deactivated } = parseAccountStatusUpdate(
      req.body,
    );
    const actor = caller.actorFor(subject.did);
    const answer = { subject };
    if (takedown !== undefined)
      answer.takedown = await applySubjectTakedown(
        accountTakedown,
        actor,
        subject.did,
        takedown,
        deactivated !== undefined,
      );
    if (deactivated !== undefined)
      await applySubjectDeactivation(
        security,
        actor,
        subject.did,
        deactivated,
        Boolean(answer.takedown),
      );
    return answer;
  });
  route("get", "admin.getSubjectStatus", async (req) => {
    const caller = await adminCaller(req, "com.atproto.admin.getSubjectStatus");
    if (req.query.uri || req.query.blob) {
      const owned = await parseContentName(req.query);
      return contentTakedown.status(owned, caller.actorFor(owned.did));
    }
    const subject = repoSubject(req.query.did);
    const status = await accountTakedown.status(
      subject.did,
      caller.actorFor(subject.did),
    );
    return {
      subject,
      takedown: takedownOf(status),
      deactivated: { applied: status.accountStatus === "deactivated" },
    };
  });
}
