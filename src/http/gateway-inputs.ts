import type { GatewayMethod } from "./admin-gateway-commands.js";
import { REPOSITORY_READS } from "./admin-repository-reads.js";
import { isMap } from "./ucan/envelope.js";

/** What a method reads of its input: a single value, a list of texts, an object
 * with these fields, or one of several objects by its `$type`. */
export type InputShape =
  "value" | "list" | InputFields | { byType: Record<string, InputFields> };

export interface InputFields {
  fields: Record<string, InputShape>;
  /** Whether every field that is there has an effect, when that depends on the
   * others. */
  isUsed?(input: Record<string, unknown>): boolean;
}

const fields = (...names: string[]): InputFields => ({
  fields: Object.fromEntries(names.map((name) => [name, "value"])),
});

type ReadMethod = keyof typeof REPOSITORY_READS;

/** The fields that each method acts on. One that its lexicon has and that is
 * without effect at Entryway is not here. */
const INPUTS: Record<Exclude<GatewayMethod, ReadMethod>, InputFields> = {
  "com.atproto.admin.updateSubjectStatus": {
    fields: {
      subject: {
        byType: {
          "com.atproto.admin.defs#repoRef": fields("did"),
          "com.atproto.repo.strongRef": fields("uri", "cid"),
          "com.atproto.admin.defs#repoBlobRef": fields("did", "cid"),
        },
      },
      takedown: {
        ...fields("applied", "ref"),
        isUsed: ({ applied, ref }) => applied === true || ref === undefined,
      },
      deactivated: fields("applied"),
    },
  },
  "com.atproto.admin.getSubjectStatus": {
    ...fields("did", "uri", "blob"),
    isUsed: ({ did, uri, blob }) =>
      uri === undefined || (did === undefined && blob === undefined),
  },
  "com.atproto.admin.getAccountInfo": fields("did"),
  "com.atproto.admin.getAccountInfos": { fields: { dids: "list" } },
  "com.atproto.admin.searchAccounts": fields("email", "cursor", "limit"),
  "com.atproto.admin.updateAccountEmail": fields("account", "email"),
  "com.atproto.admin.updateAccountPassword": fields("did", "password"),
  // `senderDid` has no effect, but the method requires it.
  "com.atproto.admin.sendEmail": fields(
    "recipientDid",
    "content",
    "subject",
    "senderDid",
  ),
  "com.atproto.admin.deleteAccount": fields("did"),
  "com.atproto.admin.updateAccountHandle": fields("did", "handle"),
  "org.hypercerts.entryway.admin.revokeAccountSessions": fields("did"),
  "com.atproto.server.createInviteCode": fields("useCount", "forAccount"),
  "com.atproto.server.createInviteCodes": {
    fields: { codeCount: "value", useCount: "value", forAccounts: "list" },
  },
  "com.atproto.admin.getInviteCodes": fields("sort", "limit", "cursor"),
  "com.atproto.admin.disableInviteCodes": {
    fields: { codes: "list", accounts: "list" },
  },
  "com.atproto.admin.disableAccountInvites": fields("account", "note"),
  "com.atproto.admin.enableAccountInvites": fields("account", "note"),
};

const isRead = (nsid: GatewayMethod): nsid is ReadMethod =>
  Object.hasOwn(REPOSITORY_READS, nsid);

export function inputOf(nsid: GatewayMethod): InputFields {
  if (!isRead(nsid)) return INPUTS[nsid];
  return {
    fields: Object.fromEntries(
      Object.entries(REPOSITORY_READS[nsid].parameters).map(
        ([name, parameter]) => [name, "isList" in parameter ? "list" : "value"],
      ),
    ),
  };
}

const isValue = (value: unknown): boolean =>
  ["string", "number", "boolean"].includes(typeof value);

function hasShape(shape: InputShape, value: unknown): boolean {
  if (shape === "value") return isValue(value);
  if (shape === "list")
    return Array.isArray(value) ? value.every(isValue) : isValue(value);
  if (!isMap(value)) return false;
  if ("fields" in shape)
    return (
      Object.entries(value).every(
        ([name, field]) =>
          Object.hasOwn(shape.fields, name) &&
          hasShape(shape.fields[name]!, field),
      ) &&
      (shape.isUsed?.(value) ?? true)
    );
  const { $type, ...rest } = value;
  return (
    typeof $type === "string" &&
    Object.hasOwn(shape.byType, $type) &&
    hasShape(shape.byType[$type]!, rest)
  );
}

/** Whether the method acts on everything in the input, at every level. What it
 * lacks is for the method to refuse. */
export const isExactInput = (nsid: GatewayMethod, input: unknown): boolean =>
  hasShape(inputOf(nsid), input);
