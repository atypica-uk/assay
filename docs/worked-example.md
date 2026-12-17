# Worked example

This walkthrough uses the small public pull-request fixture bundled at
`fixtures/pr-basic`: a three-file change that adds a retry helper, a test file
and a documentation rename. It is a self-contained stand-in for a small public
repository and runs without network, credentials or Docker.

## Environment

- Node **26.4+** (or `mise install` using `.node-version`).
- The repository checkout at any clean commit.
- No provider key, GitHub token or Docker daemon for the fixture steps.
- For the optional real GitHub step: network access and a read-only
  `GITHUB_TOKEN`; for a real model review: the provider credential named in
  `assay.example.json`.

## 1. Build and validate

```sh
npm ci
npm run build
node dist/cli.js validate-config --config assay.example.json
```

Expected output starts with `Configuration valid:`, the resolved workspace and
a `Models:` block with the resolved chain for `find`, `verify` and `summarize`
(`anthropic/claude-sonnet-5-5` for each stage in the example). The config is
valid without any provider key because validation does not call a model.

## 2. Produce the review payload and telemetry

Run the keyless noop engine against the fixture. It validates context and the
contract, but intentionally reports no findings:

```sh
set +e
GITHUB_STEP_SUMMARY=assay-summary.md node dist/cli.js review \
  --config assay.example.json \
  --fixture fixtures/pr-basic \
  --engine noop \
  --annotations \
  --output review.json \
  --metrics assay-metrics.prom \
  --dry-run
code=$?
set -e
printf 'exit code: %s\n' "$code"
```

Expected results:

- exit code `10` (`comment` verdict; not an error);
- stdout begins with a GitHub annotation line such as
  `::warning title=Assay review (comment)::...`;
- `review.json` contains a valid contract v1 payload with `pr.number` 42,
  `findings: []`, verdict `comment` and coverage noting 3 files reviewed;
- `assay-metrics.prom` contains bounded Prometheus metrics including
  `assay_review_info{verdict="comment"} 1`;
- `assay-summary.md` contains `## Assay review: comment`;
- stderr includes the compact one-line review summary and
  `assay: dry run (noop engine); nothing submitted`.

Inspect the outputs:

```sh
head -20 review.json
cat assay-metrics.prom
cat assay-summary.md
```

The summary/job files and metrics are written from the same final payload used
for annotations and submission. The noop engine's empty findings are expected;
a real model review is needed to find issues.

## 3. Optional: review with a real model

```sh
ANTHROPIC_API_KEY=... node dist/cli.js review \
  --config assay.example.json \
  --fixture fixtures/pr-basic \
  --dry-run \
  --output review.json
```

This calls the configured provider through Foundry's embedded runtime and is
non-deterministic. It needs network access and the named credential. The
fixture scripted model in `fixtures/pr-basic/scripted-model.json` is only used
by the deterministic test suite; it is not loaded by the CLI.

## 4. Optional: read a real public pull request

Choose any public repository and open pull request you can read, then prefetch
it on the host with a read-only token:

```sh
GITHUB_TOKEN=... node dist/cli.js review \
  --config assay.example.json \
  --github \
  --repo owner/name \
  --pr 123 \
  --engine noop \
  --dry-run \
  --annotations \
  --output review.json
```

- The host reads PR metadata, changed files, diff, commits, linked issues,
  template, policy files and prior threads with bounded sizes/pagination.
- `--dry-run` performs no writes. Passing `--engine noop` keeps this a keyless
  context smoke test; omit it to run Foundry after checking out the PR head in
  the configured workspace and exporting the provider credential.
- Without `--dry-run`, the same command submits through the host token and
  needs `pull-requests: write` (and `issues: write` when labels are configured).

## 5. Use the GitHub Action

For this repository itself, build the bundle and reference the local action in
a workflow (run `npm ci && npm run build` first), or use the reference workflow
with a published release tag such as `atypica-uk/assay@v0.1.1` (or moving major
tag `@v0`); see [Release and distribution](release.md):

```yaml
permissions:
  contents: read
  pull-requests: read
  issues: read
env:
  ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
  GITHUB_TOKEN: ${{ github.token }}
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7
    with:
      persist-credentials: false
      ref: ${{ github.event.pull_request.head.sha }}
  - uses: ./path/to/assay
    with:
      config: assay.json
      dry-run: "true"
```

Copy [`examples/workflows/assay-review.yml`](../examples/workflows/assay-review.yml)
for the complete reference workflow with concurrency, fork/Dependabot policy
and per-PR cancellation. For submission, set `dry-run: "false"` and grant
`pull-requests: write` (plus `issues: write` only with labels).

## Cleanup and next steps

Remove the generated `review.json`, `assay-metrics.prom` and
`assay-summary.md` when finished. Continue with:

- [Configuration reference](configuration.md)
- [Worked criteria and policy examples](criteria.md) and [Policy](policy.md)
- [Troubleshooting](troubleshooting.md)
- [Security model and limitations](security.md)
