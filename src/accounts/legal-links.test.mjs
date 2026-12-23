import assert from "node:assert/strict";
import test from "node:test";
import {
  isLegalUrl,
  PRIVACY_POLICY_URL,
  readLegalLinks,
  TERMS_OF_SERVICE_URL,
} from "../../dist/src/accounts/legal-links.js";

const terms = "https://example.org/legal/terms";
const privacy = "https://example.org/legal/privacy";

test("a legal link is an absolute https URL without credentials, spaces or control characters", () => {
  for (const value of [terms, "https://example.org:8443/a?b=c#d"])
    assert.equal(isLegalUrl(value), true, value);
  for (const value of [
    "http://example.org/terms",
    "//example.org/terms",
    "/terms",
    "example.org/terms",
    "https://user:secret@example.org/terms",
    "https://user@example.org/terms",
    "javascript:alert(1)",
    "https://example.org/with space",
    "https://example.org/ter\r\nms",
    "https://example.org/\u0000",
    "https://example.org/\u007f",
    `https://example.org/${"a".repeat(2048)}`,
    "",
    null,
    undefined,
    42,
  ])
    assert.equal(isLegalUrl(value), false, String(value));
});

test("both links are returned together, or neither", async () => {
  const store = (settings) => ({
    getSetting: async (key) => settings[key],
  });
  assert.deepEqual(
    await readLegalLinks(
      store({ [TERMS_OF_SERVICE_URL]: terms, [PRIVACY_POLICY_URL]: privacy }),
    ),
    {
      termsOfServiceUrl: terms,
      privacyPolicyUrl: privacy,
    },
  );
  // A missing, partial, malformed or insecure setting hides the whole line.
  for (const settings of [
    {},
    { [TERMS_OF_SERVICE_URL]: terms },
    { [PRIVACY_POLICY_URL]: privacy },
    {
      [TERMS_OF_SERVICE_URL]: terms,
      [PRIVACY_POLICY_URL]: "http://example.org/privacy",
    },
    {
      [TERMS_OF_SERVICE_URL]: "https://user:pw@example.org/terms",
      [PRIVACY_POLICY_URL]: privacy,
    },
    { [TERMS_OF_SERVICE_URL]: "not a url", [PRIVACY_POLICY_URL]: privacy },
  ])
    assert.equal(await readLegalLinks(store(settings)), undefined);
  // A deployment without a settings store has no links either.
  assert.equal(await readLegalLinks(), undefined);
});
