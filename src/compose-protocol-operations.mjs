import { createProtocolChallenges } from "./accounts/challenges.mjs";
import { createPdsAccountClient } from "./pds/account-client.mjs";
import { registryPdsFetch } from "./pds/registry-transport.mjs";
import { createSignupProof } from "./features/account-registration/signup-proof.mjs";
import { createPlcOperations } from "./plc/operations.js";
import { createInvites } from "./features/account-registration/invites.mjs";
import { createScopeReferences } from "./features/oauth-authorization/scope-reference.mjs";
import { createAdminMessage } from "./mail/admin-message.mjs";

export async function createProtocolOperations({
  db,
  config,
  accounts,
  plcMail,
  registryTransport = registryPdsFetch,
}) {
  const operations = {};
  Object.assign(
    operations,
    await createProtocolChallenges({
      db,
      config,
      accounts,
      plcMail,
      ...operations,
    }),
  );
  Object.assign(
    operations,
    await createPdsAccountClient({
      db,
      config,
      accounts,
      registryTransport,
      ...operations,
    }),
  );
  Object.assign(
    operations,
    await createSignupProof({ db, config, accounts, ...operations }),
  );
  Object.assign(
    operations,
    createPlcOperations({
      db,
      config,
      accounts,
      custody: accounts.custody,
      ...operations,
    }),
  );
  Object.assign(
    operations,
    await createInvites({ db, config, accounts, ...operations }),
  );
  Object.assign(
    operations,
    await createScopeReferences({ db, config, accounts, ...operations }),
  );
  Object.assign(
    operations,
    await createAdminMessage({ mail: plcMail, db, config, accounts }),
  );
  return {
    ...operations,
    checkAccountStatus: (row) =>
      operations.pdsCall(row, "com.atproto.server.checkAccountStatus"),
  };
}
