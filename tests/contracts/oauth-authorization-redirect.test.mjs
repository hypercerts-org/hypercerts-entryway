import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { authorizationRedirect } from "../../dist/src/features/oauth-authorization/redirect.mjs";
import { fakeResponse } from "../support/fake-http.mjs";

const issuer = "https://issuer.example.test";
const callbackPath = "https://client.example.test/oauth/callback";
// Like the caller, pass a client URI that has already been validated upstream.
const callback = `${callbackPath}?tenant=demo&view=client`;
const sampleState = `sample state + & < > " '`;
const outcomes = {
  success: { code: "sample-code+/" },
  denial: {
    error: "access_denied",
    error_description: "The user declined access",
  },
};

// The renderer emits hydration markers (<!---->) around component text.
function withoutComments(markup) {
  let text = "";
  let cursor = 0;
  for (let open = markup.indexOf("<!--"); open !== -1; ) {
    text += markup.slice(cursor, open);
    const close = markup.indexOf("-->", open + 4);
    assert.notEqual(close, -1, "unterminated comment in button label");
    cursor = close + 3;
    open = markup.indexOf("<!--", cursor);
  }
  return text + markup.slice(cursor);
}

// Linear button lookup: locate each opening tag, then slice to the next
// "</button" with indexOf instead of a regex with a nested comment quantifier.
function findButton(markup, label) {
  const lower = markup.toLowerCase();
  for (const opening of markup.matchAll(
    /<button\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi,
  )) {
    const start = opening.index + opening[0].length;
    const end = lower.indexOf("</button", start);
    if (end === -1) continue;
    const closing = /\s*>/y;
    closing.lastIndex = end + 8;
    if (!closing.test(markup)) continue;
    const text = markup.slice(start, end);
    const stripped = withoutComments(text);
    if (stripped.includes("<")) continue;
    if (stripped.trim() === label) return { markup: opening[1], label: text };
  }
  return undefined;
}

function callbackResponse(mode, redirect, state) {
  const response = fakeResponse();
  const set = response.set;
  response.set = function (header, value) {
    return set.call(
      this,
      typeof header === "string" ? { [header]: value } : header,
    );
  };
  response.type = function (type) {
    this.contentType = type;
    return this;
  };
  authorizationRedirect(
    response,
    issuer,
    {
      redirect_uri: callback,
      response_mode: mode,
      ...(state === undefined ? {} : { state }),
    },
    redirect,
  );
  assert.equal(response.headers["Cache-Control"], "no-store");
  return response;
}

// Tag attributes may hold a literal '>' inside quotes, which the renderer leaves unescaped.
function attributes(markup) {
  return Object.fromEntries(
    Array.from(
      markup.matchAll(
        /([^\s"'=<>`/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g,
      ),
      ([, name, doubleQuoted, singleQuoted, unquoted]) => [
        name.toLowerCase(),
        doubleQuoted ?? singleQuoted ?? unquoted ?? "",
      ],
    ),
  );
}

function decodedAttribute(value) {
  assert.equal(typeof value, "string", "missing HTML attribute");
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  const entity = /&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi;
  assert.ok(
    // A literal ">" is valid inside a quoted attribute value.
    !/[&<]/.test(value.replace(entity, "")),
    "unescaped HTML attribute",
  );
  return value.replace(entity, (_, reference) => {
    if (reference[0] !== "#") return named[reference.toLowerCase()];
    const hex = reference[1].toLowerCase() === "x";
    return String.fromCodePoint(
      parseInt(reference.slice(hex ? 2 : 1), hex ? 16 : 10),
    );
  });
}

function assertFormPost(response, expected) {
  assert.equal(response.statusCode, 200);
  assert.equal(response.contentType, "html");
  assert.equal(response.redirectUrl, undefined);
  assert.equal(response.headers["Referrer-Policy"], "same-origin");
  assert.equal(response.headers["X-Content-Type-Options"], "nosniff");
  assert.equal(typeof response.body, "string", "missing HTML response body");

  const forms = [
    ...response.body.matchAll(
      /<form\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/form\s*>/gi,
    ),
  ];
  assert.equal(forms.length, 1, "expected one callback form");
  const [, formMarkup, fieldsMarkup] = forms[0];
  const form = attributes(formMarkup);
  assert.equal(form.method?.toLowerCase(), "post");
  assert.equal(decodedAttribute(form.action), callback);
  const fields = Array.from(
    fieldsMarkup.matchAll(/<input\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi),
    ([, markup]) => {
      const input = attributes(markup);
      assert.equal(input.type?.toLowerCase(), "hidden");
      assert.ok(
        !Object.hasOwn(input, "disabled"),
        "callback field is disabled",
      );
      return [decodedAttribute(input.name), decodedAttribute(input.value)];
    },
  );
  assert.deepEqual(fields.sort(), Object.entries(expected).sort());

  const button = findButton(fieldsMarkup, "Continue");
  assert.ok(button, "missing manual Continue button inside the callback form");
  const submit = attributes(button.markup);
  assert.ok(
    !["disabled", "form", "formaction", "formmethod"].some((name) =>
      Object.hasOwn(submit, name),
    ),
    "Continue must submit the callback form as rendered",
  );
  assert.equal(submit.type?.toLowerCase() ?? "submit", "submit");

  // Locate script elements by tag boundaries rather than a closing-tag regex:
  // any "</script" prefix ends a script per the HTML tokenizer, whatever follows.
  const lowerBody = response.body.toLowerCase();
  const scriptOpenings = [
    ...response.body.matchAll(/<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi),
  ];
  assert.equal(scriptOpenings.length, 1, "expected one auto-submit script");
  assert.equal(
    lowerBody.split("</script").length - 1,
    1,
    "expected one script end tag",
  );
  const [openingTag, scriptMarkup] = scriptOpenings[0];
  const scriptStart = scriptOpenings[0].index + openingTag.length;
  const script = response.body.slice(
    scriptStart,
    lowerBody.indexOf("</script", scriptStart),
  );
  const { nonce, src } = attributes(scriptMarkup);
  assert.ok(
    /^[A-Za-z0-9+/_-]+={0,2}$/.test(nonce ?? ""),
    "missing script nonce",
  );
  assert.equal(src, undefined, "auto-submit script must be inline");

  const csp = response.headers["Content-Security-Policy"];
  assert.equal(typeof csp, "string", "missing CSP header");
  const directives = csp
    .split(";")
    .map((directive) => directive.trim().split(/\s+/));
  function assertSourceList(name, sources) {
    const matching = directives.filter(
      ([directive]) => directive.toLowerCase() === name,
    );
    assert.equal(matching.length, 1, `expected one ${name} directive`);
    const actual = matching[0].slice(1).sort();
    assert.ok(
      actual.length === sources.length &&
        sources.sort().every((source, i) => actual[i] === source),
      `${name} must authorize only the expected sources`,
    );
  }
  assertSourceList("default-src", ["'none'"]);
  assertSourceList("frame-ancestors", ["'none'"]);
  assertSourceList("base-uri", ["'none'"]);
  assertSourceList("form-action", ["'self'", new URL(callback).origin]);
  const scriptSources = [`'nonce-${nonce}'`];
  assertSourceList("script-src", scriptSources);
  if (directives.some(([name]) => name.toLowerCase() === "script-src-elem"))
    assertSourceList("script-src-elem", scriptSources);

  // Exercise the emitted script against the rendered form's target without a DOM or listener.
  let submissions = 0;
  runInNewContext(
    script,
    {
      document: {
        getElementById(id) {
          assert.ok(
            form.id && id === form.id,
            "auto-submit did not target the callback form",
          );
          return { submit: () => submissions++ };
        },
      },
    },
    { timeout: 1000 },
  );
  assert.equal(submissions, 1);
  return nonce;
}

for (const mode of ["query", "fragment", "form_post"]) {
  for (const [outcome, redirect] of Object.entries(outcomes)) {
    for (const state of [sampleState, undefined]) {
      test(`authorizationRedirect ${mode}: ${outcome} ${state === undefined ? "without" : "with"} state`, () => {
        const response = callbackResponse(mode, redirect, state);
        const expected = {
          iss: issuer,
          ...redirect,
          ...(state === undefined ? {} : { state }),
        };
        if (mode === "form_post") {
          assertFormPost(response, expected);
          return;
        }

        assert.equal(response.statusCode, 303);
        assert.ok(
          response.body === undefined,
          "callback must use a redirect, not a rendered body",
        );
        assert.equal(response.contentType, undefined);
        const destination = new URL(response.redirectUrl);
        if (mode === "fragment") {
          assert.equal(response.redirectUrl.split("#", 1)[0], callback);
          assert.deepEqual(
            [...new URLSearchParams(destination.hash.slice(1))].sort(),
            Object.entries(expected).sort(),
          );
        } else {
          assert.equal(response.redirectUrl.split("?", 1)[0], callbackPath);
          assert.equal(destination.hash, "");
          assert.deepEqual(
            [...destination.searchParams].sort(),
            [
              ...new URL(callback).searchParams,
              ...Object.entries(expected),
            ].sort(),
          );
        }
      });
    }
  }
}

test("authorizationRedirect form_post: independent renders bind fresh CSP nonces", () => {
  const render = () =>
    assertFormPost(callbackResponse("form_post", outcomes.success), {
      iss: issuer,
      ...outcomes.success,
    });
  assert.ok(render() !== render(), "form_post responses reused a script nonce");
});

test("button lookup handles hydration comments and adversarial comment runs quickly", () => {
  const attrsOf = (found) => found?.markup.trim();
  assert.equal(
    attrsOf(
      findButton(
        '<button type="submit"><!---->Continue<!----></button>',
        "Continue",
      ),
    ),
    'type="submit"',
  );
  assert.equal(
    attrsOf(findButton("<button>Con<!-- note -->tinue</button >", "Continue")),
    "",
  );
  assert.equal(
    findButton("<button>Continue<b>x</b></button>", "Continue"),
    undefined,
  );
  assert.equal(findButton("<button>Other</button>", "Continue"), undefined);
  const runs = "--><!-".repeat(50000);
  const adversarial = [
    `<button id="x">${runs}--></button>`,
    `<button id="x">${runs}-->`,
  ];
  const started = performance.now();
  for (const markup of adversarial)
    assert.equal(findButton(markup, "Continue"), undefined);
  assert.ok(performance.now() - started < 1000, "button lookup is not linear");
});
