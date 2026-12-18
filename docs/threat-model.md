# Assay threat model

Assay reviews repositories and pull requests it does not control. This document
records the trust boundaries, the controls that exist today, and what remains
explicitly out of scope. It is updated when a boundary changes. For the
user-facing summary and limitations, see [Security model and limitations](security.md).

## Assets

- The GitHub token used by the Action or local runner.
- The model-provider credential.
- Repository contents and pull-request data, including private repositories.
- Review integrity: the findings, verdict and comments posted to GitHub.
- The host machine and the Actions runner.

## Trust boundaries

| ID | Boundary | Untrusted input | Current controls | Residual risk |
| --- | --- | --- | --- | --- |
| T1 | Pull-request context → host | PR body, titles, diffs, changed files, commit messages, linked issues, comments, review threads, templates and policy files | Host prefetch reads over a fixed GitHub origin with no redirects, 60s request timeout, byte/count limits and clipped prompts. Payloads and errors never include tokens. All prefetched text is serialized as escaped untrusted data. | Prefetched text can still influence the model; see T2 and T5. |
| T2 | Context → model prompts | T1 inputs plus prior model/tool output replayed into later prompts | Prompt delimiters have `<`/`>` escaped in JSON, context is bounded per field, prompts state that context and findings are untrusted data, and deterministic tests cover start/middle/end placement and replay. | Prompt injection cannot be eliminated. A successful injection can change review quality. Host invariants below limit it to review content, never actions. |
| T3 | Model output → host | Findings, verification verdicts, summaries, suggestions | Strict Zod schemas reject unknown fields; findings without anchors are explicitly unanchored; verification must cover every finding; conflicts and missing verdicts stay `unknown`; completed verdicts use verifier confidence, with refuted terminal and low-confidence confirmations in a separate `low_confidence` status; only confirmed findings can block or be published, while refuted/low-confidence/unknown candidates stay in the payload; summary output may only set `overview` and `residualRisks`. | A manipulated verifier can still cause a false negative or false positive; review quality is not a security boundary against a compromised model. |
| T4 | Host → GitHub writes | Review payloads and configured labels/reviewers | Only host code submits, dismisses, resolves threads, labels or requests reviewers. Access is gated by policy before any model run. Dry-run performs no writes. Reviews are idempotent by payload marker. Untrusted text is sanitized so it cannot spoof review/finding markers. Missing write permission fails with `PERMISSION_DENIED`. | A compromised host or workflow can still write with the token it was granted. Use minimum scopes. |
| T5 | Credentials → agent | Provider/GitHub secrets, credential-shaped workspace files, PR diffs | GitHub token is used only by host prefetch, submission and the optional host-side `github_api` broker; it is never placed in context, prompts, payloads, errors or the agent container. Provider key is read from the environment by Foundry and not written into prompts or artifacts. In isolated mode a filtered read-only workspace view omits credential-shaped files matched by name (including tracked and untracked files, high-confidence names such as `gha-creds-*.json`, symlinks and hard links to them), also omits workspace files pointed to by `GOOGLE_APPLICATION_CREDENTIALS`, `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` or `GOOGLE_GHA_CREDS_PATH`, keeps placeholder environment files, preserves tracked files under dependency/cache-named directories when the workspace is in a git worktree (while applying the same credential rules and omitting untracked dependency/cache content; non-git workspaces or unavailable git metadata omit those directories entirely and report them), names omitted or filtered directories in warnings and prompts, preserves the host checkout for host-side Vertex token minting, withholds matching changed-file diff blocks and fails closed on scan or masking errors. Warning and prompt text list hidden paths and omitted directories only, never contents. | **Embedded mode is not a credential boundary.** The default engine runs in-process with the caller's workspace and environment and can read committed or untracked credential files. Isolated mode mints Vertex tokens host-side and keeps them out of the agent container; the brokered GitHub token stays in the host broker. Hiding is filename- and env-reference-based and does not detect secrets in arbitrary ordinary-named files or commit metadata. See "Current runtime limitation". |
| T6 | Agent tools → repository | Model-chosen tool calls | Agent descriptors declare explicit deny-all permissions with allow rules for `read`, `glob` and `grep` on finders, verifiers and suggestion author/vetters, and deny-all with no tools for the summarizer. Optional isolated-only brokered tools add `github_api` (read-only, per-stage repository policy, fixed `api.github.com` path allowlist, host-held token) and/or `http_get` (per-stage exact host allowlist, SSRF/redirect refusal, bounded text) to enabled stages only. In isolated mode every workflow step carries a strict capability set (`tools` intersection, workspace path root, `allowShell: false`) enforced per turn, and every stage reads the filtered workspace view rather than the host checkout; the live isolated test asserts the generated guard manifest/permissions, the filtered read-only mount, hidden-file read/grep/symlink probes, no network and dropped capabilities. The engine does not expose shell, write, edit, `git_*` or submission tools to the agent. | Embedded tools are not OS-sandboxed; embedded mode relies on descriptor tool allowlists and rejects brokered tools. Isolated mode provides a filtered read-only workspace mount and explicit per-stage capabilities; filename/env-reference hiding can miss arbitrary ordinary-named secrets; brokered tool policy/audit callbacks run under Foundry's explicit host-broker compatibility mode as trusted host plugin code (the broker sidecar is not used for those callbacks until Foundry FUP-28), and upstream tool output is untrusted prompt input. Host-mode `http_get` keeps a DNS-rebinding residual (preflight lookup, no pinned connection) and permits HTTP(S); sidecar mode would enforce pinned-address SSRF/TLS checks and HTTPS-only in the host relay (FUP-7). |
| T7 | Actions workflow → runner | Workflow inputs, checkout, concurrency, access | Reference workflows use read permissions, check out the PR head with `persist-credentials: false`, pin third-party actions by SHA, and cancel in-flight runs per PR (the label example also keys concurrency by label name). Access policy denies forks, Dependabot, disallowed visibility and unapproved associations by default; strict allowlists are supported. `pull_request` `labeled` events are rejected unless `access.triggerLabels` configures the added label, and every other access rule still checks the PR author; the label adder is gated by GitHub label permissions, not separately authorized by Assay. | Enabling forks/Dependabot assumes secrets are available and policy opted in. Label-triggered runs keep PR-author checks and do not bypass a disallowed PR author; `review_requested` triggers are not supported yet. Workflow-level controls are the caller's responsibility, documented in `docs/action.md`. |
| T8 | Supply chain → build | Dependencies, actions, prompts, images | Node version pinned, npm lockfile committed, third-party actions pinned to SHAs, prompt assets in versioned source. Deterministic CI requires no tokens, network or Docker. Releases build one npm tarball, smoke-test a clean install, publish with OIDC provenance and use a least-privilege release workflow; tagged Action runs install the exact package version with scripts disabled. Caller-supplied Foundry plugins (`FoundryEngineOptions.plugins`) execute trusted host code and are documented as equivalent to adding a dependency; plugin ids are validated before Foundry starts. | `npm audit` reports a transitive `glob` advisory via the OpenCode/Foundry tree with no fix (see `docs/followups.md`). The isolated executor image is Foundry's packaged default; Assay exposes no override. |
| T9 | Review payload → consumers | Findings, suggestions, summary | Contract v1 caps lengths/counts, rejects unknown fields, validates anchors, requires verifications and keeps the verdict consistent with blocking findings. Host bounds published overviews to 3 sentences/500 chars, publishes only confirmed findings, uses concise inline comments and keeps residual-risk/full detail in the payload. Vetted suggestion replacements are posted as committable GitHub suggestion blocks only when their exact new-side diff range validates and marker sanitization/truncation cannot alter them; fences outgrow backtick runs and truncated comments never contain partial suggestion blocks. Marker spoofing from untrusted text is stripped in submitted bodies. | Review bodies are rendered as GitHub Markdown; code blocks/HTML from untrusted content are still visible to humans. |
| T10 | Denial of service → host/model | Oversized PRs, files, diffs, comments, model loops | `limits.maxFiles`/`maxDiffBytes`, fixed caps for commits/issues/comments/threads/reviews, prompt clipping, request timeouts, payload limits, workflow budgets (turns, tokens, cost, wall-clock) and stage reservation. Iteration and abort are fail-closed. | A single in-flight model turn can overshoot before the next budget event. Provider-side availability is outside Assay's control. |
| T11 | Repository config → host capabilities | `assay.json` from a repository or PR checkout | The config is trusted repository configuration; fields control access policy, provider/GitHub environment-variable names, GitHub origin and optional isolated brokered tool scopes. Arbitrary plugin packages are not loaded from config. Brokered GitHub tokens must be GitHub-shaped; http_get refuses redirects in Assay and is limited to explicit per-stage hosts. | A PR that can modify `assay.json` can change review behavior/egress and point env names at other host secrets. Protect the config path with CODEOWNERS/branch rules, load config from a trusted base ref, or restrict who can trigger/merge PRs. |

## Prompt injection and instruction hierarchy

System instructions and the output contract are fixed in source. Pull-request
data, repository files, comments, issues, templates, policy files, tool output
and earlier model output are always framed as untrusted data. Deterministic
tests in `test/security.test.ts` cover:

- instructions at the start, middle and end of long PR bodies;
- delimiter-forging attempts in context, linked issues, policy files, review
  threads and replayed finding text;
- strict schema rejection of model-authored verdict/action fields;
- host verdict preservation when the summary narrative is adversarial;
- sanitization of submission markers embedded in finding or summary text.

Model-behaviour rates for injection placement are a gated live check, not a
CI gate. CI keeps the deterministic boundary tests.

## Credential boundaries

- The GitHub token comes from the environment variable named by
  `github.tokenEnv`. It is used only by host-side prefetch, access membership
  checks, submission and the optional host-side `github_api` broker. It is not
  written to logs, errors, context, prompts, review payloads, tool output,
  submission bodies or the agent container. Brokered tool audit records contain
  method/path/host/status/duration/bytes and attribution ids, never tokens or
  request/response bodies.
- The provider key comes from the environment variable named by
  `provider.apiKeyEnv` and is checked for presence before a Foundry run.
- GitHub API errors include method, path and status only; response bodies are
  never echoed.
- Submission markers are deterministic but contain no secrets.

## Current runtime limitation

The Foundry engine runs in **embedded mode** by default and uses the caller's
workspace and process environment. It does not provide an OS-level read-only
workspace, network isolation or credential separation; run it only where that
trust model is acceptable.

Isolated mode (`runtime.mode: "isolated"`, including the `runtime.vertex`
plugin route) is available on Linux with Docker/Podman: it provides a filtered
read-only workspace mount that hides credential-shaped files (including tracked
`.env.development` and untracked files), omits symlinks and hard links to them,
withholds matching changed-file diff blocks, leaves the host checkout
unchanged and fails closed before model calls if scanning or masking fails.
Warnings list hidden paths and omitted directories only, never contents, and prompts tell agents which paths are hidden or omitted.
It also provides host-side Vertex token minting. Per-stage guard allowlists and
per-turn capabilities are explicit; guard allowlists, container hardening and
hidden-file read/grep probes are live-verified. Brokered `github_api` and
`http_get` tools are optional isolated-mode plugins configured per stage with
repository/host policies and audited in the telemetry snapshot. See
[Security](security.md).

## Egress

Host GitHub reads use a fixed configured origin, refuse redirects and bound
response bytes and time. Optional isolated-mode `http_get` uses exact lowercase
host allowlists per stage, normalized URL checks, redirect refusal and preflight
SSRF rejection from the first-party Foundry plugin; because Assay uses Foundry's
host broker compatibility mode for callback plugins, it does not pin the
resolved address across the fetch (DNS-rebinding residual) and accepts HTTP(S).
Brokered GitHub reads use the fixed `api.github.com` origin, read-only path
allowlist and per-stage repository policy. Sidecar-mode migration (Foundry
FUP-28 / Assay FUP-7) would enforce HTTPS-only and pinned-address SSRF/TLS
checks in the host relay. Brokered tool audit entries record attribution and
metadata without tokens or bodies.

## Access, checkout and concurrency

- Access decisions run before prefetch or model calls and fail closed on
  missing membership permissions.
- The reference workflow checks out the PR head with `persist-credentials:
  false`; no token is written into git config or credential files.
- Dry-run requires only read scopes; write scopes are needed only for
  submission. Labels need `issues: write` only when configured.
- Concurrency is documented as cancel-in-flight or single-pending queue per PR.

## Out of scope

- Compromised model providers, compromised Actions runners or malicious base
  images/plugins.
- Executing pull-request code: Assay does not run repository tests or commands.
- Fully preventing prompt injection; controls limit impact and fail closed.
- Prompt/model behaviour guarantees; those are measured by gated evals (#19).
- A malicious repository controlling the caller's checkout before Assay runs.

## Disclosure

Report vulnerabilities through GitHub private security advisories for
`atypica-uk/assay`, as described in [`SECURITY.md`](../SECURITY.md). Do not open
a public issue with exploit details.
