# Release Entryway

Changesets tracks the single private `hypercerts-entryway` package. Each release is a versioned source tag `vX.Y.Z` and a GitHub Release. Candidate container images are published once per commit, from pushes to the `staging` branch, from release tags and from manual runs (see [Candidate images](#candidate-images)). Releasing does not publish to npm or deploy a service.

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
3. Review and merge the version pull request normally, with its `CI Gate` passing. Check that the lockfile diff changes only the root versions.
4. The merge triggers the workflow again. It verifies the merged commit, checks that `package.json` and `package-lock.json` declare the same version, creates `vX.Y.Z`, confirms the tag resolves to the merged release commit, and pushes the tag.
5. Use the [releasing-entryway skill](.agents/skills/releasing-entryway/SKILL.md) to create the GitHub Release from that validated tag with GitHub CLI generated notes. Do this only after the staging receipt for the tagged commit exists (see [Candidate images](#candidate-images)). Review the generated notes for accurate operator impact before creating the release.

Other work can keep merging to `main` during a release: the merged version pull request is tagged even when new notes are pending, and the next version pull request consumes them. A change that lands after the version pull request was last updated, but before it merges, is part of the tag while its note is listed in the next version. To list it in this one, run **Release** again before merging.

The workflow refuses a dispatch from any branch other than `main`. A dispatch with pending notes opens or updates the version pull request. A dispatch with none tags the `main` head if the current version has no tag, and otherwise changes nothing.

If the merge-triggered run fails before pushing the tag, re-run its failed jobs when the failure was transient. A re-run uses the same commit, so when that commit itself is broken, leave the version untagged: fix `main`, release the next version, and say in its GitHub Release that the earlier changelog section was never released.

Verification runs in a separate job without the release bot token: the native static checks, the build, and the unit contracts. Live Atmosphere in a Box suites run in CI on the pull requests, not in the Release workflow.

### Optional: preview a version locally

To inspect what the version pull request will contain, apply versioning in a scratch branch or worktree and review the diff:

```sh
./scripts/changesets.sh version
git diff -- package.json package-lock.json CHANGELOG.md .changeset/
```

Running `version` updates `package.json`, generates `CHANGELOG.md`, consumes the pending notes, and synchronizes the root version fields in `package-lock.json` with an offline, scripts-disabled npm lockfile update. Do not commit the preview; the Release workflow's pull request is the reviewed version change.

## Candidate images

The `staging` branch only ever points at a `main` commit and moves by fast-forward. A maintainer moves it with:

```sh
gh api -X PATCH repos/hypercerts-org/hypercerts-entryway/git/refs/heads/staging -f sha=<main commit> -F force=false
```

The `Candidate images` workflow (`.github/workflows/candidate.yml`) runs on each push to `staging`, on each `vX.Y.Z` tag the Release workflow pushes, and by hand. It builds or reuses both images (`entryway` and `ingress` under `ghcr.io/hypercerts-org/hypercerts-entryway/`) for that commit, records their digests and the schema triple in the run summary and the `candidate` artifact, and on a tag adds `:vX.Y.Z`. Each commit is built once; later runs reuse its images after verifying their build provenance. It refuses a commit that is not on `main`, a partial image set, and a release tag that already points at other images. It deploys nothing.

To release:

1. Merge the version pull request (commit M).
2. Wait for the `vX.Y.Z` tag on M, its `Candidate images` run, and `CI Gate` on M.
3. Fast-forward `staging` to M. The run for that push reuses the images the tag run built.
4. Continue in the private infrastructure repository. No workflow in this repository starts a deployment, so a fast-forward alone does not show that staging changed.

A `vX.Y.Z` image tag means the images of that source tag, not that they were approved. Deploying and promoting are done by workflows in the private infrastructure repository, not by this repository. Staging deploys the images of the `staging` head, only a tagged commit that passed staging can be promoted to production by an approved person, and the release is promoted as a frozen artifact (the exact images staging tested, with no rebuild and no tag moved). Create the GitHub Release only after the staging receipt for the tagged commit exists; it is then the record of what was promoted. Promote a release before fast-forwarding `staging` past it.

If staging fails for a tagged commit, do not move the tag: add a withdrawal notice if a GitHub Release exists and release a corrective version.

If a run refuses a candidate (a partial image set, or reused images that fail the provenance check), never push over the tags. Delete the package versions of that commit from the GitHub packages page (the `sha-<commit>` tags, and for an ingress image with a wrong `tree-<hash>` tag, that tag), then re-run the workflow for the same commit. A `vX.Y.Z` tag that points at the wrong images cannot be repaired: release a corrective version.

## Correct a release

Do not move or force-push a release tag. Instead, create a corrective Changeset, merge its version pull request, and release the next version. To withdraw a version from normal use, add a clear withdrawal notice to its GitHub Release and release the corrective version.

## References

For more information, see the official [Changesets configuration guide](https://changesets.dev/guide/config) and [Changesets CLI reference](https://changesets.dev/guide/cli).
