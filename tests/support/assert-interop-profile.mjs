// The profile passes: the probe's empty moderation subject reaches the route and
// is refused as invalid. A present route still needs lifecycle validation, which
// the registry-existing-pds journey covers.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
const [path, rawExit, output] = process.argv.slice(2);
const profile = JSON.parse(readFileSync(path, "utf8"));
assert.equal(Number(rawExit), 0, "Unexpected interop-profile exit");
assert.equal(profile.moderation.result, "REQUIRES_LIFECYCLE_VALIDATION");
assert.equal(profile.moderation.status, 400);
assert.equal(profile.pdsVersion, "0.7.1");
assert.equal(profile.descriptions.length, 3);
for (const description of profile.descriptions) {
  assert.equal(description.status, 200);
  assert.ok(
    Array.isArray(description.domains) && description.domains.length > 0,
  );
}
writeFileSync(
  output,
  JSON.stringify(
    {
      rawExit: Number(rawExit),
      moderation: {
        status: profile.moderation.status,
        result: profile.moderation.result,
      },
    },
    null,
    2,
  ),
);
