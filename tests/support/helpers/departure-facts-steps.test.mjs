import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAtprotoOauthScope } from "@atproto/oauth-scopes";
import { CREDENTIALS } from "./departure-facts.mjs";
import {
  DEACTIVATE_SCOPE,
  DIFFERENCES,
  MIGRATION_REQUIRED_SCOPE,
  MIGRATION_SCOPE,
  MOOVER_REVISION,
  O_PLUS_SCOPE,
  SPACES_SCOPE,
  STEP_ORIGINS,
  STEP_TABLE,
  grantCoversScope,
  renderDifferences,
  renderStepTable,
  scopeTokens,
} from "./departure-facts-steps.mjs";

// MOOver's MIGRATION_SCOPE as read at the pin (web-ui/src/lib/oauth/scopes.ts:35-43).
const PINNED_MIGRATION_SCOPE =
  "atproto account:email rpc:com.atproto.server.createAccount?aud=* rpc:app.bsky.actor.getPreferences?aud=did:web:api.bsky.app#bsky_appview identity:* account:status?action=manage space:*?authority=*&action=read_self";

test("the pin and the departure scope set are MOOver's, exactly", () => {
  assert.equal(MOOVER_REVISION, "6272819");
  assert.equal(MIGRATION_SCOPE, PINNED_MIGRATION_SCOPE);
  assert.equal(DEACTIVATE_SCOPE, "account:status?action=manage");
  assert.equal(SPACES_SCOPE, "space:*?authority=*&action=read_self");
  // MOOver's "required" set drops the two scopes it only asks for.
  assert.deepEqual(
    scopeTokens(MIGRATION_REQUIRED_SCOPE),
    scopeTokens(PINNED_MIGRATION_SCOPE).filter(
      (token) => token !== DEACTIVATE_SCOPE && token !== SPACES_SCOPE,
    ),
  );
});

test("O+ is a separate, wider grant that contains O whole", () => {
  assert.notEqual(O_PLUS_SCOPE, MIGRATION_SCOPE);
  for (const token of scopeTokens(MIGRATION_SCOPE))
    assert.ok(scopeTokens(O_PLUS_SCOPE).includes(token));
  for (const token of ["repo:*", "blob:*/*", "account:repo?action=manage"])
    assert.ok(scopeTokens(O_PLUS_SCOPE).includes(token));
  assert.ok(
    scopeTokens(O_PLUS_SCOPE).length > scopeTokens(MIGRATION_SCOPE).length,
  );
});

test("both scope sets parse with the OAuth scope library the stack uses", () => {
  // The installed library does not know the Spaces scope and drops it, as a PDS
  // that does not know a scope drops it from a grant; nothing else is lost.
  for (const scope of [MIGRATION_SCOPE, O_PLUS_SCOPE]) {
    const kept = scopeTokens(normalizeAtprotoOauthScope(scope));
    assert.deepEqual(
      kept.map((token) => decodeURIComponent(token)).sort(),
      scopeTokens(scope)
        .filter((token) => token !== SPACES_SCOPE)
        .sort(),
    );
  }
});

test("a grant covers what was required and nothing is inferred from a lookalike", () => {
  assert.equal(
    grantCoversScope(MIGRATION_SCOPE, MIGRATION_REQUIRED_SCOPE),
    true,
  );
  assert.equal(
    grantCoversScope(MIGRATION_REQUIRED_SCOPE, MIGRATION_SCOPE),
    false,
  );
  assert.equal(grantCoversScope("atproto identity:*", "atproto"), true);
  assert.equal(
    grantCoversScope("atproto identity:", "atproto identity:*"),
    false,
  );
  assert.equal(grantCoversScope("", "atproto"), false);
  // A grant that comes back with the fragment percent-encoded still covers it.
  assert.equal(
    grantCoversScope(
      "atproto rpc:app.bsky.actor.getPreferences?aud=did:web:api.bsky.app%23bsky_appview",
      "atproto rpc:app.bsky.actor.getPreferences?aud=did:web:api.bsky.app#bsky_appview",
    ),
    true,
  );
  assert.equal(grantCoversScope(undefined, "atproto"), false);
});

test("every step is traced to the pin with a file, a line range and a driver call", () => {
  const ids = STEP_TABLE.map((step) => step.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(STEP_TABLE.length >= 17);
  for (const step of STEP_TABLE) {
    assert.match(step.moover.file, /^packages\/moover\/lib\/[A-Za-z]+\.ts$/);
    assert.match(step.moover.lines, /^\d+(-\d+)?$/);
    assert.match(step.call, /^(com\.atproto\.[A-Za-z.]+|mailpit)$/);
    assert.ok(STEP_ORIGINS.includes(step.origin), step.id);
    assert.ok(
      [...CREDENTIALS, "pds3-session", "service-auth", "none"].includes(
        step.credential,
      ),
      step.id,
    );
    assert.ok(step.issuer && step.phase, step.id);
  }
});

test("the table lists MOOver's call order for the calls the driver makes", () => {
  const order = STEP_TABLE.map((step) => step.call);
  const expected = [
    "com.atproto.server.describeServer",
    "com.atproto.repo.describeRepo",
    "com.atproto.server.getServiceAuth",
    "com.atproto.server.createAccount",
    "com.atproto.server.createSession",
    "com.atproto.sync.getRepo",
    "com.atproto.repo.importRepo",
    "com.atproto.sync.listBlobs",
    "com.atproto.sync.getBlob",
    "com.atproto.repo.uploadBlob",
    "com.atproto.repo.listMissingBlobs",
    "com.atproto.server.checkAccountStatus",
    "com.atproto.identity.requestPlcOperationSignature",
    "mailpit",
    "com.atproto.identity.getRecommendedDidCredentials",
    "com.atproto.identity.signPlcOperation",
    "com.atproto.identity.submitPlcOperation",
    "com.atproto.server.activateAccount",
    "com.atproto.server.deactivateAccount",
  ];
  assert.deepEqual(order, expected);
  const at = (call) => order.indexOf(call);
  assert.ok(
    at("com.atproto.server.getServiceAuth") <
      at("com.atproto.server.createAccount"),
  );
  assert.ok(
    at("com.atproto.repo.importRepo") <
      at("com.atproto.identity.signPlcOperation"),
  );
  assert.ok(
    at("com.atproto.identity.submitPlcOperation") <
      at("com.atproto.server.activateAccount"),
  );
});

test("the migration steps use O for the source side and the destination session for pds3", () => {
  const byId = Object.fromEntries(STEP_TABLE.map((step) => [step.id, step]));
  for (const id of [
    "service-auth",
    "request-plc-signature",
    "sign-plc",
    "deactivate-source",
  ]) {
    assert.equal(byId[id].credential, "O", id);
    assert.equal(byId[id].origin, "managed-pds", id);
  }
  for (const id of [
    "import-repo",
    "upload-blob",
    "submit-plc",
    "activate-destination",
    "recommended-credentials",
  ]) {
    assert.equal(byId[id].credential, "pds3-session", id);
    assert.equal(byId[id].origin, "destination-pds", id);
  }
  // The step that MOOver sends last is the F4 (ii) cell, not a build step.
  assert.equal(byId["deactivate-source"].phase, "cell F4-ii");
});

test("no step is a Spaces call or an App View preference copy", () => {
  for (const step of STEP_TABLE) {
    assert.doesNotMatch(step.call, /\.space\./);
    assert.doesNotMatch(step.call, /getPreferences|putPreferences/);
  }
  const text = renderStepTable();
  assert.doesNotMatch(text, /com\.atproto\.space\./);
  assert.doesNotMatch(text, /putPreferences/);
});

test("the differences table carries every seeded and required difference", () => {
  const ids = DIFFERENCES.map((difference) => difference.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of [
    "oauth-client",
    "not-a-browser-ui",
    "no-moover-source",
    "no-spaces-calls",
    "no-app-view-preferences",
    "spaces-scope-without-space-call",
    "build-cells-before-first-step",
    "restart-between-destination-activation-and-deactivation",
    "source-deactivation-path",
    "rotation-keys-forwarded-whole",
    "plc-token-from-mailpit",
    "dpop-proofs",
  ])
    assert.ok(ids.includes(id), id);
  const text = (id) => DIFFERENCES.find((d) => d.id === id).text;
  // GLM D-1/D-3 condition 4, with the pin's lines.
  assert.match(text("no-spaces-calls"), /migrator\.ts:403-408/);
  assert.match(text("no-spaces-calls"), /566-575/);
  assert.match(text("no-spaces-calls"), /761-805/);
  assert.match(text("no-app-view-preferences"), /migrator\.ts:807-813/);
  assert.match(text("spaces-scope-without-space-call"), /MIGRATION_SCOPE/);
  assert.match(text("spaces-scope-without-space-call"), /no `space\.\*` call/);
  assert.match(text("oauth-client"), /declared/i);
});

test("the rendered tables hold the revision, every step and every difference", () => {
  const steps = renderStepTable();
  assert.match(steps, new RegExp(MOOVER_REVISION));
  for (const step of STEP_TABLE) assert.ok(steps.includes(step.id), step.id);
  const differences = renderDifferences();
  for (const difference of DIFFERENCES)
    assert.ok(differences.includes(difference.text), difference.id);
});
