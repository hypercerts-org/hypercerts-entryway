import { isValidDid } from "@atproto/syntax";
import { DomainError } from "../../accounts/errors.js";
import { HttpError } from "../../http/http-error.mjs";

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

/** The stock admin methods for the status of an account. Only the account is
 * covered; records and blobs stay on the PDS. */
export function mountAccountTakedownXrpc({
  accountTakedown,
  security,
  route,
  adminCaller,
}) {
  route("post", "admin.updateSubjectStatus", async (req) => {
    const caller = await adminCaller(
      req,
      "com.atproto.admin.updateSubjectStatus",
    );
    const { subject, takedown, deactivated } = req.body;
    if (subject?.$type !== REPO_REF)
      throw invalid("Only the status of an account is supported here");
    const answer = { subject: repoSubject(subject.did) };
    if (takedown === undefined && deactivated === undefined)
      throw invalid("Provide takedown, deactivated or both");
    if (takedown !== undefined) assertTakedown(takedown);
    if (deactivated !== undefined && typeof deactivated?.applied !== "boolean")
      throw invalid("deactivated needs applied");
    // The rule and the order of the stock PDS.
    if (takedown?.applied === true && deactivated?.applied === false)
      throw invalid("Cannot activate and takedown an account at the same time");
    const actor = caller.actorFor(subject.did);
    if (takedown !== undefined) {
      const { admin, authorizeHosts, currentHostIds, hostScoped } = actor;
      const result = await accountTakedown.set(subject.did, {
        applied: takedown.applied,
        ref: takedown.ref,
        actor: admin,
        authorizeHosts,
        currentHostIds,
        hostScoped,
      });
      // Not a 503, whose text the client never sees: a retry alone may not help.
      if (deactivated !== undefined && result.error === "OperationPending")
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
      answer.takedown = takedownOf(result);
    }
    if (deactivated !== undefined)
      try {
        await security.adminSetStatus(actor, {
          did: subject.did,
          status: deactivated.applied ? "deactivated" : "active",
        });
      } catch (error) {
        const refused =
          error instanceof HttpError || error instanceof DomainError;
        if (!answer.takedown || !refused) throw error;
        throw new HttpError(
          error.status,
          error.error,
          `The takedown change is in force, but the deactivation change is not complete. ${error.message}`,
        );
      }
    return answer;
  });
  route("get", "admin.getSubjectStatus", async (req) => {
    const caller = await adminCaller(req, "com.atproto.admin.getSubjectStatus");
    if (req.query.uri !== undefined || req.query.blob !== undefined)
      throw invalid("Only an account subject is supported here");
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
