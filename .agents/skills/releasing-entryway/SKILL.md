---
name: releasing-entryway
description: Run an Entryway release end to end from this repository - version pull request, source tag, candidate images, staging pointer, GitHub Release - and hand deployment and promotion to the certified-infra skills. Use when asked to cut, check, resume or recover a release, or to create its GitHub Release.
---

# Releasing Entryway

[RELEASING.md](../../../RELEASING.md) is the reference for behaviour. This skill
is the order of work. A release may already be part way through: check each step's
result first and resume at the first one that is missing.

## Guardrails

- Get explicit maintainer authorization before dispatching `Release`, moving
  `staging` or creating a GitHub Release. Authorization for one step does not
  cover the next.
- A human merges the version pull request.
- Only the `Release` workflow creates tags. Do not use `git tag`,
  `npm run release` or `gh release create` to compensate for a missing tag.
- Never move, delete or recreate a tag or GitHub Release. Release a corrective
  version instead.
- Do not edit `CHANGELOG.md` by hand.
- This repository is public. Keep deployment configuration, identifiers and
  operational output out of its files, issues, pull requests and release notes.

## 1. Version pull request

`CI Gate` must pass on the `main` head, and `.changeset/` must hold at least one
pending note.

```sh
gh auth status
git fetch --tags origin
gh run list --workflow CI --branch main --limit 3
ls .changeset
```

Once both conditions hold and the dispatch is authorized, start the workflow:

```sh
gh workflow run Release --ref main
gh run list --workflow Release --event workflow_dispatch --limit 3
```

The version pull request appears only after the run finishes:

```sh
gh run watch <run-id> --exit-status
gh pr list --head changeset-release/main
```

Check the version, the changelog section and `gh pr checks <number>`, then hand
the pull request to a human to merge. Unrelated merges to `main` do not need to
stop. To list their notes in this version, run `Release` again before the merge.

## 2. Source tag

Confirm the tag on the remote; a successful run alone is not evidence.

```sh
tag=vX.Y.Z
commit="$(gh pr view <number> --json mergeCommit --jq .mergeCommit.oid)"
git ls-remote --tags origin "refs/tags/$tag*"
```

The `refs/tags/$tag^{}` line must show `$commit`. If the tag is missing, read the
merge-triggered run (`gh run list --workflow Release --limit 5`) and follow the
failed-run guidance in RELEASING.md.

## 3. Candidate images and staging pointer

`Candidate images` must have succeeded on the push of `$tag` at `$commit`. Only
that run adds the version to the images: a manual or `staging` run on the same
commit can succeed without it, and does not count.

```sh
gh run list --workflow candidate.yml --event push --branch "$tag" \
  --commit "$commit" --json conclusion,url \
  --jq '.[] | select(.conclusion == "success") | .url'
gh run list --workflow CI --commit "$commit"
```

The first command must print the run URL. If it prints nothing, the tag run is
missing, unfinished or failed: do not move `staging` or hand off. `CI` must also
have succeeded. Then fast-forward `staging`:

```sh
gh api -X PATCH repos/hypercerts-org/hypercerts-entryway/git/refs/heads/staging \
  -f sha="$commit" -F force=false
```

## 4. Deployment and promotion

These belong to the private infrastructure repository, and nothing here starts
them. Load the `certified-infra` skill from that repository and let its skill map
select the Entryway deployment skill. Give it the tag, `$commit` and the URL of
the tag's `Candidate images` run from step 3. If you cannot access it, stop and tell the
maintainer that the deployment is still outstanding.

## 5. GitHub Release

Do this only after the deployment skill or the maintainer confirms that staging
succeeded for `$commit`. Run from the tagged commit, in a clean checkout:

```sh
git fetch --tags origin
git switch --detach "$tag"
node scripts/check-release-version.mjs --require-tag
repo=hypercerts-org/hypercerts-entryway
gh release view "$tag" --repo "$repo"   # must report "release not found"
gh api --method POST "repos/$repo/releases/generate-notes" \
  -f tag_name="$tag" -f target_commitish="$commit" --jq .body
```

Review the generated notes for accurate operator impact, then create and inspect
the release:

```sh
gh release create "$tag" --repo "$repo" --verify-tag --generate-notes --title "$tag"
gh release view "$tag" --repo "$repo"
```

Switch back to your branch.

## Report

State the tag, commit, `Release` and `Candidate images` run URLs, the GitHub
Release URL, and which of staging and production are done, outstanding or not
checked.
