import assert from "node:assert/strict";
import { test } from "node:test";
import { createDeletionActions } from "../../../dist/src/features/account-deletion/actions.mjs";
import { renderLifecyclePanel } from "../../../dist/ssr/account-deletion.js";
import { HttpError } from "../../../dist/src/http/http-error.mjs";

const account = {
  did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
  handle: "alice.test",
};
const DUE = "2027-01-22T10:15:30.000Z";
const WHEN = "2027-01-22 10:15 UTC";

function harness(security, { pending = false } = {}) {
  const actions = createDeletionActions({
    security: {
      summary: async () => ({ passwordEnabled: true }),
      scheduledDeletionDate: async () => DUE,
      ...security,
    },
    console: { needed() {} },
    accounts: { ownership: { pendingExternal: async () => pending } },
  });
  const run = async (name, body) => {
    const res = {
      statusCode: 200,
      set() {
        return this;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      type() {
        return this;
      },
      send(html) {
        this.html = html;
        return this;
      },
    };
    const value = (field) => String(body[field] ?? "").trim();
    await actions[name]({
      req: { body },
      res,
      account,
      principal: { did: account.did },
      browser: { csrf: "csrf" },
      accountContext: { did: account.did },
      value,
      token: () => value("token"),
    });
    return res;
  };
  return { run };
}

const confirmBody = {
  confirm: account.handle,
  challengeId: "challenge-1",
  when: WHEN,
  token: "12345678",
  password: "typed password",
};

test("a wrong handle asks for no code", async () => {
  let asked = 0;
  const { run } = harness({
    requestScheduledDeletion: async () => asked++,
  });
  await assert.rejects(
    run("delete-later", { confirm: "someone.else", days: "30" }),
    { error: "ConfirmationRequired" },
  );
  assert.equal(asked, 0);
});

test("the code step shows the date chosen for the code, not a posted one", async () => {
  const { run } = harness({
    requestScheduledDeletion: async (_principal, { days }) => {
      assert.equal(days, 90);
      return { challengeId: "challenge-1", deleteAfter: DUE };
    },
  });
  const res = await run("delete-later", {
    confirm: account.handle,
    days: "90",
    when: "2020-01-01 00:00 UTC",
  });
  assert.equal(res.statusCode, 200);
  assert.ok(res.html.includes(`<strong>${WHEN}</strong>`));
  assert.ok(!res.html.includes("2020-01-01"));
  assert.ok(res.html.includes('action="/account/delete-later-confirm"'));
});

const inputTag = (html, name) =>
  new RegExp(`<input[^>]*name="${name}"[^>]*>`).exec(html)[0];

test("a failed entry shows the code step again and marks only the field it is about", async () => {
  for (const [error, status, marked, text] of [
    [
      new HttpError(400, "InvalidToken", "Invalid or already used token"),
      400,
      "token",
      "The code is wrong or was already used",
    ],
    [
      new HttpError(403, "InvalidPassword", "Current password is required"),
      403,
      "password",
      "The password is wrong",
    ],
    [
      new HttpError(429, "RateLimitExceeded", "Too many attempts"),
      429,
      undefined,
      "Wait a few minutes",
    ],
  ]) {
    const { run } = harness({
      scheduleDeletion: async () => {
        throw error;
      },
    });
    const res = await run("delete-later-confirm", confirmBody);
    assert.equal(res.statusCode, status);
    assert.ok(res.html.includes(text), error.error);
    assert.ok(res.html.includes('role="alert"'));
    for (const name of ["token", "password"]) {
      const tag = inputTag(res.html, name);
      const isMarked = name === marked;
      assert.equal(tag.includes('aria-invalid="true"'), isMarked, name);
      assert.equal(
        tag.includes('aria-describedby="deletion-error"'),
        isMarked,
        name,
      );
    }
    assert.ok(res.html.includes('action="/account/delete-later-confirm"'));
    assert.ok(res.html.includes('value="challenge-1"'));
    assert.ok(res.html.includes(`<strong>${WHEN}</strong>`));
    assert.ok(!res.html.includes("typed password"));
  }
});

test("a failed retry never trusts a posted date or switches to immediate deletion", async () => {
  for (const [body, storedDate, expectedText] of [
    [
      { ...confirmBody, when: "2020-01-01 00:00 UTC" },
      DUE,
      `<strong>${WHEN}</strong>`,
    ],
    [{ ...confirmBody, when: "" }, null, "the scheduled date"],
  ]) {
    const { run } = harness({
      scheduledDeletionDate: async () => storedDate,
      scheduleDeletion: async () => {
        throw new HttpError(
          400,
          "InvalidToken",
          "Invalid or already used token",
        );
      },
    });
    const res = await run("delete-later-confirm", body);
    assert.equal(res.statusCode, 400);
    assert.ok(res.html.includes('action="/account/delete-later-confirm"'));
    assert.ok(!res.html.includes('action="/account/delete-confirm"'));
    assert.ok(res.html.includes("Schedule deletion"));
    assert.ok(!res.html.includes("Permanently delete account"));
    assert.ok(res.html.includes(expectedText));
    assert.ok(!res.html.includes("2020-01-01"));
  }
});

test("an expired code ends the flow and says nothing changed", async () => {
  const { run } = harness({
    scheduleDeletion: async () => {
      throw new HttpError(400, "ExpiredToken", "This token has expired");
    },
  });
  await assert.rejects(run("delete-later-confirm", confirmBody), {
    error: "ExpiredToken",
    message: /nothing was changed.*schedule the deletion again/,
  });
});

test("a used code with a change waiting for recovery is not shown as a wrong code", async () => {
  const { run } = harness(
    {
      scheduleDeletion: async () => {
        throw new HttpError(
          400,
          "InvalidToken",
          "Invalid or already used token",
        );
      },
    },
    { pending: true },
  );
  await assert.rejects(run("delete-later-confirm", confirmBody), {
    error: "InvalidToken",
  });
});

test("scheduling shows the date the operation returned, not the posted one", async () => {
  const received = [];
  const { run } = harness({
    scheduleDeletion: async (_principal, input) => {
      received.push(input);
      return { deleteAfter: DUE };
    },
  });
  const res = await run("delete-later-confirm", {
    ...confirmBody,
    when: "2020-01-01 00:00 UTC",
  });
  assert.deepEqual(received, [
    { token: "challenge-1.12345678", password: "typed password" },
  ]);
  assert.ok(res.html.includes(`<strong>${WHEN}</strong>`));
  assert.ok(!res.html.includes("2020-01-01"));
});

test("the lifecycle panel shows a scheduled date only for a deactivated account", () => {
  const panel = (status, deleteAfter) =>
    renderLifecyclePanel({
      csrf: "csrf",
      did: account.did,
      status,
      deleteAfter,
      delays: [7, 30, 90],
    }).body;
  assert.ok(panel("deactivated", DUE).includes(`<strong>${WHEN}</strong>`));
  assert.ok(
    panel("deactivated", DUE).includes(
      "The new date replaces the current one.",
    ),
  );
  assert.ok(!panel("active", DUE).includes(WHEN));
  assert.ok(
    !panel("active", DUE).includes("The new date replaces the current one."),
  );
  assert.ok(!panel("deactivated", undefined).includes("will be deleted after"));
});

test("the panel says app passwords are removed and not restored by reactivating", () => {
  const html = renderLifecyclePanel({
    csrf: "csrf",
    did: account.did,
    status: "active",
    delays: [7, 30, 90],
  }).body;
  assert.ok(html.includes("app passwords are removed"));
  assert.ok(
    html.includes("Reactivating the account does not restore app passwords"),
  );
});
