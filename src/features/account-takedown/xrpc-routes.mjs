import { isValidDid } from "@atproto/syntax";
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

/** The stock admin methods for an account takedown. Only the account is
 * covered; records and blobs stay on the PDS. */
export function mountAccountTakedownXrpc({ accountTakedown, route, admin }) {
  route("post", "admin.updateSubjectStatus", async (req) => {
    const { admin: actor } = await admin(req);
    const { subject, takedown, deactivated } = req.body;
    if (deactivated !== undefined)
      throw invalid("Only a takedown can be changed here");
    if (subject?.$type !== REPO_REF)
      throw invalid("Only an account takedown is supported here");
    repoSubject(subject.did);
    if (
      !takedown ||
      typeof takedown !== "object" ||
      typeof takedown.applied !== "boolean" ||
      (takedown.ref !== undefined &&
        (typeof takedown.ref !== "string" ||
          takedown.ref.length < 1 ||
          takedown.ref.length > 256))
    )
      throw invalid("takedown.applied is required; ref is 1 to 256 characters");
    const result = await accountTakedown.set(subject.did, {
      applied: takedown.applied,
      ref: takedown.ref,
      actor,
    });
    if (!result.confirmed)
      throw new HttpError(
        503,
        "PdsTakedownPending",
        "The change is in force at Entryway. The PDS has not confirmed it yet; Entryway keeps trying.",
      );
    return { subject: repoSubject(subject.did), takedown: takedownOf(result) };
  });
  route("get", "admin.getSubjectStatus", async (req) => {
    await admin(req);
    if (req.query.uri !== undefined || req.query.blob !== undefined)
      throw invalid("Only an account subject is supported here");
    const subject = repoSubject(req.query.did);
    const status = await accountTakedown.status(subject.did);
    return {
      subject,
      takedown: takedownOf(status),
      deactivated: { applied: status.accountStatus === "deactivated" },
    };
  });
}
