import assert from "node:assert/strict";
import test from "node:test";
import {
  fleetAdmin,
  hostCheckOf,
  refuseConsoleAccount,
} from "../../dist/src/accounts/admin-audit.js";

const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const withRole = async () => fleetAdmin(DID);
const withoutRole = async () => null;

test("a change that is not known is refused for an account with a role in the console", async () => {
  for (const change of ["admin-new-change", "toString", undefined]) {
    await assert.rejects(refuseConsoleAccount(change, DID, withRole), {
      status: 403,
      error: "Forbidden",
    });
    await refuseConsoleAccount(change, DID, withoutRole);
  }
  await refuseConsoleAccount("admin-takedown", DID, withRole);
});

test("a caller that does not say who acts is refused, with or without the check", () => {
  const authorizeChange = async () => {};
  for (const authority of [
    {},
    { hostScoped: true },
    { authorizeHosts: async () => {} },
    { hostScoped: true, authorizeChange },
  ])
    assert.throws(() => hostCheckOf(authority, "authorizeChange"), {
      status: 403,
      error: "Forbidden",
    });
});
