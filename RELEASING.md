# Prepare Entryway releases

Changesets tracks the single private `hypercerts-entryway` package. Named pending notes describe operator-visible behavior and feed a generated `CHANGELOG.md`. The package remains private; this workflow prepares release files only and does not commit, tag, publish to npm, create a GitHub Release, or deploy a service.

## Record a change

Follow the [writing-changesets skill](.agents/skills/writing-changesets/SKILL.md) to write a descriptive `.changeset/<change>.md` file, or generate one with the managed CLI and rename it before review.

- Add a note for runtime behavior, configuration, and recovery changes.
- Skip notes for internal refactoring, tests, and prose-only edits.
- When a no-version-bump Changeset is explicitly requested, write empty frontmatter (`---` on two lines), list no package, and state in prose that no version bump is needed.

To create or inspect pending Changesets, run:

```sh
./scripts/changesets.sh add
./scripts/changesets.sh status
```

### How the Changesets wrapper runs

The `./scripts/changesets.sh` wrapper runs Changesets npm commands inside a disposable rootless Atmosphere in a Box container:

- It uses the pinned checkout under `tests/.runtime/changesets-tooling` (or `SANDBOX_CHECKOUT`), builds the dedicated tooling target, and runs one disposable container.
- It mounts this working tree as writable for authoring and versioning, and mounts read-only Git metadata with explicit worktree paths so linked Git worktrees work without mounting your home directory or credentials.
- Automatic Git commits are disabled.
- Installed dependencies live in the container's anonymous volume rather than a host npm installation.
- Runtime CLI execution has no network access; initial clone, image build, and dependency preparation require network access.
- No application services are started or stopped.

The npm scripts `changeset`, `changeset:check`, and `version-packages` are intended for this managed container. The bundled Git changelog generator requires no GitHub token. `main` is the comparison base; keep your local base ref current when using `--since`.

## Prepare a version when requested

Start from a reviewed release branch or worktree that contains the pending notes, then inspect status, apply versioning, and review the generated diff:

```sh
./scripts/changesets.sh status
./scripts/changesets.sh version
git diff -- package.json package-lock.json CHANGELOG.md .changeset/
```

Running `version` updates `package.json`, generates `CHANGELOG.md`, consumes the pending notes, and synchronizes root version fields in `package-lock.json` using an offline, scripts-disabled npm lockfile update. Inspect both root versions and the dependency diff before committing; unrelated dependency resolution is not expected. Do not hand-edit generated `CHANGELOG.md` as a substitute for a pending note.

## Scope and references

Release, tag, and deployment automation are outside this workflow. Changesets' separate `git-tag` command does not publish to npm, but creating a Git tag requires an explicit release task.

For more information, see the official [Changesets configuration guide](https://changesets.dev/guide/config) and [Changesets CLI reference](https://changesets.dev/guide/cli).
