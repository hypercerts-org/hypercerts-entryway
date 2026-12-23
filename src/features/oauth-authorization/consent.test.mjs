import assert from "node:assert/strict";
import { test } from "node:test";
import { createConsent } from "../../../dist/src/features/oauth-authorization/consent.mjs";
import { consentClientText } from "../../../tests/support/consent-markup.mjs";

const render = (flow) =>
  createConsent({ flows: {} }).consentForm(
    { id: "flow", parameters: { scope: "atproto" }, ...flow },
    { csrf: "token" },
    { did: "did:plc:example", handle: "owner.example" },
  );

test("consent hides an untrusted client's declared name and prints its address", () => {
  const clientId = "https://evil.example/c.json?a=1&b=2";
  for (const extra of [
    { client: { trusted: false, name: "Bluesky" } },
    { clientName: "Bluesky" },
  ]) {
    const html = render({ clientId, ...extra });
    assert.match(consentClientText(html), /An application requests access\./);
    assert.match(
      consentClientText(html),
      /Application address: https:\/\/evil\.example\/c\.json\?a=1&b=2/,
    );
    assert.doesNotMatch(html, /Bluesky/);
  }
});

test("consent shows a trusted client's name with its address", () => {
  const clientId = "https://partner.example/c.json";
  const named = consentClientText(
    render({ clientId, client: { trusted: true, name: "Partner App" } }),
  );
  assert.match(named, /Partner App requests access\./);
  assert.match(
    named,
    /Application address: https:\/\/partner\.example\/c\.json/,
  );
  assert.match(
    consentClientText(
      render({ clientId, client: { trusted: true, name: "  " } }),
    ),
    /An application requests access\./,
  );
});

test("consent describes a loopback client as an application on the device", () => {
  const text = consentClientText(
    render({
      clientId:
        "http://localhost?redirect_uri=http%3A%2F%2F127.0.0.1%2F&scope=atproto",
      client: { trusted: false, name: "Mine" },
    }),
  );
  assert.match(text, /An application on your device requests access\./);
  assert.match(
    text,
    /http:\/\/localhost\/\?redirect_uri=http%3A%2F%2F127\.0\.0\.1%2F&scope=atproto/,
  );
});

test("consent prints the parsed address and emphasizes the real host", () => {
  const homograph = render({ clientId: "https://b\u0455ky.app/c.json" });
  assert.match(
    consentClientText(homograph),
    /https:\/\/xn--bky-fhd\.app\/c\.json/,
  );
  const bidi = render({ clientId: "https://client.example/c.json?x=\u202E" });
  assert.match(consentClientText(bidi), /%E2%80%AE/);
  assert.ok(!bidi.includes("\u202E"));
  const subdomain = render({
    clientId: "https://bsky.app.evil.example/https://bsky.app/c.json",
  });
  assert.match(subdomain, /<strong>bsky\.app\.evil\.example<\/strong>/);
  assert.doesNotMatch(subdomain, /<code>\s|\s<\/code>/);
});

test("consent prints a very long client ID in full", () => {
  const path = `/${"a".repeat(3000)}`;
  assert.ok(
    consentClientText(
      render({ clientId: `https://client.example${path}` }),
    ).includes(`client.example${path}`),
  );
});

function consentFor(status, extra = {}) {
  const pages = [];
  const linked = [];
  const { authenticated } = createConsent({
    pendingArrival: { isPending: async () => false },
    db: { transact: (operation) => operation(), delete: async () => {} },
    provider: {
      accountManager: {
        async upsertDeviceAccount(deviceId, did) {
          linked.push({ deviceId, did });
        },
      },
    },
    stores: { account: async () => null },
    accountAccess: {
      async requireBoundAccount(_identity, did) {
        return { did, handle: "owner.example.test", status, ...extra };
      },
    },
    flows: {
      fields: () => "",
      save: async () => {},
      readCurrentIntent: async (flow) => ({ ...flow }),
      pageForFlow: (_res, title, body, _flow, statusCode) => {
        pages.push({ title, body, statusCode });
      },
    },
  });
  return { authenticated, pages, linked };
}

const sign = (authenticated, status, extra = {}) => {
  let cookies = 0;
  const row = { did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", status, ...extra };
  const done = authenticated(
    {},
    { redirect() {} },
    { id: "flow", requestUri: "request" },
    { deviceId: "browser" },
    row,
    {
      identity: { email: "Owner@Example.test", userId: "user" },
      commitCookies: () => {
        cookies++;
      },
    },
  );
  return done.then(() => cookies);
};

test("deleted bound account gets no browser session and no reactivation prompt", async () => {
  const { authenticated, pages, linked } = consentFor("deleted");
  assert.equal(await sign(authenticated, "deleted"), 0);
  assert.deepEqual(linked, []);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].statusCode, 403);
  assert.match(pages[0].body, /deleted and cannot be used/);
  assert.doesNotMatch(pages[0].body, /reactivate/);
});

test("departed bound account gets no browser session and no reactivation prompt", async () => {
  const { authenticated, pages, linked } = consentFor("departed");
  assert.equal(await sign(authenticated, "departed"), 0);
  assert.deepEqual(linked, []);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].statusCode, 403);
  assert.match(pages[0].body, /no longer hosted here and cannot be used/);
  assert.doesNotMatch(pages[0].body, /reactivate/);
});

test("a taken-down bound account gets no browser session, device or reactivation prompt", async () => {
  for (const status of ["active", "deactivated"]) {
    const extra = { takedownRef: "case-1" };
    const { authenticated, pages, linked } = consentFor(status, extra);
    assert.equal(await sign(authenticated, status, extra), 0);
    assert.deepEqual(linked, []);
    assert.equal(pages.length, 1);
    assert.equal(pages[0].statusCode, 403);
    assert.match(pages[0].body, /has been taken down/);
    assert.doesNotMatch(pages[0].body, /reactivate|Open account settings/);
  }
});

test("deactivated bound account keeps its session and reactivation path", async () => {
  const { authenticated, pages, linked } = consentFor("deactivated");
  assert.equal(await sign(authenticated, "deactivated"), 1);
  // The reactivation link opens the account console, which requires this
  // browser's fresh device membership for the selected DID.
  assert.deepEqual(linked, [
    { deviceId: "browser", did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" },
  ]);
  assert.equal(pages[0].statusCode, 403);
  assert.match(pages[0].body, /reactivate/);
});

test("a pending incoming arrival is never offered reactivation and authorizes nothing", async () => {
  const pages = [];
  const { authenticated } = createConsent({
    // The real predicate is built from saved arrival facts; here a pending
    // arrival is the `provisioning` row.
    pendingArrival: { isPending: async (row) => row.status === "provisioning" },
    db: { transact: (operation) => operation(), delete: async () => {} },
    provider: {
      accountManager: { upsertDeviceAccount: async () => {} },
    },
    stores: { account: async () => null },
    accountAccess: {
      requireBoundAccount: async (_identity, did) => ({
        did,
        status: "provisioning",
      }),
    },
    flows: {
      fields: () => "",
      save: async () => {},
      readCurrentIntent: async (flow) => ({ ...flow }),
      pageForFlow: (_res, title, body, _flow, statusCode) => {
        pages.push({ title, body, statusCode });
      },
    },
  });
  await sign(authenticated, "provisioning");
  assert.equal(pages.length, 1);
  assert.equal(pages[0].statusCode, 409);
  assert.equal(pages[0].title, "Migration in progress");
  assert.match(pages[0].body, /unfinished incoming migration/);
  assert.doesNotMatch(pages[0].body, /reactivate this|Open account settings/);
});

test("consent describes parsed permissions and retains exact unknown scopes", () => {
  const { consentForm } = createConsent({ flows: {} });
  const html = consentForm(
    {
      id: "flow",
      clientId: "https://client.example/c.json",
      client: { trusted: true, name: "<client>" },
      authUserId: "user",
      parameters: {
        scope:
          "atproto repo:app.bsky.feed.post?action=create rpc:com.example.write?aud=* space:*?authority=*&action=read_self unknown:scope",
      },
    },
    { csrf: "token" },
    { did: "did:plc:example", handle: "owner.example" },
  );
  assert.match(
    html,
    /Permitted record actions: create in app\.bsky\.feed\.post/,
  );
  assert.match(html, /Call com\.example\.write on \*/);
  assert.match(html, /Space permissions/);
  assert.match(
    html,
    /Permitted space actions: read_self in spaces of any type from any authority/,
  );
  assert.match(html, /unknown:scope/);
  assert.match(html, /Review the exact permission requested below/);
  assert.match(html, /&lt;client(?:&gt;|>)/);
  assert.doesNotMatch(html, /<client>/);
  for (const value of ["approve", "deny"])
    assert.match(html, new RegExp(`name="decision" value="${value}"`));
});

test("consent identifies a nameless client and explains broad transitional access", () => {
  const { consentForm } = createConsent({ flows: {} });
  const html = consentForm(
    {
      id: "flow",
      client: { trusted: true, name: "" },
      clientId: "https://client.example/metadata?x=1&y=2",
      parameters: { scope: "atproto transition:generic" },
    },
    { csrf: "token" },
    { did: "did:plc:example", handle: "owner.example" },
  );
  assert.match(
    consentClientText(html),
    /Application address: https:\/\/client\.example\/metadata\?x=1&y=2/,
  );
  assert.match(html, /transition:generic/);
  assert.match(html, /Create, update, and delete any repository records/);
  assert.match(html, /upload media, read and change preferences/);
  assert.match(html, /most services except chat/);
  assert.match(html, /does not include account management/);
  assert.doesNotMatch(html, /Your application/);
});

test("consent explains transitional chat access and retains its exact scope", () => {
  const { consentForm } = createConsent({ flows: {} });
  const html = consentForm(
    {
      id: "flow",
      clientId: "https://client.example",
      parameters: { scope: "atproto transition:chat.bsky" },
    },
    { csrf: "token" },
    { did: "did:plc:example", handle: "owner.example" },
  );
  assert.match(html, /transition:chat\.bsky/);
  assert.match(html, /Call chat\.bsky service methods\./);
});
