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
| T3 | Model output → host | Findings, verification verdicts, summaries, suggestions | Strict Zod schemas reject unknown fields; findings without anchors are explicitly unanchored; verification must cover every finding; conflicts and missing verdicts stay `unknown`; the host computes the verdict and blocking set from confirmed findings; summary output may only set `overview` and `residualRisks`. | A manipulated verifier can still cause a false negative or false positive; review quality is not a security boundary against a compromised model. |
| T4 | Host → GitHub writes | Review payloads and configured labels/reviewers | Only host code submits, dismisses, resolves threads, labels or requests reviewers. Access is gated by policy before any model run. Dry-run performs no writes. Reviews are idempotent by payload marker. Untrusted text is sanitized so it cannot spoof review/finding markers. Missing write permission fails with `PERMISSION_DENIED`. | A compromised host or workflow can still write with the token it was granted. Use minimum scopes. |
| T5 | Credentials → agent | Provider/GitHub secrets | GitHub token is used only by host prefetch and submission clients; it is never placed in context, prompts, payloads or errors. Provider key is read from the environment by Foundry and not written into prompts or artifacts. | **Embedded mode is not a credential boundary.** The default engine runs in-process with the caller's workspace and environment. Isolated mode mints Vertex tokens host-side and keeps them out of the agent container; brokered tools remain tracked in #48. See "Current runtime limitation". |
| T6 | Agent tools → repository | Model-chosen tool calls | Agent descriptors declare explicit deny-all permissions with allow rules for `read`, `glob` and `grep` on finders, verifiers and suggestion author/vetters, and deny-all with no tools for the summarizer. In isolated mode every workflow step carries a strict capability set (`tools` intersection, workspace path root, `allowShell: false`) enforced per turn; the live isolated test asserts the generated guard manifest/permissions, active container read-only mount, no network and dropped capabilities. The engine does not expose shell, write, edit, `git_*`, GitHub API, HTTP or submission tools. | Embedded tools are not OS-sandboxed; embedded mode relies on descriptor tool allowlists. Isolated mode provides a read-only workspace mount and explicit per-stage capabilities; brokered tools are tracked in #48. |
| T7 | Actions workflow → runner | Workflow inputs, checkout, concurrency, access | Reference workflow uses read permissions, checks out the PR head with `persist-credentials: false`, pins third-party actions by SHA, and cancels in-flight runs per PR. Access policy denies forks, Dependabot, disallowed visibility and unapproved associations by default; strict allowlists are supported. | Enabling forks/Dependabot assumes secrets are available and policy opted in. Workflow-level controls are the caller's responsibility, documented in `docs/action.md`. |
| T8 | Supply chain → build | Dependencies, actions, prompts, images | Node version pinned, npm lockfile committed, third-party actions pinned to SHAs, prompt assets in versioned source. Deterministic CI requires no tokens, network or Docker. Releases build one npm tarball, smoke-test a clean install, publish with OIDC provenance and use a least-privilege release workflow; tagged Action runs install the exact package version with scripts disabled. | `npm audit` reports a transitive `glob` advisory via the OpenCode/Foundry tree with no fix (see `docs/followups.md`). The isolated executor image is Foundry's packaged default; Assay exposes no override. |
| T9 | Review payload → consumers | Findings, suggestions, summary | Contract v1 caps lengths/counts, rejects unknown fields, validates anchors, requires verifications and keeps the verdict consistent with blocking findings. Marker spoofing from untrusted text is stripped in submitted bodies. | Review bodies are rendered as GitHub Markdown; code blocks/HTML from untrusted content are still visible to humans. |
| T10 | Denial of service → host/model | Oversized PRs, files, diffs, comments, model loops | `limits.maxFiles`/`maxDiffBytes`, fixed caps for commits/issues/comments/threads/reviews, prompt clipping, request timeouts, payload limits, workflow budgets (turns, tokens, cost, wall-clock) and stage reservation. Iteration and abort are fail-closed. | A single in-flight model turn can overshoot before the next budget event. Provider-side availability is outside Assay's control. |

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
  checks and submission. It is not written to logs, errors, context, prompts,
  review payloads or submission bodies.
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
plugin route) is available on Linux with Docker/Podman: it provides a read-only
workspace mount, host-side Vertex token minting and a credential-file preflight
that refuses a workspace containing credential files before the agent starts.
Per-stage guard allowlists and per-turn capabilities are explicit; guard
allowlists and container hardening are live-verified, while brokered tools with
their own allowlists (#48) remain pending.
See [Security](security.md).

## Egress

Host GitHub reads use a fixed configured origin, refuse redirects and bound
response bytes and time. HTTP egress is not implemented yet; when it is added,
allowlist matching must run on normalized, decoded URLs and cover
percent-encoding, IDNA/Unicode-dot variants, protocol-relative references and
redirects, with refusal tests.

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
