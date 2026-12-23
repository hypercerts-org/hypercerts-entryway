import assert from "node:assert/strict";
import test from "node:test";
import {
  htmlToPlainText,
  looksLikeHtml,
} from "../../dist/src/mail/html-text.js";

test("only content with markup counts as HTML", () => {
  for (const html of ["<p>a</p>", "a<br>b", "<!-- c -->x", "<!DOCTYPE html>x"])
    assert.equal(looksLikeHtml(html), true, html);
  for (const plain of [
    "a < b & c > d",
    "write to <ops@example.test>",
    "1<2",
    "&lt;b&gt;",
  ])
    assert.equal(looksLikeHtml(plain), false, plain);
});

test("the text copy reads markup only, drops scripts and decodes entities", () => {
  const text = htmlToPlainText(
    '<html><head><title>t</title></head><body><script>alert("<b>")</script>' +
      "<h1>Notice</h1><p>Fish &amp; chips &#8212; &#x41; &bogus; &#0;</p>" +
      '<img src="https://tracker.test/p.png" alt="logo"><br>x<hr>' +
      '<a href="javascript:evil()">bad</a> <a href="https://a.test/">https://a.test/</a>' +
      "<!-- hidden --><p>a < b</body>",
  );
  assert.equal(
    text,
    "Notice\n\nFish & chips \u2014 A &bogus; &#0;\n\nlogo\nx\n---\nbad https://a.test/\n\na < b",
  );
});

test("offsets follow the original text, whatever its case folding does", () => {
  // Each U+0130 lowercases to two UTF-16 units.
  const turkish = "\u0130".repeat(12);
  assert.equal(
    htmlToPlainText(`${turkish}<!-- note --><p>a</p>`),
    `${turkish}\n\na`,
  );
  assert.equal(
    htmlToPlainText(`${turkish}<script>x > y</script><p>kept > text</p>`),
    `${turkish}\n\nkept > text`,
  );
});

test("an omitted </head> or a header element hides nothing", () => {
  assert.equal(
    htmlToPlainText("<html><head><title>T</title><body><p>Hello</p>"),
    "Hello",
  );
  assert.equal(
    htmlToPlainText("<style>p{}</style><header>Top</header><p>Body</p>"),
    "Top\n\nBody",
  );
  assert.equal(
    htmlToPlainText("<title>T</titlex>skipped</title>after"),
    "after",
  );
});
