import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { mountChangePasswordRoute } from "../../../dist/src/features/account-settings/change-password-route.js";

test("the well-known change-password URL redirects to the account password page", async (t) => {
  const app = express();
  mountChangePasswordRoute({ app });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  const response = await fetch(
    `http://127.0.0.1:${port}/.well-known/change-password`,
    { redirect: "manual" },
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/account/manage/password");
  const other = await fetch(
    `http://127.0.0.1:${port}/.well-known/change-password`,
    { method: "POST", redirect: "manual" },
  );
  assert.equal(other.status, 404);
});
