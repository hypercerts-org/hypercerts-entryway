import { isValidDid } from "@atproto/syntax";
import type { GatewayMethod } from "./admin-gateway-commands.js";
import { REPOSITORY_READS } from "./admin-repository-reads.js";
import { HttpError } from "./http-error.mjs";
import { isMap } from "./ucan/envelope.js";

const isDid = (value: unknown): boolean =>
  typeof value === "string" && isValidDid(value);
const isAny = (): boolean => true;

interface Leaf {
  isList?: true;
  /** What each text must be, whoever asks. */
  isValid(value: unknown): boolean;
  /** What each text must be with a UCAN grant, when that is less. */
  isValidWithGrant?(value: unknown): boolean;
}

/** `queryDid` is one that a query can leave empty, which stands for none.
 * `owner` is who gets an invite code: an account, or `admin`. `account` can be
 * named by its handle as well, or by what an earlier release stored for it, but
 * not with a grant: a policy compares text, and one about the DID would not see
 * the handle. */
const LEAVES = {
  value: { isValid: isAny },
  list: { isValid: isAny, isList: true },
  did: { isValid: isDid },
  queryDid: { isValid: (value) => value === "" || isDid(value) },
  dids: { isValid: isDid, isList: true },
  owner: { isValid: (value) => value === "admin" || isDid(value) },
  owners: {
    isValid: (value) => value === "admin" || isDid(value),
    isList: true,
  },
  account: { isValid: isAny, isValidWithGrant: isDid },
  accounts: { isValid: isAny, isValidWithGrant: isDid, isList: true },
} satisfies Record<string, Leaf>;

/** What a method reads of its input: one text, number or flag, or a list of
 * them; an object with these fields; or one of several objects by its `$type`. */
export type InputShape =
  keyof typeof LEAVES | InputFields | { byType: Record<string, InputFields> };

export interface InputFields {
  fields: Record<string, InputShape>;
  /** Whether every field that is there has an effect, when that depends on the
   * others. */
  isUsed?(input: Record<string, unknown>): boolean;
}

/** Fields with a single value each. */
const fields = (...names: string[]): Record<string, InputShape> =>
  Object.fromEntries(names.map((name) => [name, "value"]));

type ReadMethod = keyof typeof REPOSITORY_READS;

/** The fields that each method acts on. One that its lexicon has and that is
 * without effect at Entryway is not here. */
const INPUTS: Record<Exclude<GatewayMethod, ReadMethod>, InputFields> = {
  "com.atproto.admin.updateSubjectStatus": {
    fields: {
      subject: {
        byType: {
          "com.atproto.admin.defs#repoRef": { fields: { did: "did" } },
          "com.atproto.repo.strongRef": { fields: fields("uri", "cid") },
          "com.atproto.admin.defs#repoBlobRef": {
            fields: { did: "did", ...fields("cid") },
          },
        },
      },
      takedown: {
        fields: fields("applied", "ref"),
        isUsed: ({ applied, ref }) => applied === true || ref === undefined,
      },
      deactivated: { fields: fields("applied") },
    },
  },
  "com.atproto.admin.getSubjectStatus": {
    fields: { did: "queryDid", ...fields("uri", "blob") },
    isUsed: ({ did, uri, blob }) =>
      uri === undefined || (did === undefined && blob === undefined),
  },
  "com.atproto.admin.getAccountInfo": { fields: { did: "did" } },
  "com.atproto.admin.getAccountInfos": { fields: { dids: "dids" } },
  "com.atproto.admin.searchAccounts": {
    fields: fields("email", "cursor", "limit"),
  },
  "com.atproto.admin.updateAccountEmail": {
    fields: { account: "account", ...fields("email") },
  },
  "com.atproto.admin.updateAccountPassword": {
    fields: { did: "did", ...fields("password") },
  },
  // `senderDid` has no effect, but the method requires it.
  "com.atproto.admin.sendEmail": {
    fields: {
      recipientDid: "did",
      senderDid: "did",
      ...fields("content", "subject"),
    },
  },
  "com.atproto.admin.deleteAccount": { fields: { did: "did" } },
  "com.atproto.admin.updateAccountHandle": {
    fields: { did: "did", ...fields("handle") },
  },
  "org.hypercerts.entryway.admin.revokeAccountSessions": {
    fields: { did: "did" },
  },
  "com.atproto.server.createInviteCode": {
    fields: { forAccount: "owner", ...fields("useCount") },
  },
  "com.atproto.server.createInviteCodes": {
    fields: { forAccounts: "owners", ...fields("codeCount", "useCount") },
  },
  "com.atproto.admin.getInviteCodes": {
    fields: fields("sort", "limit", "cursor"),
  },
  "com.atproto.admin.disableInviteCodes": {
    fields: { codes: "list", accounts: "accounts" },
  },
  "com.atproto.admin.disableAccountInvites": {
    fields: { account: "did", ...fields("note") },
  },
  "com.atproto.admin.enableAccountInvites": {
    fields: { account: "did", ...fields("note") },
  },
};

const isRead = (nsid: GatewayMethod): nsid is ReadMethod =>
  Object.hasOwn(REPOSITORY_READS, nsid);

export function inputOf(nsid: GatewayMethod): InputFields {
  if (!isRead(nsid)) return INPUTS[nsid];
  const { account, parameters } = REPOSITORY_READS[nsid];
  return {
    fields: Object.fromEntries(
      Object.entries(parameters).map(([name, parameter]) => [
        name,
        name === account ? "did" : "isList" in parameter ? "list" : "value",
      ]),
    ),
  };
}

const isValue = (value: unknown): boolean =>
  ["string", "number", "boolean"].includes(typeof value);

function hasShape(shape: InputShape, value: unknown): boolean {
  if (typeof shape === "string") {
    const { isList, isValidWithGrant = isAny }: Leaf = LEAVES[shape];
    const values = isList && Array.isArray(value) ? value : [value];
    return values.every((one) => isValue(one) && isValidWithGrant(one));
  }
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

/** Refuses a field of a DID that holds other text, whoever asks. A field that is
 * missing, or not of this method, is for the method. The repository reads check
 * every parameter themselves, in the query as they pass it on. */
export function assertDids(nsid: GatewayMethod, input: unknown): void {
  if (!isRead(nsid)) assertValid("", INPUTS[nsid], input);
}

function assertValid(name: string, shape: InputShape, value: unknown): void {
  if (value === undefined) return;
  if (typeof shape === "string") {
    const { isList, isValid }: Leaf = LEAVES[shape];
    // Express makes an object of a list that is long.
    const values =
      isList && typeof value === "object" && value !== null
        ? Object.values(value)
        : [value];
    if (!values.every((one) => isValid(one)))
      throw new HttpError(
        400,
        "InvalidRequest",
        `Provide a valid DID in ${name}, not a handle`,
      );
    return;
  }
  if (typeof value !== "object" || value === null) return;
  const given = value as Record<string, unknown>;
  if ("byType" in shape) {
    const { $type } = given;
    if (typeof $type === "string" && Object.hasOwn(shape.byType, $type))
      assertValid(name, shape.byType[$type]!, given);
    return;
  }
  for (const [field, inner] of Object.entries(shape.fields))
    assertValid(field, inner, given[field]);
}

/** Whether the method acts on everything in the input, at every level, and each
 * account in it is named by its DID. What it lacks is for the method to
 * refuse, and a DID that is none for `assertDids`. */
export const isExactInput = (nsid: GatewayMethod, input: unknown): boolean =>
  hasShape(inputOf(nsid), input);
