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
    "<!doctype",
  ])
    assert.equal(looksLikeHtml(plain), false, plain);
});

test("quoted attributes, common entities, preformatted blocks and link labels convert cleanly", () => {
  assert.equal(htmlToPlainText('<p title="1 > 0">Hello</p>'), "Hello");
  assert.equal(
    htmlToPlainText("<p>&euro;25 &reg; &trade;</p>"),
    "\u20ac25 \u00ae \u2122",
  );
  assert.equal(
    htmlToPlainText("<p>Run:</p><pre>  first\n    second</pre><p>Done</p>"),
    "Run:\n\n  first\n    second\n\nDone",
  );
  assert.equal(htmlToPlainText("<pre>first\nsecond</pre>"), "first\nsecond");
  // Attribute values are decoded once, not twice, and unquoted self-closing
  // attributes drop the trailing slash.
  assert.equal(
    htmlToPlainText('<img alt="&amp;lt;b&amp;gt;"><img alt=logo/>'),
    "&lt;b&gt;logo",
  );
  // Link address comparison uses the link's own decoded text, not earlier text
  // or a prefix match, and ignores attribute-like strings inside other quotes.
  assert.equal(
    htmlToPlainText(
      '<p>See https://a.test/a then <a data-x=\'href="https://evil.test"\' href="https://a.test/a">here</a> ' +
        'and <a href="https://a.test/a">https://a.test/a/b</a> ' +
        'and <a href="https://a.test/?x=1&amp;y=2">https://a.test/?x=1&amp;y=2</a></p>',
    ),
    "See https://a.test/a then here (https://a.test/a) and https://a.test/a/b (https://a.test/a) and https://a.test/?x=1&y=2",
  );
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
