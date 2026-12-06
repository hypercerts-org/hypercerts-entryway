import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyVisualGallery } from "../browser/support/visual-gallery.mjs";
import journeys from "../browser/support/visual-gallery.json" with { type: "json" };

test("visual gallery requires every indexed screenshot pair from the candidate and run", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "entryway-gallery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const identity = "abcdef";
  const run = "review";
  const links = [];
  for (const { states } of journeys) {
    for (const name of states) {
      for (const [size, viewport] of [
        ["desktop", "1440 x 900"],
        ["narrow", "390 x 844"],
      ]) {
        const stem = `${name}-${size}`;
        const filename = `${stem}.png`;
        links.push(`<a href="${filename}"></a>`);
        await writeFile(join(directory, filename), "fixture");
        await writeFile(
          join(directory, `${stem}.json`),
          JSON.stringify({ name, filename, viewport, identity, run }),
        );
      }
    }
  }
  await writeFile(
    join(directory, "index.html"),
    `<main data-candidate="${identity}" data-run="${run}">${links.join("")}<ul id="missing-pairs" data-count="0"></ul></main>`,
  );
  assert.equal(
    await verifyVisualGallery(directory, identity, run),
    links.length,
  );
  await assert.rejects(
    verifyVisualGallery(directory, "other-sha", run),
    /different candidate or run/,
  );

  const stem = "standalone-email-desktop";
  const filename = `${stem}.png`;
  const entry = {
    name: "standalone-email",
    filename,
    viewport: "1440 x 900",
    identity,
    run,
  };
  await writeFile(
    join(directory, `${stem}.json`),
    JSON.stringify({ ...entry, run: "older-run" }),
  );
  await assert.rejects(
    verifyVisualGallery(directory, identity, run),
    new RegExp(stem),
  );
  await writeFile(join(directory, `${stem}.json`), JSON.stringify(entry));
  await rm(join(directory, filename));
  await assert.rejects(
    verifyVisualGallery(directory, identity, run),
    new RegExp(stem),
  );
});
