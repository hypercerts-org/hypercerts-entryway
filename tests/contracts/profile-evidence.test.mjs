import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { candidateIdentity } from "../support/candidate-identity.mjs";

// Negative parser fixtures only; these are never application profile receipts.
for (const fault of ["omitted profile", "one process presented as two nodes"]) {
  test(`profile collection rejects ${fault}`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "entryway-profile-parser-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const entries = [
      ["postgresql-multi-node", "resilience-postgresql-multi-node-1-1"],
      ["sqlite-single-node", "resilience-sqlite-single-node-1-2"],
      ["postgresql-single-node", "resilience-postgresql-single-node-1-3"],
    ];
    if (fault === "omitted profile") entries.pop();
    await writeFile(
      join(directory, "profiles.tsv"),
      entries.map((row) => row.join("\t")).join("\n"),
    );
    if (fault !== "omitted profile") {
      const location = join(directory, entries[0][1]);
      await mkdir(location);
      for (const phase of [
        "prepare",
        "up",
        "exercise",
        "assert-profile",
        "profile",
      ])
        await writeFile(join(location, `${phase}.exit`), "0\n");
      await writeFile(
        join(location, "resilience-profile.json"),
        JSON.stringify({
          status: "passed",
          profile: entries[0][0],
          processes: [{ instanceId: "only-one-process" }],
        }),
      );
      for (const name of ["profile-duration", "exercise-controller"])
        await writeFile(join(location, `${name}.json`), "{}");
    }
    const result = spawnSync(
      process.execPath,
      ["tests/support/assert-resilience-profiles.mjs", directory, directory],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /AssertionError/);
    await assert.rejects(access(join(directory, "resilience-profiles.json")));
  });
}

test("profile collection rejects a two-node receipt without the shipped ingress summary", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "entryway-profile-parser-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtime = candidateIdentity();
  const entries = [
    ["postgresql-multi-node", "resilience-postgresql-multi-node-1-1", 2],
    ["sqlite-single-node", "resilience-sqlite-single-node-1-2", 1],
    ["postgresql-single-node", "resilience-postgresql-single-node-1-3", 1],
  ];
  await writeFile(
    join(directory, "profiles.tsv"),
    entries.map(([profile, name]) => `${profile}\t${name}`).join("\n"),
  );
  for (const [profile, name, nodes] of entries) {
    const location = join(directory, name);
    await mkdir(location);
    for (const phase of [
      "prepare",
      "up",
      "exercise",
      "assert-profile",
      "profile",
    ])
      await writeFile(join(location, `${phase}.exit`), "0\n");
    const processes = Array.from({ length: nodes }, (_, index) => ({
      instanceId: `process-${index}`,
    }));
    await writeFile(
      join(location, "resilience-profile.json"),
      JSON.stringify({ status: "passed", profile, processes, runtime }),
    );
    await writeFile(
      join(location, "profile-duration.json"),
      JSON.stringify({ boundSeconds: 480, elapsedMs: 1 }),
    );
    await writeFile(
      join(location, "exercise-controller.json"),
      JSON.stringify({ boundMs: 480000, exit: 0, elapsedMs: 1 }),
    );
  }
  const result = spawnSync(
    process.execPath,
    ["tests/support/assert-resilience-profiles.mjs", directory, directory],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /AssertionError/);
  await assert.rejects(access(join(directory, "resilience-profiles.json")));
});
