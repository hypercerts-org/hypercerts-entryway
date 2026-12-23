import assert from "node:assert/strict";
import test from "node:test";
import {
  PRIVACY_POLICY_URL,
  TERMS_OF_SERVICE_URL,
  readLegalLinks,
} from "../../../dist/src/accounts/legal-links.js";
import { createRuntimeSettingsStore } from "../../../dist/src/database/drizzle/runtime-settings-store.js";
import { openTestDatabase } from "../../../tests/support/database-fixture.mjs";
import { HttpError } from "../../../dist/src/http/http-error.mjs";
import {
  LEGAL_LINKS_INVALID,
  readLegalLinkForm,
  storedLegalLink,
} from "../../../dist/src/features/admin/legal-links-form.js";
import { renderClientsSettingsPage } from "../../../dist/ssr/admin.js";

const TERMS = "https://certified.app/terms";

/** The value of each legal link field on a rendered Clients & Settings page. */
function fieldValues(html) {
  const section = html.match(
    /<section[^>]*aria-labelledby="legal-links-heading"[\s\S]*?<\/section>/,
  )?.[0];
  assert.ok(section);
  assert.equal(section.match(/<form /g)?.length, 1, "one form");
  assert.match(section, /action="\/admin\/clients\/legal-links"/);
  return Object.fromEntries(
    [...section.matchAll(/<input [^>]*>/g)]
      .map(([input]) => input)
      .filter(
        (input) =>
          input.includes(`name="${TERMS_OF_SERVICE_URL}"`) ||
          input.includes(`name="${PRIVACY_POLICY_URL}"`),
      )
      .map((input) => [
        input.match(/name="([^"]+)"/)[1],
        input.match(/value="([^"]*)"/)[1],
      ]),
  );
}
const PRIVACY = "https://certified.app/privacy";
const form = (termsOfServiceUrl = "", privacyPolicyUrl = "") => ({
  [TERMS_OF_SERVICE_URL]: termsOfServiceUrl,
  [PRIVACY_POLICY_URL]: privacyPolicyUrl,
});

test("the legal links form refuses anything but plain https URLs", () => {
  for (const value of [
    "http://certified.app/terms",
    "ftp://certified.app/terms",
    "https://user:pass@certified.app/terms",
    "certified.app/terms",
    `https://certified.app/${"a".repeat(2048)}`,
    "https://certified.app/ter\r\nms",
    "https://certified.app/with space",
    "https://certified.app/\u0000",
  ])
    for (const fields of [form(value), form("", value)])
      assert.throws(
        () => readLegalLinkForm(fields),
        (error) =>
          error instanceof HttpError &&
          error.status === 400 &&
          error.error === "InvalidRequest" &&
          error.message === LEGAL_LINKS_INVALID,
        JSON.stringify(fields),
      );
  assert.deepEqual(
    readLegalLinkForm(form(" https://a.example/t ", " https://b.example/p ")),
    {
      settings: {
        [TERMS_OF_SERVICE_URL]: "https://a.example/t",
        [PRIVACY_POLICY_URL]: "https://b.example/p",
      },
      notice: "Updated the terms of service and privacy policy links.",
    },
  );
});

test("both links, one link or none: a blank field removes its setting and one alone is saved with a notice", () => {
  const both = readLegalLinkForm(form(TERMS, PRIVACY));
  assert.deepEqual(both.settings, {
    [TERMS_OF_SERVICE_URL]: TERMS,
    [PRIVACY_POLICY_URL]: PRIVACY,
  });
  assert.doesNotMatch(both.notice, /hidden|hide/);

  const termsOnly = readLegalLinkForm(form(TERMS));
  assert.deepEqual(termsOnly.settings, {
    [TERMS_OF_SERVICE_URL]: TERMS,
    [PRIVACY_POLICY_URL]: null,
  });
  assert.match(
    termsOnly.notice,
    /hide the terms line until both links are set/,
  );
  const privacyOnly = readLegalLinkForm(form("", PRIVACY));
  assert.deepEqual(privacyOnly.settings, {
    [TERMS_OF_SERVICE_URL]: null,
    [PRIVACY_POLICY_URL]: PRIVACY,
  });
  assert.match(
    privacyOnly.notice,
    /hide the terms line until both links are set/,
  );

  const none = readLegalLinkForm(form());
  assert.deepEqual(none.settings, {
    [TERMS_OF_SERVICE_URL]: null,
    [PRIVACY_POLICY_URL]: null,
  });
  assert.match(none.notice, /Removed/);
});

test("pages see both links only when both are set, as the form saved them", async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const store = createRuntimeSettingsStore(db);
  await store.updateSettings(readLegalLinkForm(form(TERMS)).settings, null);
  assert.equal(await readLegalLinks(store), undefined);
  await store.updateSettings(
    readLegalLinkForm(form("", PRIVACY)).settings,
    null,
  );
  // The second save replaced the pair rather than adding to it.
  assert.equal(await readLegalLinks(store), undefined);
  await store.updateSettings(
    readLegalLinkForm(form(TERMS, PRIVACY)).settings,
    null,
  );
  assert.deepEqual(await readLegalLinks(store), {
    termsOfServiceUrl: TERMS,
    privacyPolicyUrl: PRIVACY,
  });
  await store.updateSettings(readLegalLinkForm(form()).settings, null);
  assert.equal(await readLegalLinks(store), undefined);
});

test("the Admin page shows one form with both links and says when the line is hidden", () => {
  const props = {
    csrf: "c",
    clients: [],
    settings: [],
    handleModes: ["picker"],
    defaultHandleMode: "picker",
  };
  const html = (termsOfServiceUrl, privacyPolicyUrl) =>
    renderClientsSettingsPage({ ...props, termsOfServiceUrl, privacyPolicyUrl })
      .body;
  const both = html(TERMS, PRIVACY);
  assert.match(
    both,
    /Status: <strong>Shown on sign-in and consent pages<\/strong>/,
  );
  assert.deepEqual(fieldValues(both), {
    [TERMS_OF_SERVICE_URL]: TERMS,
    [PRIVACY_POLICY_URL]: PRIVACY,
  });
  assert.doesNotMatch(both, /Hidden until both/);

  const one = html("", PRIVACY);
  assert.match(one, /Hidden until both links are set/);
  assert.deepEqual(fieldValues(one), {
    [TERMS_OF_SERVICE_URL]: "",
    [PRIVACY_POLICY_URL]: PRIVACY,
  });
  assert.doesNotMatch(html("", ""), /Hidden until both/);
  // A stored value a page could not use is shown blank, never as a live link.
  assert.equal(storedLegalLink("http://certified.app/terms"), "");
  assert.equal(storedLegalLink(TERMS), TERMS);
  assert.equal(storedLegalLink(undefined), "");
});
