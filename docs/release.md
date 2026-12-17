# Release, distribution and upgrades

## Distribution surface

Assay ships one build artifact: the npm package `@atypica/assay`. The package
tarball contains the built CLI (`dist/cli.js`) and library (`dist/index.js`)
plus `package.json` metadata; direct production dependencies are pinned to exact
versions there, and npm resolves transitive dependencies at install time. There
is no source build on a consumer runner and no container image in the first
release line.

The GitHub Action is a thin composite wrapper around the exact package version
in the repository's `package.json` at the Action ref:

- Local development checkouts with `dist/cli.js` and installed dependencies use
  the checkout directly (run `npm ci && npm run build` first).
- Tagged Action consumers resolve the version from `package.json` at the tag
  and install `@atypica/assay@<version>` into `RUNNER_TEMP` with
  `--ignore-scripts --no-audit --no-fund`. No postinstall scripts run.

Tagged Action runs therefore require npm registry access and install the pinned
package version plus its declared dependencies; they do not use the
repository's `package-lock.json` for transitive resolution. Runners without
registry access should preinstall the same package version and run
`dist/cli.js` directly, or use a local build checkout. This keeps the Action
and npm CLI on the same built artifact and version without a source build or
lifecycle script execution on the runner.

## Versioning and tags

- Versions follow Semantic Versioning (`MAJOR.MINOR.PATCH`). Pre-1.0 `feat:`
  commits bump the minor version and `fix:` commits bump the patch version.
- `package.json`, `src/version.ts`, `.release-please-manifest.json` and the top
  `CHANGELOG.md` section must agree; `npm run release:check` verifies them.
- Releases are immutable tags `vX.Y.Z`, e.g. `v0.1.0`.
- Each release also moves the compatible major tag `vX` (initially `v0`) to the
  same commit. Consumers can pin the immutable exact tag (`@v0.1.0`), the major
  tag (`@v0`), or a full commit SHA. Pinning an exact tag or SHA is recommended
  for production workflows.
- `CHANGELOG.md` release sections are generated from Conventional Commit
  subjects, and the tarball plus `SHA256SUMS` are attached to the GitHub
  release.

## Release workflow

Releases are automated with
[Release Please](https://github.com/googleapis/release-please). The
configuration lives in [`release-please-config.json`](../release-please-config.json)
and [`.release-please-manifest.json`](../.release-please-manifest.json);
[`.github/workflows/release.yml`](../.github/workflows/release.yml) runs on
pushes to `main` and on manual `workflow_dispatch` with an existing tag.

1. On every push to `main`, `googleapis/release-please-action` reads the
   Conventional Commits since the last tag and opens or updates a
   `release-please--branches--main` pull request. The pull request bumps
   `package.json`, `package-lock.json`, `src/version.ts` (via the
   `x-release-please-version` annotation) and `.release-please-manifest.json`,
   and adds the generated release section to `CHANGELOG.md`. Only `feat:`,
   `fix:`, `perf:`, `revert:` and breaking-change entries are listed by the
   default preset; `docs:`, `chore:`, `ci:`, `test:` and similar are hidden.
2. Merging that pull request makes Release Please create the `vX.Y.Z` tag and
   the GitHub release with the generated notes. Release Please only creates
   tags and releases with a token that can push tags; configure the optional
   `RELEASE_APP_ID` / `RELEASE_APP_PRIVATE_KEY` GitHub App secrets for that.
   Without the app, the workflow's fallback step creates the tag and GitHub
   release for a merged `autorelease: pending` release pull request and swaps
   the label to `autorelease: tagged`.
3. The `publish` job then checks out the release tag, runs `npm run check`,
   `scripts/check-release.mjs` (tag, version and changelog agreement) and
   `npm run smoke:pack`, builds the tarball and `SHA256SUMS`, publishes the
   tarball to npm with OIDC provenance, uploads the tarball and `SHA256SUMS` to
   the GitHub release, and moves the major-version tag through the GitHub API.

The `publish` job uses the `release` environment and declares only
`contents: write` (release asset upload and major tag update) and
`id-token: write` (npm trusted publishing/provenance); checkout credentials
are not persisted. Top-level permissions remain `contents: read`, and
third-party actions are pinned by commit SHA.

`workflow_dispatch` with an existing release tag runs only the `publish` job
for that tag, which republishes and re-uploads the release assets.

## Trusted publishing setup

Publishing uses npm trusted publishing rather than a long-lived `NPM_TOKEN`.
One-time maintainer setup:

npm OIDC trusted publishing requires the package to exist on npm before a
trusted publisher can be configured. If `@atypica/assay` is brand new, bootstrap
it once outside the release workflow with a maintainer-authenticated publish
(for example a one-off initial version), then configure trusted publishing for
subsequent versions; do not push a tag for a version that was already published
manually.

1. On npm, configure the `@atypica/assay` package trusted publisher for GitHub
   Actions: repository `atypica-uk/assay`, workflow `release.yml`, environment
   `release`.
2. Create the `release` environment in GitHub repository settings (optionally
   add required reviewers or restrict tag deployments).
3. Optionally create a GitHub App with `contents: write`, `issues: write` and
   `pull-requests: write` on this repository and store its id and private key
   as `RELEASE_APP_ID` / `RELEASE_APP_PRIVATE_KEY` repository secrets so
   Release Please's pull requests trigger CI and can create tags/releases.
4. Merge the Release Please pull request to tag and publish `vX.Y.Z`.

## Upgrade and deprecation policy

- Patch releases fix bugs without config or contract changes.
- Minor releases may add config fields, CLI flags, exit codes or contracts in a
  backwards-compatible way; unknown existing fields and payload contracts remain
  valid.
- Major releases may change or remove config fields, CLI flags, exit codes,
  payload contracts or the review criteria version.
- Breaking changes are listed under **Changed** or **Removed** in
  `CHANGELOG.md` with the replacement and migration notes.
- Deprecated config fields or flags are documented in the changelog at least one
  minor release before removal and emit a documented replacement path.
- Action major tags move only within the same major version; pin an exact tag or
  SHA if you need no automatic minor/patch movement.
