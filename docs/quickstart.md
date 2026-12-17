# Quickstart

This page gets a new user from a clean checkout to a validated payload and a
GitHub Action dry run. Read the current security limitation before running
against a repository:

> **Current runtime limitation:** the Foundry engine runs in **embedded mode**
> by default. Embedded mode uses the caller's workspace and process environment
> and is not an OS or credential sandbox. Isolated mode (`runtime.mode:
> "isolated"`) is available on Linux with Docker/Podman with a filtered
> read-only workspace view that hides credential-shaped files, explicit
> per-stage guard policies and optional brokered tools. Do not run the embedded
> engine with untrusted repository content in an environment that holds
> unrelated secrets. See
> [Security model and limitations](security.md).

## Prerequisites

- **Node 26.4 or newer** (`.node-version` selects 26.14; `mise` can install it).
- **npm** for dependency installation from `package-lock.json`.
- For a real GitHub read or submission: a GitHub token in the environment named
  by `github.tokenEnv` (`GITHUB_TOKEN` by default).
- For a real model review: a provider credential in the environment named by
  `provider.apiKeyEnv` (for example `ANTHROPIC_API_KEY` for Anthropic) and
  network access to that provider.
- No Docker daemon is required for the default embedded runtime. Isolated mode
  (`runtime.mode: "isolated"`) requires Linux Docker/Podman; see
  [Troubleshooting](troubleshooting.md#docker-and-isolated-mode).

## Install from npm

The published package is [`@atypica/assay`](https://www.npmjs.com/package/@atypica/assay)
(Node 26.4+). It provides the `assay` CLI and typed library imports.

```sh
npm install @atypica/assay
npx assay version

# Or install the CLI globally
npm install -g @atypica/assay
assay version
```

Create a configuration and run a keyless dry run against a GitHub pull request:

```sh
cat > assay.json <<'JSON'
{
  "version": 1,
  "model": { "provider": "anthropic", "model": "claude-sonnet-5-5" },
  "provider": { "apiKeyEnv": "ANTHROPIC_API_KEY" }
}
JSON
npx assay validate-config --config assay.json
GITHUB_TOKEN=... npx assay review --config assay.json \
  --github --repo owner/name --pr 123 --engine noop --dry-run
```

Omit `--engine noop` for a model review after checking out the PR head in the
configured `paths.workspace`; see [Configuration](configuration.md) and
[Provider setup](providers.md). The programmatic API is also exported from
`@atypica/assay` (`loadConfig`, `runReview`, and other types/helpers).

For reproducible CI installs, pin an exact version with
`npm install --save-exact @atypica/assay@<version>` and use the matching GitHub
Action tag (or `@v0` for the moving compatible major tag).

### Override the workspace for one run

Use `--workspace <path>` on `review` or `validate-config` when one shared
configuration should target another checkout. Relative override paths resolve
from the current working directory, unlike `paths.workspace`, which resolves
from the configuration file directory. The override takes precedence even if
the configured workspace does not exist.

```sh
node dist/cli.js validate-config \
  --config assay.example.json \
  --workspace /path/to/checkout

node dist/cli.js review --config ~/shared/assay.json --workspace . \
  --github --repo owner/name --pr 123 --dry-run
```

The overridden path must exist and be a directory, and isolated-mode workspace
safety checks (`runtime.vertex.keyFilename`, credential masking and filtering)
apply to it.
For an `--github` Foundry run, it must also be a clean git checkout at the PR
head; see below.

## Local run from a clean checkout

From the repository root:

```sh
mise install
npm ci
npm run build
node dist/cli.js validate-config --config assay.example.json
```

`validate-config` prints `Configuration valid:`, the resolved workspace and
the resolved model chain for `find`, `verify` and `summarize` (with or without
a `modelPreset`). If `mise` is not available, install Node 26.4+ and run the
same commands starting from `npm ci`.

Run the bundled keyless smoke review:

```sh
node dist/cli.js review \
  --config assay.example.json \
  --fixture fixtures/pr-basic \
  --engine noop \
  --dry-run
```

This prints a normalized review payload for the fixture PR. The noop engine
does not call a model and returns the `comment` verdict, so the command exits
with code `10`; that is a verdict exit code, not a crash. Exit codes are `0`
approve, `10` comment, `20` request_changes, `1` runtime/policy/submission
failure, `2` usage error, `130` aborted by `SIGINT` and `143` aborted by
`SIGTERM`.

Add workflow annotations, bounded metrics and a job summary:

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
printf 'verdict exit code: %s\n' "$code"
```

`review.json` is pure JSON because `--output` writes the payload directly; the
`--annotations` lines are printed to stdout for GitHub Actions. See
[Observability](observability.md) for metric names and query examples.

### Run the Foundry engine locally

Omit `--engine noop` and provide the provider key. The fixture workspace is
this repository, and the model still receives the bounded fixture context:

```sh
ANTHROPIC_API_KEY=... node dist/cli.js review \
  --config assay.example.json \
  --fixture fixtures/pr-basic \
  --dry-run
```

The real model result is non-deterministic; validate the printed payload and
check the stderr compact summary. Use `--model provider/model[@variant]` for a
one-run model override. Provider setup and current Vertex/OpenAI-compatible
support are described in [Provider setup](providers.md).

### Run against a real pull request

The host prefetches PR metadata, files, diff, commits, linked issues, template,
policy files and prior threads before any model turn. A read-only token is
enough for `--dry-run`:

```sh
GITHUB_TOKEN=... node dist/cli.js review \
  --config assay.example.json \
  --github \
  --repo owner/name \
  --pr 123 \
  --engine noop \
  --dry-run
```

Replace `owner/name` and `123` with a repository and pull request number you
can access. Omit `--engine noop` for a model review after checking out the PR
head in the configured `paths.workspace` (or pass `--workspace <path>`).
Before starting Foundry for a `--github` run, Assay verifies on the host that
the workspace is a git checkout rooted at that directory, its `HEAD` equals the
PR `headSha`, and there are no uncommitted tracked changes. A non-git directory
or mismatch fails with `CONTEXT_INVALID` before any model call. For an
intentional mismatch, `--allow-workspace-mismatch` continues and prints a
warning. Never add `--dry-run` when you want submission; without `--dry-run`, a
`--github` run posts host-side through the token and requires the write scopes
in [Action and permissions](action.md). Local runs without `--github` are
dry-run only.

## GitHub Action quickstart

The reference workflow is
[`examples/workflows/assay-review.yml`](../examples/workflows/assay-review.yml).
It runs on `pull_request`, uses read-only permissions, checks out the PR head
without persisted credentials and cancels superseded runs per PR.

1. Add a configuration file named `assay.json` at the repository root. Start
   from [`assay.example.json`](../assay.example.json) or the minimal config:

   ```json
   {
     "version": 1,
     "model": { "provider": "anthropic", "model": "claude-sonnet-5-5" },
     "provider": { "apiKeyEnv": "ANTHROPIC_API_KEY" }
   }
   ```

2. Add the provider credential as a repository secret, for example
   `ANTHROPIC_API_KEY`, and copy the reference workflow to
   `.github/workflows/assay-review.yml`.

3. For a dry run, keep `permissions` read-only and `dry-run: "true"` as shown
   in the reference workflow. The Action sets up Node from the action's
   `.node-version` and runs `dist/cli.js review --config ... --github
   --annotations --dry-run`.

4. To submit reviews, set `dry-run: "false"` and grant:

   ```yaml
   permissions:
     contents: read
     pull-requests: write
     issues: write   # only when submit.labels is configured
   ```

   The Action still treats verdict exit codes `10` and `20` as successful step
   completion and surfaces the review/verdict through annotations; runtime
   errors, usage errors and signal aborts fail the step. See
   [Action, permissions and access](action.md).

**Action availability:** releases are published from `vX.Y.Z` tags and move the
compatible major tag (`v0`). Tagged Action runs install the matching published
`@atypica/assay` package version into `RUNNER_TEMP` with scripts disabled. Pin
an exact tag or commit SHA for production. For a local checkout, run
`npm ci && npm run build` and point `uses:` at that action directory, or use the
CLI commands above. See [Release and distribution](release.md).

## Next steps

- [Configuration reference](configuration.md) — every field, default and bound.
- [Provider setup](providers.md) — credentials, variants and current route
  limitations for Anthropic, Vertex and OpenAI-compatible backends.
- [Review criteria](criteria.md) and [Policy and approval gate](policy.md) —
  select/override criteria and add a base-branch policy file.
- [Worked example](worked-example.md) — a runnable walkthrough on the bundled
  small repository fixture.
- [Troubleshooting](troubleshooting.md) — permissions, model errors, rate
  limits, timeouts and isolated-mode host requirements.
