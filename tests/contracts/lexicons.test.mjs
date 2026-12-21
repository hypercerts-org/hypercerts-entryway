import assert from "node:assert/strict";
import test from "node:test";
import { mountAdminXrpcRoutes } from "../../dist/src/features/admin/xrpc-routes.js";
import { mountHttpXrpc } from "../../dist/src/http/xrpc-routes.mjs";
import { mountHandleChangeXrpc } from "../../dist/src/features/handle-change/xrpc-routes.mjs";
import { mountEmailLoginXrpc } from "../../dist/src/features/email-login/xrpc-routes.mjs";
import { mountAccountRegistrationXrpc } from "../../dist/src/features/account-registration/xrpc-routes.mjs";
import { mountPdsMigrationXrpc } from "../../dist/src/features/pds-migration/xrpc-routes.mjs";
import { mountConnectedAppsXrpc } from "../../dist/src/features/connected-apps/xrpc-routes.mjs";
import { mountAccountSettingsXrpc } from "../../dist/src/features/account-settings/xrpc-routes.mjs";
import { mountAccountRecoveryXrpc } from "../../dist/src/features/account-recovery/xrpc-routes.mjs";
import { mountAccountDeletionXrpc } from "../../dist/src/features/account-deletion/xrpc-routes.mjs";
import { mountPlcXrpc } from "../../dist/src/plc/xrpc-routes.mjs";
import { mountOauthAuthorizationXrpc } from "../../dist/src/features/oauth-authorization/xrpc-routes.mjs";
import { mountMailXrpc } from "../../dist/src/mail/xrpc-routes.mjs";
import { requestFailureEvent } from "../../dist/src/logging/request-event.js";
import { loadLexicons, readLexiconDocuments } from "../support/lexicons.mjs";

const NAMESPACE = "org.hypercerts.entryway.";

test("every lexicon document is valid and lives at the path of its id", () => {
  const documents = readLexiconDocuments();
  assert.ok(documents.length > 0);
  loadLexicons();
  for (const { path, document } of documents)
    assert.equal(path, `${document.id.replaceAll(".", "/")}.json`);
});

test("the lexicons are exactly the Entryway methods the application serves", () => {
  const served = new Map();
  const record = (type) => (route) => {
    if (route.startsWith(`/xrpc/${NAMESPACE}`)) served.set(route, type);
  };
  const app = { get: record("query"), post: record("procedure") };
  const entrywayRoute = (verb, name) =>
    record(verb === "get" ? "query" : "procedure")(`/xrpc/${NAMESPACE}${name}`);
  // Handlers run lazily, so mounting needs none of the services they use.
  const nothing = () => {};
  const services = {
    app,
    route: nothing,
    authenticatedRoute: nothing,
    entrywayRoute,
  };
  mountAdminXrpcRoutes({
    app,
    operations: {},
    authenticateXrpc: async () => ({}),
  });
  for (const mount of [
    mountHttpXrpc,
    mountHandleChangeXrpc,
    mountEmailLoginXrpc,
    mountAccountRegistrationXrpc,
    mountPdsMigrationXrpc,
    mountConnectedAppsXrpc,
    mountAccountSettingsXrpc,
    mountAccountRecoveryXrpc,
    mountAccountDeletionXrpc,
    mountPlcXrpc,
    mountOauthAuthorizationXrpc,
    mountMailXrpc,
  ])
    mount(services);

  const declared = new Map();
  for (const { document } of readLexiconDocuments()) {
    const { type } = document.defs.main ?? {};
    if (type === "query" || type === "procedure")
      declared.set(`/xrpc/${document.id}`, type);
  }
  const byRoute = ([left], [right]) => left.localeCompare(right);
  assert.deepEqual([...declared].sort(byRoute), [...served].sort(byRoute));
});

test("every error a lexicon names reaches the client under that name", () => {
  // The application answers with the logged failure code, which is the error
  // name only for codes the request-event allowlist knows.
  const unknown = new Set();
  for (const { document } of readLexiconDocuments())
    for (const { name } of document.defs.main?.errors ?? [])
      if (requestFailureEvent(409, { error: name }, "id").code !== name)
        unknown.add(name);
  assert.deepEqual([...unknown], []);
});
