import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript6";
import { forkOrigin } from "./outgoing-moover-gate.mjs";
import { forkSurface } from "./outgoing-moover-fork-surface.mjs";
import {
  awaitSignInRefused,
  openForkSignIn,
  resumeThroughFork,
  runStage,
  signInThroughFork,
  stageWizardToReview,
  submitSignInIdentifier,
} from "./outgoing-moover-drivers.mjs";
import {
  createPreflightLedger,
  isStepToken,
  parsePreflightReceiptLine,
} from "./outgoing-moover-preflight.mjs";

const { ui } = forkSurface;
const driversUrl = new URL("./outgoing-moover-drivers.mjs", import.meta.url);
const driversSource = readFileSync(driversUrl, "utf8");

const issuer = "https://entryway.atmosbox.internal";
const identity = {
  handle: "web-abc.entryway.atmosbox.test",
  email: "outward-source-abc@example.test",
  did: "did:plc:abcdefghijklmnopqrstuvwx",
};
const access = { entrywayUrl: issuer, mailpitUrl: "https://mailpit.example" };
const moveTargetOrigin = "https://pds3.atmosbox.test";

// A page that records every locator it is asked for and every action taken on
// one, in order. It decides nothing about the fork: the two answers a driver
// branches on are options.
function fakePage({ notice = true, emailForm = true } = {}) {
  const log = [];
  const stages = { url: `${issuer}/login` };
  const node = (path) => {
    const child = (kind, ...args) =>
      node(
        `${path} > ${kind}(${args.map((arg) => (arg instanceof RegExp ? String(arg) : JSON.stringify(arg))).join(",")})`,
      );
    const act =
      (kind) =>
      async (...args) => {
        log.push({
          kind,
          path,
          args: args.filter((arg) => typeof arg !== "function"),
        });
        if (kind === "count")
          return path.includes(ui.wizard.spacesNotice.selector)
            ? Number(notice)
            : 0;
        if (kind === "isVisible") return emailForm;
        if (kind === "inputValue") return identity.did;
        return undefined;
      };
    return {
      path,
      locator: (selector) => child("locator", selector),
      getByRole: (role, options) => child("getByRole", role, options),
      getByText: (text, options) => child("getByText", text, options),
      getByLabel: (label) => child("getByLabel", label),
      filter: (options) => child("filter", Object.keys(options)),
      or: (other) => node(`${path} or ${other.path}`),
      first: () => child("first"),
      count: act("count"),
      click: act("click"),
      fill: act("fill"),
      waitFor: act("waitFor"),
      evaluate: act("evaluate"),
      isVisible: act("isVisible"),
      inputValue: act("inputValue"),
    };
  };
  const root = node("page");
  return {
    ...root,
    log,
    goto: async (url) => {
      log.push({ kind: "goto", path: "page", args: [url] });
      return { status: () => 200 };
    },
    waitForURL: async () => {
      // The first wait is for the issuer, the second for the fork callback.
      stages.url =
        stages.url === `${issuer}/login` &&
        !log.some(({ kind }) => kind === "waitForURL")
          ? `${issuer}/oauth/authorize`
          : `${forkOrigin}/moover`;
      log.push({ kind: "waitForURL", path: "page", args: [] });
    },
    reload: async () => log.push({ kind: "reload", path: "page", args: [] }),
    url: () => stages.url,
  };
}

const recordSteps = () => {
  const steps = [];
  return { steps, step: (name) => steps.push(name) };
};

function withMailpit(t) {
  const created = new Date(Date.now() + 60_000).toISOString();
  t.mock.method(globalThis, "fetch", async (url) =>
    new URL(url).pathname === "/api/v1/search"
      ? Response.json({
          messages: [
            { ID: "m1", To: [{ Address: identity.email }], Created: created },
          ],
        })
      : Response.json({
          ID: "m1",
          To: [{ Address: identity.email }],
          Created: created,
          Text: "Your code is 12345678",
        }),
  );
}

const touched = (page) => page.log.map(({ path }) => path).join("\n");
const clicked = (page) =>
  page.log.filter(({ kind }) => kind === "click").map(({ path }) => path);

const neverPressed = [
  ...ui.neverPress.filter((entry) => entry.selector).map((e) => e.selector),
  ui.wizard.moveSubmit.namePrefix,
];
function assertNeverPressed(page) {
  for (const path of clicked(page))
    for (const forbidden of neverPressed)
      assert.ok(!path.includes(forbidden), `pressed ${forbidden}`);
}

test("sign-in presses continue-without-spaces and never sign-in-again", async (t) => {
  withMailpit(t);
  const page = fakePage();
  const { steps, step } = recordSteps();
  await signInThroughFork(page, { access, identity, step });
  const presses = clicked(page);
  assert.ok(
    presses.some((path) =>
      path.includes(ui.wizard.continueWithoutSpaces.selector),
    ),
  );
  assert.ok(
    presses.some((path) => path.includes(ui.wizard.step1Next.selector)),
  );
  assertNeverPressed(page);
  assert.ok(
    !touched(page).includes(ui.neverPress[0].selector),
    "sign-in-again is not even located",
  );
  assert.ok(steps.every(isStepToken));
  assert.equal(steps[0], "await-fork-page-load");
  assert.equal(steps.at(-1), "await-fork-account-chip-visible");
});

test("sign-in without the notice advances without pressing a Spaces control", async (t) => {
  withMailpit(t);
  const page = fakePage({ notice: false });
  const { step } = recordSteps();
  await signInThroughFork(page, { access, identity, step });
  assert.deepEqual(
    clicked(page).filter((path) =>
      path.includes(ui.wizard.continueWithoutSpaces.selector),
    ),
    [],
  );
});

test("sign-in skips the email form when the issuer shows the code form", async (t) => {
  withMailpit(t);
  const page = fakePage({ emailForm: false });
  const { steps, step } = recordSteps();
  await signInThroughFork(page, { access, identity, step });
  assert.ok(!steps.includes("await-send-code-clicked"));
  assert.ok(steps.includes("await-code-form-visible"));
});

test("sign-in enters the code without placing it in a locator or step", async (t) => {
  withMailpit(t);
  const page = fakePage();
  const { steps, step } = recordSteps();
  await signInThroughFork(page, { access, identity, step });
  const entry = page.log.find(
    ({ kind, path }) =>
      kind === "evaluate" && path.includes(ui.issuer.signInCode.text),
  );
  assert.ok(entry, "the code goes through evaluate on the labelled field");
  assert.ok(!steps.some((name) => name.includes("12345678")));
  assert.ok(!touched(page).includes("12345678"));
});

test("resume reloads, checks no sign-in form, and continues without Spaces", async () => {
  const page = fakePage();
  const { steps, step } = recordSteps();
  await resumeThroughFork(page, { identity, step });
  assert.equal(page.log[0].kind, "reload");
  assert.ok(
    page.log.some(
      ({ kind, path }) =>
        kind === "count" && path.includes(ui.signIn.handleField.selector),
    ),
  );
  assert.deepEqual(steps.slice(0, 2), [
    "await-reload",
    "await-current-account-heading-visible",
  ]);
  assert.equal(steps.at(-1), "await-server-heading-visible");
  assert.ok(
    clicked(page).some((path) =>
      path.includes(ui.wizard.continueWithoutSpaces.selector),
    ),
  );
  assertNeverPressed(page);
});

test("staging reaches the review step and only waits for the move button", async () => {
  const page = fakePage();
  const { steps, step } = recordSteps();
  await stageWizardToReview(page, { moveTargetOrigin, step });
  const waited = page.log.filter(({ kind }) => kind === "waitFor");
  const moveWait = waited.at(-1);
  assert.match(moveWait.path, /getByRole\("button"/);
  assert.ok(moveWait.path.includes("MOOve to pds3.atmosbox.test"));
  assert.deepEqual(moveWait.args, [{ state: "visible" }]);
  assertNeverPressed(page);
  assert.deepEqual(
    clicked(page).map((path) => path.replace(/^page > /, "")),
    [ui.wizard.step2Next.selector, ui.wizard.step3Next.selector].map(
      (selector) => `locator(${JSON.stringify(selector)})`,
    ),
  );
  // The picker must have detached before Next is pressed.
  const detached = page.log.findIndex(
    ({ kind, args }) => kind === "waitFor" && args[0]?.state === "detached",
  );
  const nextTwo = page.log.findIndex(
    ({ kind, path }) =>
      kind === "click" && path.includes(ui.wizard.step2Next.selector),
  );
  assert.ok(detached >= 0 && detached < nextTwo);
  assert.equal(steps.at(-1), "await-review-move-button-visible");
});

const filledValues = (page, selector) =>
  page.log
    .filter(
      ({ kind, path }) =>
        ["fill", "evaluate"].includes(kind) && path.includes(selector),
    )
    .map(({ args }) => args[0]);

test("staging without an account keeps the synthetic value policy", async () => {
  const page = fakePage();
  await stageWizardToReview(page, { moveTargetOrigin, step: () => {} });
  const [email] = filledValues(page, ui.wizard.newEmail.selector);
  const [handle] = filledValues(page, ui.wizard.newHandle.selector);
  const [password] = filledValues(page, ui.wizard.newPassword.selector);
  const [confirmation] = filledValues(
    page,
    ui.wizard.confirmNewPassword.selector,
  );
  assert.match(email, /^pre-destination-[0-9a-f-]{36}@example\.test$/);
  assert.match(handle, /^pre-[0-9a-f]{14}pds3\.atmosbox\.test$/);
  assert.match(password, /^Outward-staging-[0-9a-f-]{36}!$/);
  assert.equal(confirmation, password);
  const again = fakePage();
  await stageWizardToReview(again, { moveTargetOrigin, step: () => {} });
  assert.notEqual(filledValues(again, ui.wizard.newEmail.selector)[0], email);
});

test("staging with an account fills exactly that account", async () => {
  const account = {
    email: "named@example.test",
    handle: "named.pds3.atmosbox.test",
    password: "Named-password-1!",
  };
  const page = fakePage();
  await stageWizardToReview(page, {
    moveTargetOrigin,
    step: () => {},
    account,
  });
  assert.deepEqual(filledValues(page, ui.wizard.newEmail.selector), [
    account.email,
  ]);
  assert.deepEqual(filledValues(page, ui.wizard.newHandle.selector), [
    account.handle,
  ]);
  assert.deepEqual(filledValues(page, ui.wizard.newPassword.selector), [
    account.password,
  ]);
  assert.deepEqual(filledValues(page, ui.wizard.confirmNewPassword.selector), [
    account.password,
  ]);
});

test("staging refuses an account that is not three non-empty strings", async () => {
  const good = {
    email: "named@example.test",
    handle: "named.pds3.atmosbox.test",
    password: "Named-password-1!",
  };
  for (const account of [
    {},
    { ...good, email: "" },
    { ...good, handle: undefined },
    { ...good, password: 7 },
    { ...good, extra: "x" },
    { email: good.email, handle: good.handle },
  ]) {
    const page = fakePage();
    await assert.rejects(
      stageWizardToReview(page, {
        moveTargetOrigin,
        step: () => {},
        account,
      }),
    );
    assert.deepEqual(page.log, []);
  }
});

test("the control sign-in drivers fill, press only the sign-in submit, and check the page stayed on the fork", async () => {
  const page = fakePage();
  page.url = () => `${forkOrigin}/moover`;
  const { steps, step } = recordSteps();
  await openForkSignIn(page, { step });
  await submitSignInIdentifier(page, { identifier: identity.handle, step });
  await awaitSignInRefused(page, { step });
  assert.deepEqual(
    page.log.map(({ kind, path, args }) => [kind, path, args]),
    [
      ["goto", "page", [`${forkOrigin}/moover`]],
      [
        "waitFor",
        `page > locator(${JSON.stringify(ui.signIn.submit.selector)})`,
        [{ state: "visible" }],
      ],
      [
        "fill",
        `page > locator(${JSON.stringify(ui.signIn.handleField.selector)})`,
        [identity.handle],
      ],
      [
        "click",
        `page > locator(${JSON.stringify(ui.signIn.submit.selector)})`,
        [],
      ],
      [
        "waitFor",
        `page > locator(${JSON.stringify(ui.signIn.submit.selector)})`,
        [{ state: "visible" }],
      ],
    ],
  );
  assert.deepEqual(steps, [
    "await-fork-page-load",
    "await-sign-in-form-visible",
    "await-identifier-filled",
    "await-sign-in-submitted",
    "await-sign-in-form-restored",
  ]);
  assertNeverPressed(page);
});

test("the refused-sign-in wait is on an enabled submit, so a still-busy attempt blocks it", () => {
  assert.match(ui.signIn.submit.selector, /:enabled$/);
});

test("a sign-in that left the fork is not a refused sign-in", async () => {
  for (const url of [
    `${issuer}/oauth/authorize`,
    `${forkOrigin}/oauth/callback`,
  ]) {
    const page = fakePage();
    page.url = () => url;
    await assert.rejects(awaitSignInRefused(page, { step: () => {} }));
  }
});

test("the stage runner binds the step to the stage and marks the result", async () => {
  const ledger = createPreflightLedger();
  const value = await runStage(ledger, "fork-oauth-signin", async (step) => {
    step("await-fork-page-load");
    return 7;
  });
  assert.equal(value, 7);
  assert.deepEqual(ledger.receipts(), [
    { stage: "fork-oauth-signin", status: "passed" },
  ]);
});

test("a failing stage is marked failed at its last step and leaks no message", async () => {
  const ledger = createPreflightLedger();
  await assert.rejects(
    runStage(ledger, "fork-resume", async (step) => {
      step("await-reload");
      throw new Error("https://secret.example/token did:plc:leak");
    }),
    (error) => {
      assert.equal(
        error.message,
        "outgoing-preflight stage=fork-resume status=failed no-replay",
      );
      assert.equal(error.cause, undefined);
      return true;
    },
  );
  const lines = ledger.receiptLines();
  assert.ok(
    lines.includes("outgoing-preflight stage=fork-resume status=failed"),
  );
  assert.ok(
    lines.includes("outgoing-preflight failed-step=fork-resume:await-reload"),
  );
  for (const line of lines) {
    assert.ok(parsePreflightReceiptLine(line), line);
    assert.ok(!line.includes("secret"));
  }
});

test("a stage that already recorded a status keeps it when its body then throws", async () => {
  const ledger = createPreflightLedger();
  await assert.rejects(
    runStage(ledger, "fork-resume", async (step) => {
      step("await-reload");
      ledger.mark("fork-resume", "unexercised");
      throw new Error("late");
    }),
  );
  assert.deepEqual(ledger.receipts(), [
    { stage: "fork-resume", status: "unexercised" },
  ]);
});

// ---- Static checks on the source of the drivers ----

const sourceFile = ts.createSourceFile(
  "outgoing-moover-drivers.mjs",
  driversSource,
  ts.ScriptTarget.Latest,
  true,
);

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

const isStatementList = (node) =>
  ts.isBlock(node) || ts.isSourceFile(node) || ts.isCaseClause(node);

// The statement that holds `node`, directly inside a block.
function enclosingStatement(node) {
  let current = node;
  while (current.parent && !isStatementList(current.parent))
    current = current.parent;
  return current;
}

const isStepCall = (statement) => {
  if (!ts.isExpressionStatement(statement)) return false;
  const call = statement.expression;
  return (
    ts.isCallExpression(call) &&
    ts.isIdentifier(call.expression) &&
    call.expression.text === "step" &&
    call.arguments.length === 1 &&
    ts.isStringLiteral(call.arguments[0]) &&
    isStepToken(call.arguments[0].text)
  );
};

// Delegation: awaiting a call that is handed `step` is checked in the callee,
// whose own awaits must each follow a step token.
const delegatesStep = (awaited) =>
  ts.isCallExpression(awaited.expression) &&
  awaited.expression.arguments.some(
    (argument) => ts.isIdentifier(argument) && argument.text === "step",
  );

// Awaits whose statement is not directly preceded by `step("<token>")`. Only
// the stage runner, which owns the one await that runs the body, is exempt.
function unsteppedAwaits(source) {
  const bad = [];
  walk(source, (node) => {
    if (!ts.isAwaitExpression(node) || delegatesStep(node)) return;
    const owner = enclosingStatement(node);
    const siblings = owner.parent.statements;
    const previous = siblings[siblings.indexOf(owner) - 1];
    if (previous && isStepCall(previous)) return;
    const { line } = source.getLineAndCharacterOfPosition(node.getStart());
    bad.push(line + 1);
  });
  return bad;
}

test("every await in a driver follows a static step token", () => {
  // The stage runner's `await body(step)` hands the step function to the body
  // and is the one delegation outside this file's helpers.
  assert.deepEqual(unsteppedAwaits(sourceFile), []);
  assert.ok(driversSource.includes("await body(step)"));
});

test("the await analysis flags an await with no step before it", () => {
  const analyse = (text) =>
    unsteppedAwaits(
      ts.createSourceFile("probe.mjs", text, ts.ScriptTarget.Latest, true),
    );
  assert.deepEqual(analyse('step("await-a"); await a();'), []);
  assert.deepEqual(analyse("await a();"), [1]);
  assert.deepEqual(analyse('step("await-a");\nawait a();\nawait b();'), [3]);
  assert.deepEqual(analyse('step("Await-A");\nawait a();'), [2]);
  assert.deepEqual(analyse("step(name);\nawait a();"), [2]);
  assert.deepEqual(analyse('step("await-a");\nif (await a()) {}'), []);
  assert.deepEqual(analyse('step("await-a");\nif (x) {\n await a();\n}'), [3]);
  assert.deepEqual(analyse('if (x) {\n step("await-a");\n await a();\n}'), []);
});

// The only string literals a driver may carry: steps, the data of the
// synthetic staging values, window states, and the fork's wizard path (the
// surface has no route table). Everything a page is asked for comes from the
// surface.
const allowedLiterals = new Set([
  "visible",
  "detached",
  "input",
  "/moover",
  "pre-destination-",
  "@example.test",
  "pre-",
  "Outward-staging-",
  "!",
  "@",
  "-",
  "",
  "outgoing-preflight stage=",
  " status=failed no-replay",
  "passed",
  // The typeof word of the supplied-account check.
  "string",
]);

// Literals other than the argument of a `step(...)` call, which is checked
// by the await analysis. A bare role or element word such as "button" has the
// grammar of a step token, so the grammar alone cannot exempt a literal.
function stringLiterals(source) {
  const found = [];
  walk(source, (node) => {
    if (
      ts.isStringLiteral(node) &&
      ts.isCallExpression(node.parent) &&
      ts.isIdentifier(node.parent.expression) &&
      node.parent.expression.text === "step"
    )
      return;
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    )
      found.push(node.text);
  });
  return found;
}

// The one predicate for the driver source and for its negative probes.
const literalOffenders = (parsed, imports = new Set()) =>
  stringLiterals(parsed).filter(
    (text) => !imports.has(text) && !allowedLiterals.has(text),
  );

test("no selector, role, name or text literal is spelled outside the surface", () => {
  const imports = new Set();
  walk(sourceFile, (node) => {
    if (ts.isImportDeclaration(node)) imports.add(node.moduleSpecifier.text);
  });
  const offenders = literalOffenders(sourceFile, imports);
  assert.deepEqual(offenders, []);
  // The surface value of every selector a driver reaches for is not
  // reproduced verbatim in the driver source.
  for (const entry of [
    ui.signIn.handleField,
    ui.signIn.submit,
    ui.issuer.emailForm,
    ui.issuer.consentForm,
    ui.wizard.continueWithoutSpaces,
    ui.wizard.step1Next,
    ui.wizard.newPds,
    ui.wizard.reviewForm,
  ])
    assert.ok(
      !driversSource.includes(entry.selector),
      `${entry.selector} is spelled in the drivers`,
    );
  assert.ok(!driversSource.includes("neverPress"));
  assert.ok(!driversSource.includes("acceptSpacesLeftBehind"));
});

test("the literal check rejects a selector that is not in the allowlist", () => {
  const offenders = (text) =>
    literalOffenders(
      ts.createSourceFile("probe.mjs", text, ts.ScriptTarget.Latest, true),
    );
  assert.deepEqual(offenders('page.locator("#new-pds");'), ["#new-pds"]);
  assert.deepEqual(offenders("page.locator(`#new-pds`);"), ["#new-pds"]);
  assert.deepEqual(offenders('getByRole("button");'), ["button"]);
  assert.deepEqual(offenders("`#${x}`;"), ["#"]);
});

test("drivers carry no traffic assertion", () => {
  for (const word of [
    "recordTraffic",
    "createTrafficRecorder",
    "outgoing-moover-legs",
    "outgoing-moover-traffic",
    "waitForResponse",
    "waitForRequest",
    "page.on(",
  ])
    assert.ok(!driversSource.includes(word), word);
});
