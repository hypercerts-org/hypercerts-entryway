import assert from "node:assert/strict";
import { test } from "node:test";
import { createConsent } from "../../../dist/src/features/oauth-authorization/consent.mjs";
import { consentClientText } from "../../../tests/support/consent-markup.mjs";

const render = async (flow) =>
  (
    await createConsent({ flows: {} }).consentForm(
      { id: "flow", parameters: { scope: "atproto" }, ...flow },
      { csrf: "token" },
      { did: "did:plc:example", handle: "owner.example" },
    )
  ).body;

test("consent hides an untrusted client's declared name and prints its address", async () => {
  const clientId = "https://evil.example/c.json?a=1&b=2";
  // The last shape is a flow stored by a release that kept only `clientName`.
  for (const extra of [
    { client: { trusted: false, name: "Bluesky" } },
    { client: { trusted: false, name: "Bluesky", logoUri: "https://x/l.png" } },
    { clientName: "Bluesky" },
  ]) {
    const html = await render({ clientId, ...extra });
    assert.match(consentClientText(html), /^An application wants to /);
    assert.match(
      consentClientText(html),
      /Application address: https:\/\/evil\.example\/c\.json\?a=1&b=2/,
    );
    assert.doesNotMatch(html, /Bluesky/);
  }
});

test("consent shows a trusted client's name with its address", async () => {
  const clientId = "https://partner.example/c.json";
  const named = consentClientText(
    await render({ clientId, client: { trusted: true, name: "Partner App" } }),
  );
  assert.match(named, /^Partner App wants to /);
  assert.match(
    named,
    /Application address: https:\/\/partner\.example\/c\.json/,
  );
  assert.match(
    consentClientText(
      await render({ clientId, client: { trusted: true, name: "  " } }),
    ),
    /^An application wants to /,
  );
});

test("consent describes a loopback client as an application on the device", async () => {
  const text = consentClientText(
    await render({
      clientId:
        "http://localhost?redirect_uri=http%3A%2F%2F127.0.0.1%2F&scope=atproto",
      client: { trusted: false, name: "Mine" },
    }),
  );
  assert.match(text, /^An application on your device wants to /);
  assert.match(
    text,
    /http:\/\/localhost\/\?redirect_uri=http%3A%2F%2F127\.0\.0\.1%2F&scope=atproto/,
  );
});

test("consent prints the parsed address and emphasizes the real host", async () => {
  const homograph = await render({ clientId: "https://b\u0455ky.app/c.json" });
  assert.match(
    consentClientText(homograph),
    /https:\/\/xn--bky-fhd\.app\/c\.json/,
  );
  const bidi = await render({
    clientId: "https://client.example/c.json?x=\u202E",
  });
  assert.match(consentClientText(bidi), /%E2%80%AE/);
  // Neither the row nor the technical details carry the raw character.
  assert.ok(!bidi.includes("\u202E"));
  const subdomain = await render({
    clientId: "https://bsky.app.evil.example/https://bsky.app/c.json",
  });
  assert.match(subdomain, /<b>bsky\.app\.evil\.example<\/b>/);
  assert.doesNotMatch(subdomain, /<code>\s|\s<\/code>/);
});

test("consent prints a very long client ID in full", async () => {
  const path = `/${"a".repeat(3000)}`;
  assert.ok(
    consentClientText(
      await render({ clientId: `https://client.example${path}` }),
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

// The consent page, as /auth/select and the remembered-account paths render
// it, with its text stripped of markup for word-order checks.
async function consentPage(
  flow,
  account = { did: "did:plc:example", handle: "alice.example" },
  options,
) {
  const { consentForm } = createConsent({ flows: {} });
  const page = await consentForm(flow, { csrf: "token" }, account, options);
  const plain = (html) => {
    let text = "";
    let insideTag = false;
    for (const ch of html) {
      if (ch === "<") insideTag = true;
      else if (ch === ">") insideTag = false;
      else if (!insideTag) text += ch;
    }
    return text
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  };
  return { ...page, text: plain(page.body) };
}

test("consent shows the reference's rows for the four scopes of the feedback, in order and wording", async () => {
  const page = await consentPage({
    id: "flow",
    clientId: "https://certified.app/.well-known/oauth-client-metadata.json",
    parameters: {
      scope: "atproto transition:generic identity:handle account:email",
    },
  });
  assert.equal(page.title, "Authorize");
  // The consent card is an authorize screen and carries the terms links.
  assert.deepEqual(page.policy, { screen: "authorize", terms: true });
  const expected = [
    "wants to access your account",
    "Email",
    "Read your account's email address",
    "Identity",
    "Change your @handle",
    "Bluesky",
    "Manage your profile, posts, likes and follows as well as read your private preferences",
    "Repository",
    "Create, update, and delete any public data linked to your account",
    "Authenticate",
    "Perform authenticated actions towards any service on your behalf",
    "Subject to the app's terms of service and privacy policy.",
    "Authorize",
    "Deny access",
    "Back",
  ];
  let at = 0;
  for (const fragment of expected) {
    const found = page.text.indexOf(fragment, at);
    assert.ok(found >= 0, `${fragment} after ${expected[at]} in ${page.text}`);
    at = found + fragment.length;
  }
  assert.match(
    page.body,
    /Grant access to your account:\s*<span class="consent-account">@alice\.example<\/span>/,
  );
  // An untrusted application is anonymous; its host stands out in the address.
  assert.match(page.body, /<b>certified\.app<\/b>/);
  assert.match(
    consentClientText(page.body),
    /^An application wants to .* Application address: https:\/\/certified\.app\/\.well-known\/oauth-client-metadata\.json$/,
  );
  // No dangerous access: no acknowledgment; and no Back-less request.
  assert.doesNotMatch(page.body, /name="acknowledge"/);
  assert.match(page.body, /formaction="\/auth\/choose"/);
  for (const value of ["approve", "deny"])
    assert.match(page.body, new RegExp(`name="decision" value="${value}"`));
  assert.match(page.body, /name="decision" value="deny" formnovalidate/);
  assert.match(page.body, /data-busy-label="Authorizing…">Authorize</);
  assert.match(page.body, /class="learn-more"/);
});

test("consent retains every scope no row covers, in a row and in the technical details", async () => {
  const scope =
    "atproto repo:app.bsky.feed.post?action=create rpc:com.example.write?aud=* space:*?authority=*&action=read_self unknown:scope blob:image/*";
  const page = await consentPage({
    id: "flow",
    clientId: "client-id",
    parameters: { scope },
  });
  // Rows in the reference's order: Bluesky, Authenticate, Spaces, then the rest.
  const order = ["Bluesky", "Authenticate", "Spaces", "Other permissions"];
  let at = 0;
  for (const title of order) {
    const found = page.text.indexOf(title, at);
    assert.ok(found >= 0, `${title} in order`);
    at = found;
  }
  assert.match(page.text, /com\.example\.write/);
  assert.match(page.text, /Any service/);
  assert.match(page.text, /All spaces on the network/);
  assert.match(page.body, /data-badge="read-own"/);
  assert.match(page.text, /A permission this screen does not recognize\./);
  assert.match(page.body, /<code>unknown:scope<\/code>/);
  // The raw scope, verbatim, in the details.
  assert.match(
    page.body,
    /<pre>atproto repo:app\.bsky\.feed\.post\?action=create /,
  );
  // The details print the client ID the same way the row does.
  assert.match(
    page.body,
    /<pre>(?:<!--[^>]*-->)*client-id(?:<!--[^>]*-->)*<\/pre>/,
  );
  assert.match(page.body, /<pre>did:plc:example<\/pre>/);
  // Spaces across the network are dangerous: the acknowledgment is asked.
  assert.match(page.body, /name="acknowledge" value="acknowledged" required/);
  assert.match(page.text, /Every space and all of your personal data/);
  assert.match(
    page.text,
    /I trust this app with sensitive access to my account/,
  );
  // A client ID that is not a URL is shown as it is.
  assert.match(consentClientText(page.body), /Application address: client-id$/);
});

test("consent links only https terms, offers the email switch only without transition scopes, and no Back with a PAR hint", async () => {
  const client = {
    trusted: true,
    name: "Example Client",
    tosUri: "http://client.example/tos",
    policyUri: "https://client.example/privacy",
  };
  const granular = await consentPage({
    id: "flow",
    clientId: "https://client.example/client-metadata.json",
    client,
    parameters: {
      scope: "atproto account:email identity:handle",
      login_hint: "alice.example",
    },
  });
  assert.match(granular.body, /Example Client/);
  assert.doesNotMatch(granular.body, /href="http:/);
  assert.match(
    granular.body,
    /href="https:\/\/client\.example\/privacy" rel="nofollow noopener"/,
  );
  assert.match(
    granular.body,
    /<span>terms of service<\/span>|>\s*terms of service\s*</,
  );
  assert.match(
    granular.body,
    /type="checkbox" class="permission-switch" role="switch" name="email" value="share" aria-label="Share email" checked/,
  );
  assert.match(
    granular.body,
    /<input type="hidden" name="scope-email" value="offer"\/>/,
  );
  assert.doesNotMatch(granular.body, /formaction="\/auth\/choose"/);

  const legacy = await consentPage({
    id: "flow",
    clientId: "https://client.example",
    client: { trusted: false, name: "Example Client" },
    parameters: { scope: "atproto transition:chat.bsky transition:email" },
  });
  assert.match(legacy.text, /Chat\s*Read and send messages/);
  assert.doesNotMatch(legacy.body, /permission-switch|scope-email/);
  assert.match(legacy.body, /formaction="\/auth\/choose"/);
  // An untrusted client's declared name is never shown.
  assert.doesNotMatch(legacy.body, /Example Client/);
  assert.match(
    consentClientText(legacy.body),
    /^An application wants to .* Application address: https:\/\/client\.example\/$/,
  );
});

test("a trusted client's declared name is escaped on the consent page", async () => {
  const page = await consentPage({
    id: "flow",
    clientId: "https://client.example/client-metadata.json",
    client: { trusted: true, name: "<client>" },
    parameters: { scope: "atproto transition:generic" },
  });
  // The name is text, never markup: its opening bracket is escaped.
  assert.match(page.body, /&lt;client(?:&gt;|>)/);
  assert.doesNotMatch(page.body, /<client>/);
});

test("each details button is named after its row, and a missing acknowledgment shows above the buttons", async () => {
  const page = await consentPage(
    {
      id: "flow",
      clientId: "https://client.example/metadata.json",
      parameters: { scope: "atproto identity:* transition:chat.bsky" },
    },
    undefined,
    { error: "Confirm that you trust this app before you authorize it." },
  );
  const names = [
    ...page.body.matchAll(/aria-label="(Expand details:[^"]*)"/g),
  ].map(([, name]) => name);
  // The Chat row has no details for this request, so it has no button.
  assert.deepEqual(names, ["Expand details: Identity"]);
  const acknowledge = page.body.indexOf('name="acknowledge"');
  const error = page.body.indexOf(
    'class="flash-msg error consent-error" role="alert"',
  );
  assert.match(
    page.text,
    /Confirm that you trust this app before you authorize it\./,
  );
  const buttons = page.body.indexOf('class="consent-buttons"');
  assert.ok(acknowledge > 0 && acknowledge < error && error < buttons);
});
