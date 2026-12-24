import {
  installLexiconConformance,
  loadProtocolLexicons,
  stockServerErrors,
} from "./lexicons.mjs";

// Differences between what the application answers on a `com.atproto` method
// and what its lexicon, or the stock server it stands in for, says. The tests
// check a success answer for every served method and the refusals they reach;
// a refusal name the lexicon does not declare is a difference. A key is the
// violation the conformance check records. Differences are listed here, or in
// the test file that alone reaches them. A new difference fails the test that
// sees it, and `protocol-lexicons.test.mjs` fails for an entry here that no
// request produces any more. `differentOutput` lists methods whose lexicon
// declares no output but which answer a body. Extra fields on a declared output
// are allowed by the lexicon and are not reported. None is a known defect: each
// is an extension a client can ignore, or a refusal under another name.

/**
 * Turns a table of refusals into the violations the conformance check records.
 * The table is `{ nsid: { "ErrorName status": reason } }`; the result maps
 * `nsid: undeclared error ErrorName (HTTP status)` to its reason.
 */
export function refusalTable(table) {
  return new Map(
    Object.entries(table).flatMap(([nsid, errors]) =>
      Object.entries(errors).map(([error, reason]) => {
        const [name, status] = error.split(" ");
        return [`${nsid}: undeclared error ${name} (HTTP ${status})`, reason];
      }),
    ),
  );
}

const operatorCredential =
  "a missing or wrong operator credential is Entryway's AuthRequired";
const passwordLength =
  "Entryway enforces 12 to 256 characters and names the refusal; the lexicon declares no error for it";
const undeclared = "the lexicon declares no error for this refusal";
const unreadPds =
  "the details need the PDS of the account; a stock server is that PDS itself";
const stockName =
  "the stock server answers the same name, which its lexicon does not declare";
const publicRead =
  "Entryway serves the read to administrators only; anyone else asks the PDS";
const ignoredAccount =
  "an unknown account is 404 AccountNotFound; a stock server answers 200";

export const differentErrors = refusalTable({
  "com.atproto.server.createAccount": {
    "InvalidToken 400":
      "a new account needs an emailed code in verificationCode; a wrong one is refused as InvalidToken",
    "InvalidEmail 400":
      "an address that is not an email is refused before any declared error",
  },
  "com.atproto.server.getSession": {
    "AuthRequired 401":
      "a missing credential is Entryway's AuthRequired; a stock server answers AuthMissing",
    "InvalidToken 401":
      "a refused access token is 401 InvalidToken, a stock server answers 400",
  },
  "com.atproto.server.createInviteCode": {
    "AuthRequired 401": operatorCredential,
  },
  "com.atproto.server.createAppPassword": {
    "InsufficientScope 403":
      "an app-password session is refused with 403 InsufficientScope; a stock server answers 400 InvalidToken",
  },
  "com.atproto.server.resetPassword": { "InvalidPassword 400": passwordLength },
  "com.atproto.server.reserveSigningKey": {
    "AccountUnavailable 409": `a PDS that cannot take a new account is refused; ${undeclared}`,
  },
  "com.atproto.identity.updateHandle": {
    "HandleNotAvailable 409": `a handle another account holds is refused; ${undeclared}`,
  },
  "com.atproto.identity.signPlcOperation": {
    "InvalidToken 400": `the emailed code is checked here, not at the PDS; ${undeclared}`,
  },
  "com.atproto.admin.updateAccountPassword": {
    "InvalidPassword 400": passwordLength,
  },
  "com.atproto.admin.updateSubjectStatus": {
    "AuthRequired 401": operatorCredential,
    "NotFound 400":
      "a record or blob that the PDS does not have is refused; a stock server answers 200",
    "PdsTakedownPending 503":
      "the takedown is in force at Entryway while the PDS has not confirmed it yet",
  },
  "com.atproto.admin.getSubjectStatus": {
    "AuthRequired 401": operatorCredential,
    "NotFound 400": stockName,
    "AccountNotFound 404":
      "an unknown account is 404 AccountNotFound; a stock server answers 400 NotFound",
  },
  "com.atproto.admin.deleteAccount": {
    "AuthRequired 401": operatorCredential,
    "AccountNotFound 404":
      "an unknown account is 404 AccountNotFound; a stock server answers 200",
    "PdsDeletionPending 503":
      "the deletion is in force at Entryway while the PDS has not confirmed it yet",
  },
  "com.atproto.admin.getAccountInfo": {
    "AuthRequired 401": operatorCredential,
    "NotFound 400": stockName,
    "UpstreamUnavailable 503": unreadPds,
  },
  "com.atproto.admin.getAccountInfos": {
    "AuthRequired 401": operatorCredential,
  },
  "com.atproto.admin.searchAccounts": {
    "AuthRequired 401": operatorCredential,
  },
  "com.atproto.admin.getInviteCodes": {
    "AuthRequired 401": operatorCredential,
  },
  "com.atproto.server.createInviteCodes": {
    "AuthRequired 401": operatorCredential,
    "AccountNotFound 400":
      "a code for an unknown account is refused; a stock server creates it",
  },
  "com.atproto.admin.disableInviteCodes": {
    "AuthRequired 401": operatorCredential,
  },
  "com.atproto.admin.disableAccountInvites": {
    "AuthRequired 401": operatorCredential,
    "AccountNotFound 404": ignoredAccount,
  },
  "com.atproto.admin.enableAccountInvites": {
    "AuthRequired 401": operatorCredential,
    "AccountNotFound 404": ignoredAccount,
  },
  "com.atproto.admin.updateAccountHandle": {
    "AuthRequired 401": operatorCredential,
    "AccountNotFound 404": `an unknown account is refused; ${undeclared}`,
    "InvalidHandle 400": `a handle that the owner could not take is refused; ${undeclared}`,
    "HandleNotAvailable 409": `a handle another account holds is refused; ${undeclared}`,
  },
  ...Object.fromEntries(
    [
      "sync.getRepo",
      "sync.getBlob",
      "sync.getBlocks",
      "sync.getLatestCommit",
      "sync.getRecord",
      "sync.listBlobs",
      "space.getRepo",
      "space.getBlob",
      "space.getLatestCommit",
      "space.getRecord",
      "space.listBlobs",
      "space.listRecords",
      "space.listRepoOps",
    ].map((name) => [
      `com.atproto.${name}`,
      { "AuthRequired 401": publicRead },
    ]),
  ),
  "com.atproto.sync.getCheckout": {
    "AuthRequired 401": publicRead,
    "RepoNotFound 400": stockName,
  },
  "com.atproto.sync.getHead": {
    "AuthRequired 401": publicRead,
    "RepoNotFound 400": stockName,
  },
  "com.atproto.temp.requestPhoneVerification": {
    "InvalidPhoneNumber 400": `a number that is not E.164 is refused; ${undeclared}`,
  },
});

// A method whose lexicon has no output and whose answer is not empty.
export const differentOutput = new Map(
  Object.entries({
    "com.atproto.server.updateEmail":
      "answers { pending: true } while the new address awaits its code",
    "com.atproto.server.confirmEmail":
      "answers the account, the new address and reauthenticationRequired when it completes a change",
    "com.atproto.admin.updateAccountEmail":
      "answers the account, the new address and reauthenticationRequired",
  }),
);

/**
 * `installLexiconConformance` for the `com.atproto` methods against the
 * lexicons of the pinned reference PDS. `unexplained()` is every violation
 * that is not a listed difference, so a test file ends with
 * `assert.deepEqual(conformance.unexplained(), [])`. A file whose requests
 * reach refusals no other file reaches passes them as `differences`, a table
 * like `differentErrors`' (`{ nsid: { "ErrorName status": reason } }`); `unused()` then names those that
 * none of its requests produced, and the file asserts it is empty as well.
 */
export async function installProtocolConformance(
  express,
  methods,
  { differences: table = {}, ignoreStatuses = [] } = {},
) {
  const differences = refusalTable(table);
  const conformance = installLexiconConformance(
    express,
    await loadProtocolLexicons(),
    methods,
    { undeclaredErrors: stockServerErrors, ignoreStatuses },
  );
  const explained = (violation) =>
    differentErrors.has(violation) || differences.has(violation);
  return {
    ...conformance,
    unexplained: () => [
      ...new Set([
        ...conformance.violations.filter((violation) => !explained(violation)),
        ...[...conformance.unlistedOutput]
          .filter((nsid) => !differentOutput.has(nsid))
          .map(
            (nsid) => `${nsid}: answers a body its lexicon does not declare`,
          ),
      ]),
    ],
    unused: () =>
      [...differences.keys()].filter(
        (violation) => !conformance.violations.includes(violation),
      ),
  };
}
