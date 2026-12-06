// Part A of the harness-only spare (decision 2026-12-06-b0-spare-head-rule):
// the may-differ list, the head rule and the owner guard's second admitted
// head. Real git in throwaway repositories; no Docker, daemon or network.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import {
  LIST_PATH,
  SpareHeadError,
  checkSpareHead,
  confirmSpareHead,
} from "./departure-facts-spare-head.mjs";

const root = resolve(import.meta.dirname, "../..");
const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
const LIST_FILE = readFileSync(join(root, LIST_PATH), "utf8");

// §3.2, exactly.
const PINNED_LIST = [
  "tests/support/departure-facts-build.mjs",
  "tests/support/departure-facts-compose.mjs",
  "tests/support/departure-facts-departure.mjs",
  "tests/support/departure-facts-leg.mjs",
  "tests/support/departure-facts-legs.mjs",
  "tests/support/departure-facts-merge.mjs",
  "tests/support/departure-facts-oauth.mjs",
  "tests/support/departure-facts-owner-guard.mjs",
  "tests/support/departure-facts-run.mjs",
  "tests/support/departure-facts-snapshot.mjs",
  "tests/support/departure-facts-transport.mjs",
  "tests/support/run-departure-facts.sh",
  "tests/support/helpers/departure-facts.mjs",
  "tests/support/helpers/departure-facts-steps.mjs",
  "tests/support/departure-facts-fakes.mjs",
  "tests/support/departure-facts-stubs/**",
  "tests/support/departure-facts-*.test.mjs",
  "tests/support/helpers/departure-facts.test.mjs",
  "tests/support/helpers/departure-facts-steps.test.mjs",
  "tests/support/departure-facts-spare*",
];

// A throwaway repository whose allocation head A holds one file of each bound
// class, one of each listed kind, and the real list file.
function repository() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "spare-head-")));
  const git = (...args) =>
    execFileSync(
      realGit,
      [
        "-C",
        dir,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null" },
      },
    );
  const put = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  git("init", "--quiet");
  for (const path of [
    "src/index.ts",
    "package.json",
    "tests/local.sh",
    "tests/atmosphere/PIN",
    "tests/browser/departure-facts.spec.mjs",
    "tests/support/departure-facts-build-run.mjs",
    "tests/playwright.config.mjs",
    "docs/testing.md",
    "tests/support/departure-facts-snapshot.mjs",
    "tests/support/departure-facts-stubs/a.mjs",
  ])
    put(path, "base\n");
  put(LIST_PATH, LIST_FILE);
  git("add", "-A");
  git("commit", "--quiet", "-m", "A");
  const allocationHead = git("rev-parse", "HEAD").trim();
  const commit = (changes) => {
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) git("rm", "--quiet", path);
      else {
        put(path, content);
        git("add", path);
      }
    }
    git("commit", "--quiet", "-m", "S");
    return git("rev-parse", "HEAD").trim();
  };
  return {
    dir,
    git: (...args) => git(...args),
    put,
    allocationHead,
    commit,
    check: (suppliedHead) =>
      checkSpareHead((...args) => git(...args), {
        allocationHead,
        suppliedHead,
      }),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function refusal(action) {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof SpareHeadError, String(error));
    return error;
  }
  return assert.fail("expected a refusal");
}

test("the may-differ list is a committed data file with exactly the entries of the decision", () => {
  assert.equal(LIST_PATH, "tests/support/spare-may-differ.json");
  assert.deepEqual(JSON.parse(LIST_FILE), { entries: PINNED_LIST });
  // The list file is bound: no entry reaches it.
  const repo = repository();
  try {
    const head = repo.commit({ [LIST_PATH]: LIST_FILE + " " });
    assert.deepEqual(refusal(() => repo.check(head)).paths, [LIST_PATH]);
  } finally {
    repo.dispose();
  }
});

test("the head rule admits the allocation head itself with zero changed paths", () => {
  const repo = repository();
  try {
    const admitted = repo.check(repo.allocationHead);
    assert.equal(admitted.head, repo.allocationHead);
    assert.deepEqual(admitted.changed, []);
  } finally {
    repo.dispose();
  }
});

test("the head rule admits a clean descendant that changes only listed files", () => {
  const repo = repository();
  try {
    const head = repo.commit({
      "tests/support/departure-facts-snapshot.mjs": "repaired\n",
      "tests/support/departure-facts-stubs/new/deep.mjs": "x\n",
      "tests/support/departure-facts-spare-run.mjs": "x\n",
      "tests/support/departure-facts-new-case.test.mjs": "x\n",
    });
    const admitted = repo.check(head);
    assert.equal(admitted.head, head);
    assert.deepEqual(admitted.changed, [
      "tests/support/departure-facts-new-case.test.mjs",
      "tests/support/departure-facts-snapshot.mjs",
      "tests/support/departure-facts-spare-run.mjs",
      "tests/support/departure-facts-stubs/new/deep.mjs",
    ]);
  } finally {
    repo.dispose();
  }
});

for (const [label, path] of [
  ["src/", "src/index.ts"],
  ["package.json", "package.json"],
  ["tests/local.sh", "tests/local.sh"],
  ["tests/atmosphere/", "tests/atmosphere/PIN"],
  ["a build-only file", "tests/browser/departure-facts.spec.mjs"],
  ["another build-only file", "tests/support/departure-facts-build-run.mjs"],
  ["the list file", LIST_PATH],
  ["docs/", "docs/testing.md"],
  ["an unlisted new file", "tests/support/unlisted.mjs"],
  [
    "a stub-lookalike outside the glob",
    "tests/support/departure-facts-stubs.mjs",
  ],
]) {
  test(`a spare head that changes ${label} is refused and only that path is printed`, () => {
    const repo = repository();
    try {
      const head = repo.commit({
        "tests/support/departure-facts-snapshot.mjs": "ok\n",
        [path]: "changed\n",
      });
      const error = refusal(() => repo.check(head));
      assert.equal(error.code, "SPARE_PATH_BOUND");
      assert.deepEqual(error.paths, [path]);
    } finally {
      repo.dispose();
    }
  });
}

test("a deleted path off the list is refused", () => {
  const repo = repository();
  try {
    const head = repo.commit({ "src/index.ts": null });
    const error = refusal(() => repo.check(head));
    assert.equal(error.code, "SPARE_PATH_BOUND");
    assert.deepEqual(error.paths, ["src/index.ts"]);
  } finally {
    repo.dispose();
  }
});

test("a spare head that widens its own copy of the list is still refused", () => {
  const repo = repository();
  try {
    const widened = JSON.stringify({ entries: [...PINNED_LIST, "src/**"] });
    const head = repo.commit({ [LIST_PATH]: widened, "src/index.ts": "x\n" });
    const error = refusal(() => repo.check(head));
    assert.equal(error.code, "SPARE_PATH_BOUND");
    assert.deepEqual(error.paths, ["src/index.ts", LIST_PATH]);
  } finally {
    repo.dispose();
  }
});

test("each other refusal has its own fixed code", () => {
  const repo = repository();
  try {
    const head = repo.commit({
      "tests/support/departure-facts-run.mjs": "x\n",
    });
    assert.equal(
      refusal(() => repo.check(repo.allocationHead)).code,
      "SPARE_HEAD_MISMATCH",
      "supplied head is not HEAD",
    );
    assert.equal(
      refusal(() => repo.check("not-a-head")).code,
      "SPARE_HEAD_FORMAT",
    );
    // Allocation head not an ancestor: a sibling commit made from the root.
    repo.git("checkout", "--quiet", "--detach", repo.allocationHead);
    repo.git("checkout", "--quiet", "--orphan", "other");
    repo.git("rm", "-rf", "--quiet", ".");
    repo.put("x", "x\n");
    repo.git("add", "x");
    repo.git("commit", "--quiet", "-m", "unrelated");
    const unrelated = repo.git("rev-parse", "HEAD").trim();
    assert.equal(
      refusal(() => repo.check(unrelated)).code,
      "SPARE_NOT_DESCENDANT",
    );
    repo.git("checkout", "--quiet", "--detach", head);
    // Dirty: tracked change, untracked file, and an ignored stray under tests/support.
    repo.put("tests/support/departure-facts-run.mjs", "dirty\n");
    assert.equal(refusal(() => repo.check(head)).code, "SPARE_TREE_DIRTY");
    repo.git("checkout", "--quiet", "--", ".");
    repo.put("stray.txt", "x\n");
    assert.equal(refusal(() => repo.check(head)).code, "SPARE_TREE_DIRTY");
    rmSync(join(repo.dir, "stray.txt"));
    repo.put(".git/info/exclude", "ignored-stray\n");
    repo.put("tests/support/ignored-stray", "x\n");
    assert.equal(refusal(() => repo.check(head)).code, "SPARE_TREE_DIRTY");
    rmSync(join(repo.dir, "tests/support/ignored-stray"));
    assert.equal(repo.check(head).head, head);
  } finally {
    repo.dispose();
  }
});

test("a list that cannot be read at the allocation head refuses the spare", () => {
  const repo = repository();
  try {
    // Re-point the rule at an allocation head that has no list file.
    repo.git("checkout", "--quiet", "--orphan", "bare");
    repo.git("rm", "-rf", "--quiet", ".");
    repo.put("x", "x\n");
    repo.git("add", "x");
    repo.git("commit", "--quiet", "-m", "no list");
    const bare = repo.git("rev-parse", "HEAD").trim();
    const error = refusal(() =>
      checkSpareHead((...args) => repo.git(...args), {
        allocationHead: bare,
        suppliedHead: bare,
      }),
    );
    assert.equal(error.code, "SPARE_LIST");
  } finally {
    repo.dispose();
  }
});

test("the list is read again before spare.json is written and any movement refuses", () => {
  const repo = repository();
  try {
    const head = repo.commit({
      "tests/support/departure-facts-run.mjs": "x\n",
    });
    const input = { allocationHead: repo.allocationHead, suppliedHead: head };
    const git = (...args) => repo.git(...args);
    const admitted = checkSpareHead(git, input);
    assert.equal(confirmSpareHead(git, input, admitted).head, head);
    assert.equal(
      refusal(() =>
        confirmSpareHead(git, input, { ...admitted, listDigest: "sha256:0" }),
      ).code,
      "SPARE_MOVED",
    );
    assert.equal(
      refusal(() => confirmSpareHead(git, input, { ...admitted, changed: [] }))
        .code,
      "SPARE_MOVED",
    );
  } finally {
    repo.dispose();
  }
});

// --- the owner guard ---------------------------------------------------------

function guardWorld() {
  const repo = repository();
  const name = `departure-facts-${randomBytes(12).toString("hex")}`;
  const runtime = join(repo.dir, "tests/.runtime");
  const owner = join(runtime, name);
  mkdirSync(owner, { recursive: true, mode: 0o700 });
  chmodSync(owner, 0o700);
  const checkout = join(owner, "atmosphereinabox");
  const bundle = join(owner, "bundle");
  mkdirSync(checkout);
  mkdirSync(bundle, { mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  const project = `hypercerts-entryway-${createHash("sha256").update(`${name}\n`).digest("hex").slice(0, 32)}`;
  const marker = join(owner, "owner.json");
  writeFileSync(
    marker,
    JSON.stringify({
      runId: name,
      token,
      worktreeHead: repo.allocationHead,
      context: "rootless",
      project,
      checkout,
      bundle,
    }),
    { mode: 0o600 },
  );
  const ownerBytes = readFileSync(marker);
  // tests/.runtime must be ignored, as in the real repository.
  repo.put(".git/info/exclude", "tests/.runtime/\n");
  const seal = join(owner, "seal.json");
  writeFileSync(seal, JSON.stringify({ allocationHead: repo.allocationHead }), {
    mode: 0o600,
  });
  const sealDigest = `sha256:${createHash("sha256").update(readFileSync(seal)).digest("hex")}`;
  const guard = () =>
    spawnSync(
      process.execPath,
      [
        join(root, "tests/support/departure-facts-owner-guard.mjs"),
        repo.dir,
        marker,
        project,
        checkout,
        "rootless",
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          ENTRYWAY_GIT_BIN: realGit,
          DEPARTURE_FACTS_ALLOCATION_TOKEN: token,
        },
      },
    );
  const record = (head, overrides = {}, mode = 0o600) => {
    const path = join(owner, "spare.json");
    rmSync(path, { force: true });
    writeFileSync(
      path,
      JSON.stringify({
        allocationHead: repo.allocationHead,
        spareHead: head,
        rootCause: "2026-12-07-b0-spare-rca",
        admittedAt: "2026-12-07T00:00:00.000Z",
        changed: ["tests/support/departure-facts-run.mjs"],
        mode: "restore",
        sealDigest,
        ...overrides,
      }),
      { mode },
    );
    chmodSync(path, mode);
  };
  return {
    repo,
    owner,
    guard,
    record,
    token,
    ownerUnchanged: () => readFileSync(marker).equals(ownerBytes),
    dispose: repo.dispose,
  };
}

test("the guard accepts the allocation head and refuses a spare head without spare.json", () => {
  const world = guardWorld();
  try {
    assert.equal(world.guard().status, 0);
    world.repo.commit({ "tests/support/departure-facts-run.mjs": "x\n" });
    const result = world.guard();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid departure-facts ownership/);
  } finally {
    world.dispose();
  }
});

test("the guard accepts the spare head only with a valid spare.json and refuses a forged or loosened one", () => {
  const world = guardWorld();
  try {
    const head = world.repo.commit({
      "tests/support/departure-facts-run.mjs": "x\n",
    });
    world.record(head);
    assert.equal(world.guard().status, 0);
    const refusals = {
      "loosened mode": () => world.record(head, {}, 0o644),
      "other allocation head": () =>
        world.record(head, { allocationHead: "d".repeat(40) }),
      "other spare head": () => world.record("e".repeat(40)),
      "changed paths differ": () => world.record(head, { changed: [] }),
      "seal digest differs": () =>
        world.record(head, { sealDigest: `sha256:${"0".repeat(64)}` }),
      "malformed token": () => world.record(head, { rootCause: "Bad Token" }),
      "extra field": () => world.record(head, { extra: 1 }),
    };
    for (const [label, forge] of Object.entries(refusals)) {
      forge();
      const result = world.guard();
      assert.notEqual(result.status, 0, label);
      assert.match(result.stderr, /Invalid departure-facts ownership/, label);
      assert.doesNotMatch(
        result.stderr + result.stdout,
        new RegExp(world.token),
      );
    }
    // A valid record no longer admits a head whose diff left the list.
    world.record(head);
    world.repo.commit({ "src/index.ts": "x\n" });
    assert.notEqual(world.guard().status, 0, "head moved off the list");
    // Nor a dirty tree.
    world.repo.git("checkout", "--quiet", "--detach", head);
    world.repo.put("stray.txt", "x\n");
    assert.notEqual(world.guard().status, 0, "dirty tree");
    assert.equal(world.ownerUnchanged(), true, "owner.json never rewritten");
  } finally {
    world.dispose();
  }
});

test("no departure-facts script writes owner.json", () => {
  const writers = readdirSync(join(root, "tests/support"))
    .filter(
      (name) =>
        /^departure-facts-.*\.mjs$/.test(name) &&
        !name.endsWith(".test.mjs") &&
        name !== "departure-facts-fakes.mjs",
    )
    .concat(["run-departure-facts.sh"])
    .filter((name) =>
      /(?:writeFileSync|writeSecret|appendFileSync|renameSync|copyFileSync|rmSync)\(\s*(?:ownerManifest|marker|env\("DEPARTURE_FACTS_OWNER_MANIFEST"\)|[^,)]*owner\.json)\s*[,)]/.test(
        readFileSync(join(root, "tests/support", name), "utf8"),
      ),
    );
  assert.deepEqual(writers, []);
});

// --- A5 ---------------------------------------------------------------------

test("nothing bound by the rule imports a path the list allows to differ", () => {
  const tracked = execFileSync(realGit, ["-C", root, "ls-files"], {
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean);
  const boundSources = tracked.filter(
    (path) =>
      /\.(mjs|js|ts|tsx)$/.test(path) &&
      (/^(src|tests\/fixtures|tests\/atmosphere)\//.test(path) ||
        [
          "tests/support/configure.mjs",
          "tests/support/prepare-registry.mjs",
          "tests/support/enroll-registry.mjs",
          "tests/playwright.config.mjs",
        ].includes(path)),
  );
  assert.ok(boundSources.length > 0);
  const specifier =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'`]([^"'`]+)["'`]/gm;
  const listed = JSON.parse(LIST_FILE).entries;
  const isListed = (path) =>
    listed.some((entry) =>
      entry.endsWith("/**")
        ? path.startsWith(entry.slice(0, -2))
        : new RegExp(
            `^${entry
              .split("*")
              .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
              .join("[^/]*")}$`,
          ).test(path),
    );
  const offenders = [];
  for (const source of boundSources) {
    const text = readFileSync(join(root, source), "utf8");
    for (const match of text.matchAll(specifier)) {
      if (!match[1].startsWith(".")) continue;
      const target = join(dirname(source), match[1]);
      if (isListed(target)) offenders.push(`${source} -> ${target}`);
    }
  }
  assert.deepEqual(offenders, []);
  void statSync;
});
