# Troubleshooting

The CLI prints `<code>` labels such as `[REVIEW_FAILED]` on stderr and maps
runtime/policy/submission errors to exit code `1`, usage errors to `2`, normal
verdicts to `0` approve, `10` comment or `20` request_changes, and signal
aborts to `130` (`SIGINT`) or `143` (`SIGTERM`).

## Configuration and validation

- **`[CONFIG_MISSING]`** — the `--config` path does not exist relative to the
  current directory. Pass the path explicitly or run from the config directory.
- **`[CONFIG_INVALID]`** — the file is malformed JSON/YAML, has an unknown key,
  wrong type, out-of-range value, duplicate model in a chain, missing workspace
  directory or unknown variant. In isolated mode, credential-scan or masking
  failures before model calls also use `CONFIG_INVALID` (see
  [Docker and isolated mode](#docker-and-isolated-mode)). The message includes
  field locations; run `node dist/cli.js validate-config --config assay.json`.
  Every field and bound is listed in [Configuration](configuration.md).
- **`Configuration must be a .json, .yaml or .yml file`** — rename the config
  to one of the accepted extensions.
- **`Configured workspace does not exist` / `Workspace does not exist`** —
  `paths.workspace` resolves relative to the config file directory. Override it
  for one run with `--workspace <path>` (relative paths then resolve from the
  current working directory), or create the directory/use `.`. The override is
  accepted by both `review` and `validate-config`, and takes precedence even
  when the configured workspace is missing.
- **Unknown variant / variant cannot be validated** — add a `modelMetadata`
  entry for the provider and model id whose `variants` includes the configured
  variant, or remove the variant. See [Provider setup](providers.md#variants-and-model-metadata).

## Context and source errors

- **`[CONTEXT_INVALID] Provide --fixture or --event (or set GITHUB_EVENT_PATH)`**
  — give one context source. `--fixture <dir>` reads `pr.json`, optional
  `files.json`/`commits.json`/`diff.patch`; `--event <file>` reads a GitHub
  `pull_request` event; `--github` prefetches from the API.
- **`[CONTEXT_INVALID]` missing GitHub token** — set the environment variable
  named by `github.tokenEnv` (default `GITHUB_TOKEN`). Local GitHub runs always
  require a token even for public reads in the current implementation.
- **`[CONTEXT_INVALID]` `Workspace HEAD does not match PR head` /
  `Workspace is not a git checkout` / `Workspace has uncommitted tracked changes`**
  — for `--github` Foundry runs, the effective workspace must be a clean git
  checkout at the PR head. The error includes the workspace path, expected and
  actual SHA (or the non-git/subdirectory/dirty reason). Check out the PR head
  (for example `git -C <workspace> checkout --detach <headSha>`), pass
  `--workspace <path>` for another checkout, or use
  `--allow-workspace-mismatch` to continue intentionally with a warning.
  Fixture, `--event` and `--engine noop` runs do not require this check.
- **`[CONTEXT_INVALID]` malformed JSON/context** — fixture or event files are
  invalid, or GitHub returned an unexpected required response. Missing optional
  prefetch reads degrade into `context.degraded`; required files/PR metadata
  fail closed.
- **`[CONTEXT_INVALID] refused a redirect` / exceeded bytes** — GitHub API
  redirects are refused for security; oversized required responses fail closed.
  Check `github.apiUrl` and retry; do not point it at a proxy that redirects.
- **`Provide either --fixture or --event, not both`**, **`--github cannot be
  combined with --fixture`**, **`--repo`/`--pr require --github`** — these are
  usage errors (exit code `2`); adjust flags.

## Access and permissions

- **`[ACCESS_DENIED]`** — the access policy rejected the event before prefetch
  or model calls. Reasons are included: event action is not reviewable,
  repository visibility disabled, fork pull request, Dependabot pull request,
  or author association/allowlist mismatch. Check `access` in
  [Configuration](configuration.md#paths-and-access) and the decision rules in
  [Action](action.md#access-policy).
- **`[PERMISSION_DENIED]` during prefetch** — grant read scopes:
  `contents: read`, `pull-requests: read` and `issues: read` (the last for
  linked issues). The message names the required scope. Check the token is not
  expired and belongs to the repository.
- **`[PERMISSION_DENIED]` during organization/team checks** — reading
  organization or team membership needs organization read permission
  (`read:org` or equivalent) on the token, or use `access.authors` as an
  allowlist.
- **`[ACCESS_DENIED] ... pull_request action "labeled" ...`** — label-triggered
  reviews are disabled by default. Add the added label to
  `access.triggerLabels` and use a `pull_request` workflow with
  `types: [labeled]` as in [Action](action.md#label-triggered-reviews).
  Unrelated labels report `label "..." is not configured in
  access.triggerLabels`; a `labeled` event without label data is also denied.
- **`[PERMISSION_DENIED]` during submission** — grant `pull-requests: write`
  for reviews, inline comments, dismissals, thread resolution and reviewer
  requests, and `issues: write` only when `submit.labels` is configured.
- **Missing secrets on fork/Dependabot PRs** — forks and Dependabot do not
  receive ordinary repository secrets by default. Enabling them in `access`
  only works if your workflow makes the provider credential available; do not
  expose secrets to untrusted PRs.
- **Verdict codes in logs** — `10`/`20` are review verdicts, not failures. The
  Action converts verdict codes to success while runtime/usage codes `1`/`2`
  and signal aborts `130`/`143` fail the step. Use `--annotations` for visible
  verdict lines.

## Model errors

- **`[REVIEW_FAILED] Missing provider credential: set ANTHROPIC_API_KEY`** —
  `provider.apiKeyEnv` names an environment variable that is absent or empty.
  Export it or add it to the Action job env from a secret. Never write the key
  in `assay.json`.
- **`provider.baseUrl is not supported yet`** — the engine rejects custom base
  URLs, including for OpenAI-compatible backends, until that route is wired
  (#15). Remove `provider.baseUrl` and use a built-in provider (for example
  `openrouter`) or the isolated Vertex route. See [Provider setup](providers.md).
- **`[REVIEW_FAILED] No finder completed`** — every finder failed or returned
  invalid output; the message includes step reasons. Check the model id is
  valid for the provider, the provider is reachable with the credential, and
  the model supports the required tools. The run fails closed rather than
  producing an approval.
- **Malformed/empty verifier or summary output** — a bad verifier verdict
  becomes `unknown` for that finding and forces at least `comment`; a failed
  summary falls back to a deterministic overview. Other findings are not
  corrupted.
- **`BUDGET_EXCEEDED` / `REVIEW_FAILED` after budget exhaustion** — raise
  `limits.maxTurns`, `limits.maxTokens`, `limits.maxCostUsd` or
  `limits.timeoutMs` if appropriate, reduce `review.finders` or PR size, and
  check provider-reported usage. Stage budgets are shares of the configured
  limits; see [Configuration](configuration.md#limits).
- **`[REVIEW_ABORTED]`** — the run was cancelled (for example a superseded
  workflow run or an AbortSignal). Re-run when ready; a retried run is
  idempotent.
- **`[POLICY_INVALID]`** — the configured `review.policyFile` is missing from
  the base ref, truncated, invalid JSON/YAML, has unknown references or a
  condition cycle. Fix the policy on the base branch; see
  [Policy](policy.md). Policy errors fail before any model call.

## Rate limits and timeouts

- **GitHub API rate limit (`HTTP 403 (rate limited)`)** — prefetch or
  submission hit the token's rate limit. Wait for reset, use a token with a
  higher limit, or let optional reads degrade; required reads fail closed.
  GitHub requests have a 60-second timeout and bounded response sizes.
- **GitHub network error** — DNS, connectivity or a request timeout surfaces
  as a GitHub API network error. Check connectivity to `github.apiUrl`, retry
  the run and keep timeouts bounded.
- **Submission failed after a lost response** — retries are safe: Assay looks
  up the deterministic review marker before posting, so a retry after a lost
  response does not duplicate the review. Check the first review before forcing
  another run.
- **Model provider timeout/rate limit** — surfaces as run failures or
  per-finding verification failures, bounded by workflow budgets. Check
  provider status/quota, lower review level or findings, or switch the model
  chain. `limits.timeoutMs` bounds the overall review; stage budgets reserve
  most time for find/verify. A single in-flight provider turn can overshoot
  slightly before the next budget event.

## Docker and isolated mode

The Foundry engine runs in **embedded mode** by default and requires no Docker.
Set `runtime.mode` to `isolated` to use Foundry's isolated executor (for
example with the `runtime.vertex` provider plugin).

Isolated mode host requirements:

- Linux host with a working Docker or Podman daemon; the runner creates a
  sibling container and communicates over container-created Unix sockets;
- read-only checkout mount and no provider/GitHub credentials inside the agent
  container;
- optional brokered tools and host-side provider proxying;
- credential-shaped files (`.env`, `.env.development`, `.git-credentials`,
  `.netrc`, Google credential JSON, `gha-creds-*.json` and similar names) are
  hidden from every agent stage through a filtered workspace view, including
  tracked and untracked files and symlinks or hard links to them; workspace
  files referenced by `GOOGLE_APPLICATION_CREDENTIALS`,
  `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` or `GOOGLE_GHA_CREDS_PATH` are hidden
  regardless of filename, while placeholders such as `.env.example` stay
  visible. Dependency/cache-named directories keep tracked files (with the same
  credential rules) when the workspace is in a git worktree and omit untracked
  content; non-git workspaces or unavailable git metadata omit those directories
  entirely. Omitted or filtered directories are named in the warning and agent
  prompts. The host checkout is unchanged,
  matching changed-file diff blocks are withheld, and a warning lists hidden
  paths and omitted directories (never contents). Scan or masking failures stop the run with
  `CONFIG_INVALID` before any model call;
- explicit per-stage guard allowlists and per-turn capabilities (tools
  `read`/`glob`/`grep` plus any configured `github_api`/`http_get`, workspace
  path root, `allowShell: false`, none for the summarizer).

Docker Desktop and Podman VMs on macOS/Windows do not provide the socket
topology required by Foundry isolated mode. The documented fallback is embedded
mode on a trusted host, with the
[security limitations](security.md#current-limitation-embedded-default-and-isolated-mode) made
explicit. Do not treat embedded mode as equivalent to isolated mode.

## When reporting a problem

Include the command, config field names (not credential values), the error code
and message, and whether the run used `--fixture`, `--event` or `--github`.
Never paste tokens, provider keys or private repository content into public
issues. Security issues go through [`SECURITY.md`](../SECURITY.md).
