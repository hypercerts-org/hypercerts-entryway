# Release Entryway

Changesets tracks the single private `hypercerts-entryway` package. Each release is a versioned source tag `vX.Y.Z` and a GitHub Release. Releasing does not publish to npm, publish a container image, or deploy a service.

## Record a change

Follow the [writing-changesets skill](.agents/skills/writing-changesets/SKILL.md) to write a descriptive `.changeset/<change>.md` file, or generate one with the managed CLI and rename it before review.

- Add a note for runtime behavior, configuration, and recovery changes.
- Skip notes for internal refactoring, tests, and prose-only edits.
- When a no-version-bump Changeset is explicitly requested, write empty frontmatter (`---` on two lines), list no package, and state in prose that no version bump is needed.

Do not hand-edit `CHANGELOG.md` or create a tag. Changesets generates the changelog from merged notes, and the [Release workflow](#release-workflow) creates the tag.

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

The npm scripts `changeset`, `changeset:check`, and `version-packages` are intended for this managed container and the Release workflow. The bundled Git changelog generator requires no GitHub token. `main` is the comparison base; keep your local base ref current when using `--since`.

## Release workflow

The `Release` workflow (`.github/workflows/release.yml`) uses the standard Hypercerts release bot credentials, `RELEASE_BOT_APP_ID` and `RELEASE_BOT_APP_PRIVATE_KEY`. A maintainer starts it from `main` after one or more Changesets have merged.

1. Open **Actions → Release → Run workflow** on `main`.
2. The workflow verifies the commit, then opens or updates a `prepare for release vX.Y.Z` pull request. That pull request updates `package.json`, both root versions in `package-lock.json`, and `CHANGELOG.md`, and removes the consumed notes.
3. Review and merge the version pull request normally. Check that the lockfile diff changes only the root versions.
4. The merge triggers the workflow again. It verifies the merged commit, checks that `package.json` and `package-lock.json` declare the same version, creates `vX.Y.Z`, confirms the tag resolves to the merged release commit, and pushes the tag.
5. Use the [hypercerts-github-release skill](.agents/skills/hypercerts-github-release/SKILL.md) to create the GitHub Release from that validated tag with GitHub CLI generated notes. Review the generated notes for accurate operator impact before creating the release.

The workflow refuses a dispatch from any branch other than `main`. A run with no pending Changesets and an existing tag for the current version makes no changes.

Verification runs in a separate job without the release bot token: the native static checks, the build, and the unit contracts. Live Atmosphere in a Box suites run in CI on the pull requests, not in the Release workflow.

### Optional: preview a version locally

To inspect what the version pull request will contain, apply versioning in a scratch branch or worktree and review the diff:

```sh
./scripts/changesets.sh version
git diff -- package.json package-lock.json CHANGELOG.md .changeset/
```

Running `version` updates `package.json`, generates `CHANGELOG.md`, consumes the pending notes, and synchronizes the root version fields in `package-lock.json` with an offline, scripts-disabled npm lockfile update. Do not commit the preview; the Release workflow's pull request is the reviewed version change.

## Correct a release

Do not move or force-push a release tag. Instead, create a corrective Changeset, merge its version pull request, and release the next version. To withdraw a version from normal use, add a clear withdrawal notice to its GitHub Release and release the corrective version.

## References

For more information, see the official [Changesets configuration guide](https://changesets.dev/guide/config) and [Changesets CLI reference](https://changesets.dev/guide/cli).
