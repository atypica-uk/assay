# Security model and limitations

Assay treats pull-request content, repository files, linked issues, comments,
the PR template, policy files, model output and GitHub responses as untrusted
input. This page summarizes the user-facing security model; the control matrix
and residual risks are in the [threat model](threat-model.md), and vulnerability
reporting is in [`SECURITY.md`](../SECURITY.md).

## Current limitation: embedded default and isolated mode

**By default the Foundry engine runs in embedded mode.** It executes in the
same process as the Assay CLI, uses the caller's workspace and process
environment, and is **not** an operating-system sandbox or credential
boundary. Specifically:

- The agent can read files in the configured workspace through its allowed
  tools. Check out only the PR repository and never place credentials or
  unrelated secrets in the workspace.
- Provider credentials are present in the host process environment. The
  embedded runtime is not isolated from them; the token-redaction and payload
  checks prevent Assay from writing tokens to generated context, prompts,
  payloads, logs or metrics, but they are not a substitute for process
  isolation.
- Use embedded mode only in a trusted local development environment or a
  least-privilege CI job. Do not run it on untrusted repository content in an
  environment with unrelated secrets.

**Isolated mode** (`runtime.mode: "isolated"`) runs Foundry's isolated executor
on Linux with Docker/Podman and mounts a filtered read-only workspace view for
the agent. With `runtime.vertex`, the Vertex plugin mints provider tokens on
the host and the agent container receives no provider credential.
`runtime.vertex.keyFilename` is rejected if it points inside the configured
workspace.

Isolated mode hides credential-shaped files instead of refusing the run. Before
any model call it builds a filtered workspace view without files matching the
name rules (`.env`, `.env.development`, `.env.local`, `.git-credentials`,
`.netrc`, Google application-default/OAuth/service-account credential JSON,
`gha-creds-*.json` from `google-github-actions/auth` and similar high-confidence
names), plus any workspace file referenced by `GOOGLE_APPLICATION_CREDENTIALS`,
`CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` or `GOOGLE_GHA_CREDS_PATH`, and
symlinks and hard links to them. The host checkout is left unchanged, so a
clean checkout can contain committed files such as `.env.development` and still
be reviewed, and host-side Vertex authentication can keep using a Google
credential file in the checkout. Conventional placeholders
such as `.env.example`, `.env.sample`, `.env.template`, `.env.dist` and
`.env.defaults` remain visible. In dependency/cache-named directories such as
`node_modules`, `vendor`, `target`, `.venv` and cache dirs, tracked files remain
visible with the same credential rules applied when the workspace is in a git
worktree, while untracked dependency and cache content is omitted; non-git
workspaces or unavailable git metadata omit those directories entirely. Omitted
or filtered directories are named in the warning and agent prompts. Every isolated agent stage (finder,
verifier, suggestion author/vetter and summarizer) uses the same filtered
view; matching changed-file diff blocks are withheld from isolated-mode
prompts. A warning lists hidden paths and omitted directories (never contents), and prompts tell
agents which paths are hidden so they do not report them as missing. If the
scan cannot complete or masking fails, the run fails closed with
`CONFIG_INVALID` before any model call.

Every agent descriptor declares an explicit deny-all permission list plus
read/glob/grep allows (or deny-all only for the summarizer), and isolated
workflow steps carry per-stage capability sets (`tools`, workspace path root,
`allowShell: false`). Optional isolated-only brokered tools use the first-party
Foundry plugins: `github_api` keeps the GitHub token host-side and allows reads
under per-stage repository scope (writes disabled), while `http_get` enforces an
exact per-stage host allowlist, SSRF guards, redirect refusal and bounded text
responses. Both are policy-checked per stage and audited in the telemetry
snapshot. Because these plugins rely on host policy/audit callbacks, Assay
passes Foundry's explicit `runtime.broker.mode: "host"` compatibility option:
handlers execute in the trusted host process with the caller's privileges,
while the agent container remains isolated and networkless. Foundry's broker
sidecar path is not used for these callback-based plugins until declarative
hooks are designed (Foundry FUP-28); review the credentials available to the
Assay host process accordingly. In host mode `http_get` still enforces exact
per-stage host allowlists, redirect refusal and preflight rejection of
private/reserved addresses, but it does not pin the resolved address across
the fetch (retaining the DNS-rebinding residual) and permits HTTP(S); sidecar
mode would enforce HTTPS-only and pinned-address SSRF/TLS controls in the host
relay. Migrating to sidecar mode is tracked as FUP-7.

## Trust boundaries

1. **Pull-request context → host.** Host prefetch reads over the configured
   GitHub origin, refuses redirects, bounds response bytes/time, and records
   optional read failures as `context.degraded`. Required reads fail before
   model calls. The GitHub token is used only by host clients and is never
   placed in context, prompts, payloads, logs or errors.
2. **Context → model prompts.** Untrusted text is serialized as escaped data
   inside explicit delimiters, bounded per field, and accompanied by
   instructions saying it is not an instruction. Prompt injection cannot be
   eliminated; a successful injection can affect review quality. Host
   invariants limit the impact: the model cannot choose a verdict, submission
   action, label, reviewer or write.
3. **Model output → host.** Strict schemas reject unknown fields. Verification
   must cover every finding; malformed, missing, failed or conflicting verdicts
   become `unknown`. The host computes the verdict and blocking set from
   confirmed findings. Completed verdicts use verifier confidence: refuted
   stays refuted, while low-confidence confirmations get a distinct
   `low_confidence` status, never block and are not published. `unknown` is
   reserved for unusable/failed/conflicting verification. Submission and
   annotations publish only confirmed findings; refuted, low-confidence and
   unknown candidates remain in the payload for debugging/evaluation. The
   summarizer receives only confirmed findings. Summary output can only set
   `overview` and `residualRisks`.
4. **Host → GitHub writes.** Only host code creates reviews, inline comments,
   replies, dismissals, thread resolutions, labels or reviewer requests. Access
   policy runs before prefetch/model calls. Dry run performs no writes. Review
   and finding markers are deterministic and sanitized from untrusted text;
   retries are idempotent. Missing write permission fails with
   `PERMISSION_DENIED`.
5. **Repository and tools → host.** The agent tool surface is:

   | Agent | Tools |
   | --- | --- |
   | finder, verifier, suggestion author/vetter | `read`, `glob`, `grep` |
   | finder/verifier/suggester when enabled in `brokeredTools` | plus `github_api` and/or `http_get` (isolated mode only) |
   | summarizer | none |

   There is no shell, write, edit, `git_*` or submission tool exposed to the
   model; brokered `github_api` writes are disabled and both plugins run
   host-side with explicit per-stage policy. Assay does not execute pull-request
   code, tests or commands. Embedded file tools are not OS-sandboxed (see the
   limitation above).
6. **Host network egress.** Host GitHub calls use the configured origin and
   refuse redirects. The embedded Foundry runtime contacts the selected model
   provider with the host-side provider credential. Optional isolated-mode
   `github_api` uses the host-held token and fixed `api.github.com` path
   allowlist; `http_get` uses exact per-stage host allowlists, normalized URL
   checks, redirect refusal and SSRF guards. Both are trusted first-party
   plugins compiled into the host process.
7. **Supply chain.** Node is pinned, npm dependencies are locked, third-party
   Actions are pinned by SHA, and deterministic CI needs no tokens, network or
   Docker. Releases publish the built npm package with OIDC provenance through
   a least-privilege release workflow; tagged Action runs install the exact
   matching package version with lifecycle scripts disabled. See
   [Release and distribution](release.md). The transitive `glob` advisory is
   tracked in [follow-ups](followups.md).

## Host-owned side effects

The model never decides whether to submit, dismiss, resolve, label, request a
reviewer or write a file. The host:

- gates access and checks the base-branch policy before model calls;
- prefetches bounded context and tokenizes no credentials into prompts;
- validates the final payload and applies policy clamps;
- submits one idempotent review with deterministic markers when `--dry-run` is
  absent and `--github` is used;
- appends metrics/job summaries without letting a write failure alter a review
  result.

A compromised host or workflow can still use the scopes granted to it. Keep
`permissions` minimal: read-only for dry runs; add `pull-requests: write` and,
only with labels, `issues: write` for submission.

## Credential checklist

- Pass provider credentials through the environment name in
  `provider.apiKeyEnv`; never store keys in `assay.json`, prompts, commit
  history or workflow YAML values.
- Pass `GITHUB_TOKEN` (or the configured `github.tokenEnv`) from
  `github.token` or a GitHub App installation token. Do not print it or pass it
  to checkout.
- Use `actions/checkout` with `persist-credentials: false` and check out the PR
  head SHA as in the reference workflow.
- Do not enable forks or Dependabot unless you understand that they may not
  receive ordinary repository secrets and that enabling them opts into running
  their PR content.
- Restrict organization/team membership access with least privilege; a missing
  permission fails closed with `PERMISSION_DENIED`.
- Never commit `.env` files or credential files into the workspace Assay reads.
  Isolated mode hides name-matched and Google env-referenced files in its
  filtered view, but embedded mode does not, and hiding can still miss
  ordinary-named files not referenced by a credential environment variable or
  inline secrets.
- Treat `assay.json` as trusted repository configuration: it controls access
  policy, GitHub origin/token environment names, provider environment names
  and brokered tool scopes. A pull request that can change it can change review
  behavior and egress. For untrusted PRs, protect the config path with
  CODEOWNERS/branch rules or review from a trusted base-branch config; Assay
  does not load arbitrary plugin packages named in `assay.json`.

## Limitations not hidden in implementation details

- Prompt injection can change review content; it cannot change host verdict
  rules or trigger writes.
- Review quality depends on the model and provider; malformed or unavailable
  models degrade or fail closed as documented, not into approval.
- Embedded mode has no OS sandbox, no network namespace isolation and no
  credential separation; treat it as a development surface. Isolated mode adds
  the filtered read-only workspace view that hides credential-shaped files,
  withholds matching changed-file diff blocks, keeps the host checkout
  unchanged, and fails closed on scan or masking errors; it also adds the
  host-side Vertex token boundary, explicit per-stage guard policies and
  optional audited brokered tools. Credential hiding is name- and
  env-reference-based, so it does not detect secrets in arbitrary
  ordinary-named files or metadata; a hidden-named symlink is omitted, but an
  ordinary-named target it pointed to remains visible unless separately
  matched or referenced by a credential environment variable. Caller-supplied
  Foundry plugins execute trusted host code; review and pin them like any host
  dependency.
- A single in-flight model turn can overshoot a budget before the next event.
- Model-provider availability, pricing and rate limits are outside Assay's
  control; usage/cost can be zero when a provider does not report it.
- This project does not run pull-request code or tests.

## Reporting

Report suspected vulnerabilities through GitHub private security advisories for
this repository as described in [`SECURITY.md`](../SECURITY.md). Do not open a
public issue with exploit details.
