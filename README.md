# Assay

An open-source agentic pull-request reviewer built on
[Foundry](https://github.com/atypica-uk/foundry).

Assay reads a pull request and its repository, produces evidence-backed review
findings, verifies them, and submits a review through a deterministic host-side
integration. The target runtime is Foundry's isolated runtime with a read-only
workspace, no provider credentials in the agent, and brokered access to GitHub
and allowlisted HTTP.

**Status:** review core. The CLI gates Action runs with an access policy,
prefetches bounded PR context from GitHub or a fixture, runs concurrent Foundry
finders with independent verification, merges duplicate findings in host code
and produces a contract-validated payload and submits or updates the host-side
GitHub review.

> **Current security limitation:** the Foundry engine runs in **embedded mode**
> by default, in-process with the caller's workspace and environment. Embedded
> mode is not an OS or credential sandbox. Isolated mode (`runtime.mode:
> "isolated"`, with the Vertex provider plugin) can be enabled on a Linux host
> with Docker/Podman; it mounts a filtered read-only workspace view that omits
> credential-shaped files (including tracked `.env.development` and untracked
> files), symlinks and hard links to them, and withholds matching changed-file
> diff blocks. The host checkout stays unchanged, a warning lists hidden paths,
> and scan or masking failures stop the run before any model call. Per-stage
> guard allowlists, per-turn capabilities and optional plugin-based brokered
> `github_api`/`http_get` tools are configured per stage; brokered tools require
> isolated mode and use Foundry's explicit host-broker compatibility mode
> (`runtime.broker.mode: "host"`) because they supply host policy/audit
> callbacks. Caller-supplied Foundry plugins are also accepted by the engine.
> Run embedded mode only in a trusted development environment or a
> least-privilege CI job. See [Security model and limitations](docs/security.md)
> and the [threat model](docs/threat-model.md).

## Documentation map

- [Quickstart](docs/quickstart.md) — clean checkout to a local payload and
  GitHub Action run.
- [Configuration reference](docs/configuration.md) — every config field,
  default and validation bound.
- [Provider setup](docs/providers.md) — credentials, variants, Vertex and
  OpenAI-compatible route status.
- [Action, permissions and access](docs/action.md) — inputs, scopes, checkout,
  concurrency and access policy.
- [Review criteria](docs/criteria.md) and [Policy and approval gate](docs/policy.md)
  — reusable review methodology and base-branch gate rules.
- [Security model and limitations](docs/security.md) and
  [threat model](docs/threat-model.md) — trust boundaries, tool surface,
  read-only/egress limits and disclosure through [`SECURITY.md`](SECURITY.md).
- [Troubleshooting](docs/troubleshooting.md) — permissions, model errors, rate
  limits, timeouts and isolated-mode host requirements.
- [Worked example](docs/worked-example.md) — runnable walkthrough on the
  bundled small repository fixture.
- [Observability](docs/observability.md) and
  [testing strategy](docs/testing.md) — telemetry metrics/spans and test/live
  gates.
- [Evaluation harness](docs/eval.md) — benchmark corpus, replay/live modes,
  quality and cost metrics, regression thresholds and baselines.
- [Release and distribution](docs/release.md) — npm artifact, versioned Action,
  trusted publishing/provenance and upgrade policy.

## Principles

- **Read the repository, not a prompt blob.** Findings are grounded in the
  checked-out code and its history.
- **Evidence before verdicts.** Findings are independently verified or refuted
  before they reach the author; malformed or missing verdicts fail closed.
- **Credentials stay on the host.** GitHub tokens are used only by host-side
  prefetch, submission and the optional host-side `github_api` broker, never in
  prompts, payloads or the agent container. Provider credentials are host-side
  configuration; isolated mode with the Vertex plugin mints tokens on the host,
  while embedded mode shares the host environment (see the limitation above).
- **The harness owns side effects.** Gathering PR context, posting the review,
  dismissing stale reviews and resolving threads are deterministic host steps,
  not model choices.
- **Bounded by default.** Turns, tokens, cost, wall-clock time, response sizes
  and GitHub pagination all have limits.

## Shape

```
GitHub Action / local runner
  ├─ access and policy checks
  ├─ checkout and deterministic PR prefetch
  ├─ Foundry find workflow (isolated)
  │    ├─ concurrent finders
  │    ├─ host dedupe (near-duplicates merged once)
  │    └─ verify / refute
  ├─ optional suggestion workflow
  ├─ summary workflow
  └─ deterministic submit, annotations and telemetry
```

The target reviewer uses Foundry workflows, agents, model policy, budgets and
structured artifacts, an isolated read-only executor, brokered GitHub/HTTP tools
and a provider route for the selected model backend. By default the workflow
runs in Foundry's embedded runtime with `read`/`glob`/`grep` tools. Isolated
mode (`runtime.mode: "isolated"`) is available with a read-only workspace,
explicit per-stage guard allowlists/capabilities and the Vertex plugin route.
Optional isolated-only `brokeredTools` enable the first-party GitHub and HTTP
plugins per stage with repository/host allowlists and audit records. Assay sets
Foundry's explicit host broker compatibility mode for those callback-based
plugins; the agent container stays isolated, but handlers run in the trusted
host process rather than the broker sidecar until Foundry adds declarative
policy/audit hooks.

## Quickstart

Requires **Node 26.4+**. The full walkthrough, including Action setup and
expected output, is in [docs/quickstart.md](docs/quickstart.md).

### Install from npm

The published package is [`@atypica/assay`](https://www.npmjs.com/package/@atypica/assay).
It ships the `assay` CLI and the typed library API.

```sh
npm install @atypica/assay
npx assay version

# Or install the CLI globally
npm install -g @atypica/assay
assay version
```

Validate a minimal `assay.json` and run a keyless dry run against a GitHub pull
request:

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

The package can also be used programmatically:

```ts
import { loadConfig, runReview } from "@atypica/assay";
```

For a reproducible CI install, pin the package version with
`npm install --save-exact @atypica/assay@<version>`; release assets and
`SHA256SUMS` are attached to each [GitHub release](https://github.com/atypica-uk/assay/releases).

### Run from a clean checkout

```sh
mise install
mise run install
mise run typecheck
mise run test
mise run build

node dist/cli.js validate-config --config assay.example.json
node dist/cli.js review --config assay.example.json \
  --fixture fixtures/pr-basic --engine noop --dry-run
```

`review --dry-run` prints the normalized review payload. `--engine noop` is a
keyless smoke run; omit it to run the Foundry find → verify → summarize
workflow, which needs a provider credential in the environment named by
`provider.apiKeyEnv`. `--dry-run` avoids all writes; omit it with `--github` to
submit the review through the host integration. A local run without `--github`
is dry-run only and fails with `SUBMISSION_UNSUPPORTED` otherwise.

With a token, the same command can prefetch a real pull request instead of a
fixture:

```sh
GITHUB_TOKEN=... node dist/cli.js review --config assay.example.json \
  --github --repo owner/name --pr 42 --engine noop --dry-run
```

Omit `--engine noop` to run the Foundry review against the prefetched context;
the workspace must be a clean checkout at the PR head and repository root.
Assay verifies this on the host and fails with `CONTEXT_INVALID` before any
model call on a mismatch; pass `--workspace <path>` for another checkout or
`--allow-workspace-mismatch` to continue intentionally with a warning.

The same commands work without mise when Node 26.4+ is active:

```sh
npm ci
npm run typecheck
npm test
npm run build
```

## Review engines

- **foundry** (default) runs two Foundry workflows. The first runs concurrent
  finder steps, merges duplicate candidates in host code, then runs one
  independent verifier per merged finding with bounded concurrency and
  per-verifier budgets. Reports of the same issue at overlapping anchors or as
  file-less findings are merged deterministically before verification even when
  worded differently, while distinct issues stay separate; the verifier prompt
  includes the host-calculated finder agreement count as a signal, not proof.
  The second summarizes the host-deduped confirmed findings. This is a
  deterministic lexical heuristic; heavily paraphrased or cross-criterion
  duplicates and false merges of same-template findings remain a known
  limitation (FUP-4 in [docs/followups.md](docs/followups.md)). The host owns
  the verdict, blocking set and coverage, so a model cannot approve around a
  confirmed blocker.
- **noop** produces a valid, empty `comment` payload with no model calls. Use
  it for keyless smoke tests and CI.

The engine is configured with `review.finders` (1–4),
`review.verifierConcurrency` (1–16), `review.verifyMode` (`verify` or
`refute`), `review.lowConfidenceThreshold`, and independent model chains:

- An optional top-level `modelPreset` (`anthropic/balanced` or
  `anthropic/economy`) supplies recommended per-stage Anthropic models. In
  embedded mode a preset uses direct Anthropic; in isolated mode with
  `runtime.vertex` it uses the Vertex provider route (`providerID`, default
  `vertex`). Embedded `google-vertex` users keep an explicit `model` or
  `modelChains`. `model` is optional when a preset is set; setting both or
  neither fails `CONFIG_INVALID`. Explicit stage settings override one stage
  and `--model` replaces all stages. See
  [docs/configuration.md](docs/configuration.md#model-presets).
- `review.modelChains.find`, `.verify` and `.summarize` are ordered fallback
  chains passed to Foundry as named model sets. `verifierModel` and
  `summarizerModel` remain single-model aliases.
- `review.level` selects `quick` (1 finder, 25 findings, half budget caps),
  `standard` (2, 50) or `deep` (4, 100, 8 verifier slots), or `auto` to derive
  the level from PR size, sensitive files, draft state and prefetch degradation.
  `review.levels.<level>` can override finder count, limits (narrow-only) and
  stage model mixes; top-level values take precedence.
- Explicit variants are validated against `modelMetadata` declarations; unknown
  variants fail `CONFIG_INVALID` before the runtime starts.
- `--model provider/model[@variant]` overrides all stage chains for one local
  run.

The workflow maps effective `limits` to Foundry's budget: cost, tokens, turns
and wall-clock time all bound the run; levels and per-level limits only narrow
the configured caps. Retries are explicit on each step and an abort stops the
workflow.

Verification returns strict JSON verdicts with a reason, confidence and
evidence. The published review overview is bounded by the host to 3 sentences
and 500 characters; full detail remains in the JSON payload while the job
summary keeps the bounded overview, counts, coverage and usage.
Malformed, empty, failed or conflicting verdicts become `unknown`;
a single verifier failure does not corrupt other findings. A completed verdict
is judged by the verifier's confidence, not the finder's initial confidence:
`refuted` stays `refuted`, while a confirmation below
`review.lowConfidenceThreshold` becomes `low_confidence`. Low-confidence
confirmations cannot block, are not published, and force a `comment` verdict
instead of `approve`; `unknown` findings likewise cannot block and are not
published. The review body includes separate one-line disclosures for unknown
candidates and low-confidence confirmations.

Budgets are reserved per stage: finders share half of the find/verify budget,
verification gets the remainder, and the separate summary workflow has its own
20% share. A finder cannot consume the verification budget, and the combined
stages stay within the configured limits.

Review criteria live in the versioned `src/review/criteria/v1/` directory and
can be selected or overridden per repository in configuration. See
[docs/criteria.md](docs/criteria.md).

A repository policy file from the base branch can add named classifiers,
declarative conditions and an approval gate (`requestChanges` > `comment` >
`approve`). Safety clamps preserve confirmed blockers, unverified findings,
low-confidence confirmations, low coverage and self-authored non-approval; a
policy error fails closed with
`POLICY_INVALID` before the model runs. See [docs/policy.md](docs/policy.md).

The Foundry engine runs in **embedded mode** by default: it uses the caller's
workspace and provider environment. Isolated mode can be configured with
`runtime.mode: "isolated"` (Linux with Docker/Podman), including explicit
per-stage guard allowlists/capabilities, the Vertex provider plugin and optional
brokered GitHub/HTTP tool plugins. Callers can also pass any Foundry plugin
through `createFoundryReviewEngine({ plugins })`. Credentials are never
written to the payload or logs. See the
[threat model](docs/threat-model.md) for all trust boundaries.

## GitHub prefetch

`--github` gathers the review context on the host before any model turn:

- PR title, body, author, base/head SHAs, labels, draft, mergeability and
  counts;
- bounded changed-file metadata (renames included), the base-ref diff and the
  commit list;
- closing/linked issues and their recent comments;
- the base branch's PR template and configured `review.policyFiles`;
- prior reviews, inline threads and author replies;
- sensitive-path candidates such as `.env`, key material and CI workflows.

Every value is bounded. `limits.maxFiles` and `limits.maxDiffBytes` bound the
large inputs; comments, commits, issues, threads, files and policy content each
have fixed caps. A failed optional read (template, policy file, linked issue,
prior thread or commit list) is recorded in `context.degraded` and never fails
the review. Missing tokens, a denied PR read, redirects or oversized required
responses fail with `CONTEXT_INVALID` before a model runs. The token is used
only by the host REST client and never appears in the context, prompt or
payload.

The Action runs `--github` automatically from the pull-request event.

## Submission

Without `--dry-run`, a `--github` run submits the validated payload from the
host. The model never chooses the review event, comments or labels:

- Payload verdicts map to `APPROVE`, `REQUEST_CHANGES` or `COMMENT`.
- The posted review body is concise: the first sentence of the bounded
  overview, a one-line outcome when there are confirmed findings (for example
  `1 minor finding: <title>`) or when the deterministic fallback overview is
  used (`No confirmed findings.`), the verdict with any policy outcome in plain
  words, and only confirmed findings that were not posted inline. Coverage is
  shown only when it was reduced (skipped files,
  failed finders, degraded prefetch, truncated context); residual risks are not
  included in the posted body. `submit.display` can opt into cost, models,
  pipeline counts (candidates → merged findings, confirmed/low-confidence/
  unverified/refuted and reconciliation duplicates), a refuted list and
  held-back lists (`submit.display.held`) in one collapsed `Review details`
  block; merged findings show `raised by N of M finders`, refuted candidates
  list their finder indices, and held-back candidates list finder attribution
  and verifier confidence when present. Full detail, including per-finding
  `sources` attribution, stays in the JSON payload; the job summary keeps the
  bounded overview, counts, coverage and usage.
- Confirmed anchored findings become concise inline comments with severity,
  criterion, title, the finding statement, a collapsed `Why` block with the
  verifier's reasoning, collapsible `Evidence (n)` and the suggestion;
  suggestion rationale stays in the payload.
- Accepted suggestions are posted as GitHub `suggestion` blocks attached to the
  suggestion's exact new-side line range when that range is valid in the diff
  and the replacement can be posted verbatim, including indentation. The fence
  is longer than any backtick run in the replacement; invalid ranges, marker
  sanitization or comment truncation prevent a committable block, and truncated
  comments never contain a partial suggestion block.
- Confirmed unanchored findings are listed in the review body. Refuted,
  unverified and low-confidence confirmation candidates stay in the payload for
  debugging and evaluation but are not published; unknown candidates and
  low-confidence confirmations are disclosed in separate one-line counts, and
  `submit.display.held` lists their titles in `Review details`.
- Reviews carry a deterministic marker derived from the payload. Retries look
  up that marker first, so a lost response or repeated run does not create a
  second review or duplicate comments.
- Previous Assay reviews marked as `APPROVED` or `CHANGES_REQUESTED` are
  dismissed when superseded. Unresolved Assay inline threads whose finding is
  no longer confirmed are resolved through GitHub GraphQL.
- Labels, requested reviewers and reviewer teams are written only when
  configured under `submit`; `replaceRequestedReviewers` removes existing
  requests the workflow does not want. Missing write permissions fail with
  `PERMISSION_DENIED`, and API failures use `SUBMISSION_FAILED`.
- `--result <file>` writes the submission result (review id, URL, event,
  dismissed reviews, resolved threads, labels, reviewers and replies).
- `--metrics <file>` writes bounded Prometheus metrics; when
  `GITHUB_STEP_SUMMARY` is set, a matching markdown job summary is appended.
  A compact run summary goes to stderr, and `--annotations` emits workflow
  annotations. See [docs/observability.md](docs/observability.md).

## Configuration

`assay.json` (or `.yaml`/`.yml`) is validated before anything runs:

```json
{
  "version": 1,
  "model": { "provider": "anthropic", "model": "claude-sonnet-5-5" },
  "modelMetadata": {
    "anthropic": [{ "id": "claude-sonnet-5-5", "variants": ["high"] }]
  },
  "provider": { "apiKeyEnv": "ANTHROPIC_API_KEY" },
  "review": {
    "level": "standard",
    "finders": 2,
    "verifierConcurrency": 4,
    "verifyMode": "verify",
    "lowConfidenceThreshold": 0.5,
    "modelChains": {
      "find": [{ "provider": "anthropic", "model": "claude-sonnet-5-5" }],
      "verify": [{ "provider": "anthropic", "model": "claude-sonnet-5-5" }]
    },
    "policyFiles": [".github/assay.md"],
    "policyFile": ".github/assay-policy.json",
    "reconcilePriorThreads": true,
    "suggestions": { "enabled": true, "maxCount": 10, "maxReplacementChars": 4000 }
  },
  "limits": { "maxFiles": 200, "maxDiffBytes": 524288 },
  "github": {
    "tokenEnv": "GITHUB_TOKEN",
    "prefetch": { "template": true, "linkedIssues": true, "priorThreads": true }
  },
  "access": {
    "forkPullRequests": false,
    "dependabot": false,
    "allowedAssociations": ["OWNER", "MEMBER", "COLLABORATOR"]
  },
  "submit": {
    "inlineComments": true,
    "resolveThreads": true,
    "dismissStaleReviews": true,
    "labels": []
  },
  "paths": { "workspace": "." }
}
```

- Unknown keys and invalid values are rejected with `CONFIG_INVALID`.
- Defaults bound files, diff size, turns, tokens, cost and wall-clock time.
- `review.finders` (1–4) and `review.verifierConcurrency` (1–16) bound the
  fan-out; `review.verifierModel` and `review.summarizerModel` can override the
  review model.
- `review.criteria` selects and orders built-in criterion ids (default all);
  `review.customCriteria` overrides a built-in id or adds a repository-specific
  criterion. `review.verifyMode` chooses `verify` or `refute`, and
  `review.lowConfidenceThreshold` controls the low-confidence confirmation
  status; completed verdicts use verifier confidence, `unknown` is reserved for
  unusable verifier outcomes, and refuted verdicts are never downgraded by
  confidence.
- `modelPreset`, `review.modelChains`, `review.level`/`review.levels` and
  `modelMetadata` control preset models, stage fallback chains, levels and
  variant validation; `--model` overrides all stages for one run.
- `review.policyFiles` lists repository-relative review policy files to read
  from the base ref.
- `github.prefetch` enables or disables the PR template, linked issues and
  prior review threads.
- `access` gates who may trigger a review: repository visibility, forks,
  Dependabot, author associations, optional author/organization/team
  allowlists, and configured `triggerLabels` for opt-in `labeled` events. See
  [docs/action.md](docs/action.md).
- `review.policyFile` loads the structured policy from the base branch (see
  [docs/policy.md](docs/policy.md)); `--annotations` prints GitHub workflow
  annotations and CLI exit codes map verdicts (`0` approve, `10` comment, `20`
  request_changes).
- `review.suggestions` controls suggestion authoring/vetting (enabled, count,
  replacement size cap and concurrency).
- `review.reconcilePriorThreads` controls prior-thread correlation and replies.
- `submit` controls inline comments, stale-review dismissal, thread resolution,
  labels and reviewer requests.
- Credentials are referenced by environment-variable name, never stored in the
  configuration or printed.
- `paths.workspace` is resolved relative to the configuration file. Override it
  for one `review` or `validate-config` run with `--workspace <path>`; relative
  override paths resolve from the current working directory.

See [docs/configuration.md](docs/configuration.md) for every field, default and
validation bound, [docs/providers.md](docs/providers.md) for credentials and
current Vertex/OpenAI-compatible route status, and `assay.example.json` for the
full defaulted shape.

## Review contract

`src/contracts/review.ts` defines contract version 1: findings, anchors,
evidence, verifications, suggestions, the summary and the machine-readable
review payload. A payload is rejected when:

- any field is unknown or malformed;
- verification verdicts are missing, duplicated or refer to unknown findings;
- a blocking finding is not confirmed;
- an `approve` verdict carries blocking findings;
- a `request_changes` verdict has no blocking findings.

Findings without an anchor are kept and reported through
`partitionFindings`, never silently dropped. Findings emitted by the workflow
carry optional `sources` entries `{ finder, findingId }` recording each
original finder candidate merged into the final finding; merged inline
comments expose the same attribution as `raised by N of M finders`.
`REVIEW_PAYLOAD_EXAMPLE` is the shared valid fixture for parser tests and
future prompt examples.

## GitHub Action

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
  - uses: atypica-uk/assay@v0
    with:
      config: assay.json
      dry-run: "true"
```

The provider and GitHub credentials are passed to the Action's environment,
never to the agent payload. The GitHub token needs read access to contents,
pull requests and issues for prefetch.

Inputs:

- `config` — path to the configuration file (default `assay.json`).
- `dry-run` — produce and validate the payload without submitting (default
  `true`).
- `engine` — `foundry` (default) or `noop` for a keyless dry run.
- `output` — optional path to also write the payload JSON.

The Action is a composite step that sets up the repository's pinned Node
version and runs the bundled CLI with `--github` against `GITHUB_EVENT_PATH`.
The reference workflow
[`examples/workflows/assay-review.yml`](examples/workflows/assay-review.yml)
shows the minimum read permissions, credential-free checkout and per-PR
concurrency; [`docs/action.md`](docs/action.md) explains each permission, the
access policy, fork/Dependabot handling and cancel-vs-queue concurrency.
Tagged Action releases install the matching published `@atypica/assay` version
with lifecycle scripts disabled; local checkouts with `dist/cli.js` and
dependencies use the checkout directly. See
[Release and distribution](docs/release.md).

## Security model and limitations

The current embedded runtime is not a sandbox: it can read the configured
workspace and shares the host process environment. GitHub tokens are used only
by host prefetch, access-check, submission and the optional isolated-mode
`github_api` broker; dry runs write nothing and the agent has no shell, write,
edit, `git_*` or submission tool. Optional isolated-mode brokered tools
(`github_api`, `http_get`) are configured per stage with repository/host
policies and bounded audits. Prompt injection cannot be eliminated and can
affect review content, but host invariants keep verdicts, blocking findings and
all writes outside model control.

Read [docs/security.md](docs/security.md) for the user-facing boundaries and
limitations, [docs/threat-model.md](docs/threat-model.md) for the detailed
control matrix, and [`SECURITY.md`](SECURITY.md) for private vulnerability
reporting. Do not paste tokens, provider keys or private repository content
into public issues.

## Non-goals

- Replacing human judgment on a pull request.
- Running untrusted code from the target repository.
- A generic chat interface or a general-purpose coding agent.
- A GraphQL passthrough or a shell wrapper around the GitHub CLI.

## Development

```sh
mise install
mise run install
mise run check   # typecheck, tests, build, docs-check
```

Unit and workflow tests use a scripted Foundry runtime and stubbed GitHub API,
so they need no network, tokens or Docker and run in CI. The fixture suite
checks the expected payload, telemetry and normalized event trace:

```sh
npm run test:unit
npm run test:fixtures
npm run fixtures:update   # regenerate expected fixture output after review
npm run eval              # replay the benchmark corpus; gates on thresholds/baseline
```

Live-model and real-GitHub checks are explicitly gated and documented in
[docs/testing.md](docs/testing.md):

```sh
ASSAY_LIVE=1 npm test -- test/live
ASSAY_LIVE_GITHUB=1 ASSAY_LIVE_REPO=owner/name ASSAY_LIVE_PR=123 \
  GITHUB_TOKEN=... npm test -- test/live/github.live.test.ts
```

Security boundaries, prompt-injection controls and current limitations are in
[docs/security.md](docs/security.md) and
[docs/threat-model.md](docs/threat-model.md). Telemetry metrics, spans, privacy
rules and dashboard queries are in [docs/observability.md](docs/observability.md).
Known follow-ups are tracked in [docs/followups.md](docs/followups.md). Run
`npm run docs-check` to check relative links and JSON/YAML code examples.

Add tests for behaviour changes and update the relevant docs or issues. Keep
issues and documentation free of credentials, machine-specific paths and
customer or repository names.

## Related projects

- [Foundry](https://github.com/atypica-uk/foundry) — agents, workflows and the
  isolated runtime.
- [Foundry plugins](https://github.com/atypica-uk/foundry-plugins) — GitHub,
  HTTP and provider plugins.

## License

MIT
