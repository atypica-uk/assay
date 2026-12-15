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

- Versions follow Semantic Versioning (`MAJOR.MINOR.PATCH`).
- `package.json`, `src/version.ts`, and the top `CHANGELOG.md` section must
  agree; `npm run release:check` verifies them.
- Releases are immutable tags `vX.Y.Z`, e.g. `v0.1.0`.
- Each release also moves the compatible major tag `vX` (initially `v0`) to the
  same commit. Consumers can pin the immutable exact tag (`@v0.1.0`), the major
  tag (`@v0`), or a full commit SHA. Pinning an exact tag or SHA is recommended
  for production workflows.
- Release notes are generated from the commit history and the tarball plus
  `SHA256SUMS` are attached to the GitHub release.

## Release workflow

[`.github/workflows/release.yml`](../.github/workflows/release.yml) runs on
`v*.*.*` tag pushes and on manual `workflow_dispatch` dry runs.

The `build` job has read-only permissions and runs the full verification path:

1. Check out with persisted credentials disabled, install from the lockfile and
   run `npm run check`.
2. Verify `package.json`, `src/version.ts`, the top `CHANGELOG.md` section and
   the tag match.
3. Run `npm run smoke:pack`: build, `npm pack`, install the tarball into a clean
   project with scripts disabled, and exercise both the `assay` CLI and the
   package's library exports.
4. Build the release tarball and `SHA256SUMS` (relative filenames so
   `sha256sum -c` works from the release asset directory) and upload them as
   the `assay-release` artifact.

Manual `workflow_dispatch` runs the build job only, so a dry run exercises the
same verify, pack and smoke steps and produces the same tarball without
publishing—even if dispatched against a tag ref.

The `publish` job runs only for `push` events on `v*.*.*` tags, needs `build`,
and uses the `release` environment. It checks the downloaded artifact checksum,
publishes that tarball to npm with OIDC provenance, creates the GitHub release
with the same tarball and `SHA256SUMS`, and moves the major-version tag through
the GitHub API. It declares only `contents: write` (GitHub release and tag
update) and `id-token: write` (npm trusted publishing/provenance); checkout
credentials are not persisted. Top-level and build permissions remain
`contents: read`, and third-party actions are pinned by commit SHA.

## Trusted publishing setup

Publishing uses npm trusted publishing rather than a long-lived `NPM_TOKEN`.
One-time maintainer setup before the first tag:

npm OIDC trusted publishing requires the package to exist on npm before a
trusted publisher can be configured. If `@atypica/assay` is brand new, bootstrap
it once outside the tag workflow with a maintainer-authenticated publish (for
example a one-off initial version), then configure trusted publishing for
subsequent versions; do not push a tag for a version that was already published
manually.

1. On npm, configure the `@atypica/assay` package trusted publisher for GitHub
   Actions: repository `atypica-uk/assay`, workflow `release.yml`, environment
   `release`.
2. Create the `release` environment in GitHub repository settings (optionally
   add required reviewers or restrict tag deployments).
3. Push a `vX.Y.Z` tag matching `package.json` and `CHANGELOG.md`.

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
