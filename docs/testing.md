# Testing strategy

The default suite is deterministic, fast and self-contained: it needs no
network, provider tokens, GitHub token or Docker daemon. Live integration checks
are opt-in and skipped unless their explicit environment flag is set.

## Test layers

| Layer | What it covers | Location |
| --- | --- | --- |
| Unit | Config, contracts, policy, contexts, anchors, criteria, profiles, reconciliation, suggestions, telemetry, prompt escaping, broker plugin policy/audit wiring, Foundry plugin passthrough and GitHub access/submission planning | `test/*.test.ts` |
| Scripted workflow | Full find → verify → dedupe → suggestions → summarize review with a scripted Foundry runtime and stubbed model responses | `test/foundry.test.ts`, `test/golden.test.ts` |
| Stubbed GitHub API | Host prefetch and submission through an injected `fetch` with fixed routes; covers pagination/limits, partial failures, rate limits, timeouts, redirects, idempotent submission and permission failures | `test/github.test.ts`, `test/security.test.ts`, `test/submit.test.ts`, `test/access.test.ts` |
| CLI and Action | Flag validation, exit codes, signal aborts, annotations, output/metrics/job summary files, bounded process exit with lingering handles, access gate ordering, network-free Action metadata and reference workflow | `test/cli.test.ts`, `test/cli-exit.test.ts`, `test/action.test.ts` |
| Golden fixtures | Expected final payload (findings, verdict, summary), telemetry metrics/spans, normalized event trace, plus submission-plan fixtures for clean, inline, unanchored and reduced-coverage reviews | `fixtures/pr-basic/expected/`, `fixtures/review-plans/`, `test/golden.test.ts` |
| Documentation | Action inputs and every config schema path are documented; links, anchors and JSON/YAML code examples are checked by `npm run docs-check` | `test/docs.test.ts`, `scripts/check-docs.mjs` |
| Evaluation harness | Benchmark corpus replay against ground truth: detection, false positives, duplicates, verdict/blocking accuracy, thresholds and baseline comparison | `test/eval.test.ts`, `eval/corpus/`, [docs/eval.md](eval.md) |
| Live (opt-in) | Model-backed review, prompt-injection placement and a real read-only GitHub prefetch | `test/live/*.live.test.ts` |

The scripted Foundry runtime lives in `src/eval/scripted.ts` (re-exported from
`test/helpers/scriptedFoundry.ts` for workflow tests). It
returns deterministic model output and usage for each agent role, so workflow
tests exercise the real Foundry orchestration, retries, budgets, event stream
and telemetry without provider calls. The same runtime powers the evaluation
harness's replay mode — see [docs/eval.md](eval.md). GitHub tests inject a
route-matching `fetch`; no default test binds a port or contacts an external
host.

## Pipeline stage coverage

Each stage has at least one happy-path and one failure-path test:

| Stage | Happy path | Failure paths |
| --- | --- | --- |
| Context load | Fixture and `pull_request` event loading (`test/context.test.ts`) | Missing/ambiguous source, malformed JSON/schema, traversal paths, truncation limits |
| Access and policy | Allowed collaborators, configured forks, label triggers and classifiers/conditions, gate precedence (`test/access.test.ts`, `test/policy.test.ts`) | Denied associations/visibility, unrelated/missing label triggers, failed membership check, invalid/truncated/cyclic policy, missing base policy, safety clamps |
| GitHub prefetch | Bounded PR, files, diff, commits, issues, template, policy files and prior threads (`test/github.test.ts`) | Optional-read degradation, required 403/missing token, rate limit, malformed required/optional JSON, oversized body, timeout/network error, redirect and secret-redaction checks |
| Find | Concurrent finders, retry of transient failure, partial coverage, duplicate candidates merged before verification with agreement shown to the verifier (`test/foundry.test.ts`) | All finders fail, malformed output, budget exhaustion, abort before and between stages |
| Verify / refute | Independent confirm/refute verdicts with evidence and confidence (`test/foundry.test.ts`) | Malformed, empty, failed and conflicting verdicts become `unknown`; refuted stays refuted regardless of confidence; low-confidence confirmations get `low_confidence` and cannot block |
| Dedupe and reconcile | Stable anchored and file-less dedupe before verification, reconciled verdicts, prior-thread outcomes, evidence-backed replies (`test/foundry.test.ts`, `test/reconcile.test.ts`) | Missing/malformed prior data, duplicate suppression, conflicting verdicts and no-new-evidence rules |
| Suggestions | Valid author/vet, anchor validation and caps (`test/suggestions.test.ts`) | Non-applyable/stale/duplicate suggestions dropped; vetting failure removes suggestions without failing review |
| Summarize | Successful summary model (`test/foundry.test.ts`) | Failed or malformed summary output falls back to a deterministic overview |
| Submit | Deterministic plan, idempotent retry, stale dismissal, thread resolution, labels/reviewers (`test/submit.test.ts`) | Missing token, 403/GraphQL/label permission failures, lost response after server-side create, missing root comment id |
| Telemetry and CLI | Metrics/spans, Prometheus and job summaries, annotations, verdict exit codes (`test/telemetry.test.ts`, `test/cli.test.ts`) | Throwing event sink is isolated; metrics/job-summary write failures warn and keep the review result |

## Fixtures and golden traces

`fixtures/pr-basic/` is a self-contained pull request fixture:

- `pr.json`, `files.json`, `diff.patch`, `commits.json` — normalized context input;
- `scripted-model.json` — deterministic finder/verifier/suggester/summarizer
  outputs and usage;
- `assay.json` — fixture configuration;
- `expected/payload.json` — expected final payload, including findings, verdict,
  blocking ids, summary, coverage and verification;
- `expected/telemetry.json` — expected metrics and span name/status list (span
  durations are intentionally excluded from the golden snapshot);
- `expected/events.json` — sorted normalized Foundry lifecycle trace; run and
  session ids, timestamps, prompts and secrets are not recorded.

`fixtures/review-plans/` holds golden submission plans for a clean review,
one inline finding, an unanchored finding and reduced coverage. They are
regenerated together by `npm run fixtures:update`.

Run only the fixture suite:

```sh
npm run test:fixtures
```

When fixture inputs or the contract intentionally change, regenerate expected
files and review the diff as part of the pull request:

```sh
npm run fixtures:update
git diff -- fixtures/pr-basic
```

CI fails the fixture suite when output drifts from the expected files, so an
unreviewed behavior change cannot pass silently.

## Failure-path expectations

- Malformed or missing model output fails closed or degrades as documented; it
  never produces an approval or an unverified blocker.
- Optional GitHub reads degrade into `context.degraded`; required reads,
  redirects, rate limits, timeouts and oversized bodies fail before any model
  call.
- Aborts use `REVIEW_ABORTED`; budget exhaustion surfaces as `REVIEW_FAILED` or
  per-finding verification failure without corrupting other findings.
- Submission is retry-safe: a marker lookup precedes POST, and a lost response
  followed by a retry does not duplicate the review.
- Telemetry and output-file write failures never change the review verdict.

## Live tests

Live tests are skipped by default. Enable only the suite you need:

```sh
# Model-backed fixture review and injection placement check
ASSAY_LIVE=1 npm test -- test/live

# Read-only GitHub prefetch against a real public or accessible pull request
ASSAY_LIVE_GITHUB=1 \
ASSAY_LIVE_REPO=owner/name \
ASSAY_LIVE_PR=123 \
GITHUB_TOKEN=... \
npm test -- test/live/github.live.test.ts
```

`test/live/foundry.live.test.ts` uses the provider configured in
`assay.example.json` and requires the matching provider credential in the
environment. `test/live/injection.live.test.ts` runs a longer placement sweep
and is intended for release/security checks rather than every change.
`test/live/isolated.live.test.ts` (`#16`) additionally requires a Linux host
with a Docker/Podman daemon and runs a fixture review in isolated mode with
tracked and untracked credential files plus a symlink to one, asserting the
filtered workspace mount omits them (including container read/grep/symlink
probes), a warning lists hidden paths without contents, the host checkout is
left byte-identical and no executor resources remain after the run.

The GitHub live check is read-only and uses a static token for local use. Live
checks for the GitHub App installation-token source (`#12`) land with that
capability and follow the same `test/live/*.live.test.ts` opt-in gating; they
are tracked there and remain skipped in the default suite. No live test runs in
CI.

## CI

The `check` CI job runs on the repository's pinned Node version and executes:

1. dependency install from the lockfile;
2. `npm run typecheck`;
3. `npm run test:unit`;
4. `npm run test:fixtures`;
5. `npm run build`;
6. `npm run docs-check` for relative links, anchors and documentation JSON/YAML
   examples;
7. the evaluation replay gate (`node dist/cli.js eval run`), which scores the
   benchmark corpus against ground truth and fails on threshold breaches or
   baseline regressions — deterministic and credential-free, so it runs on
   every pull request;
8. a built CLI fixture dry run accepting only verdict exit codes
   (`0`, `10`, `20`), followed by `validate-config`;
9. `npm run smoke:pack`, which packs the npm tarball and installs it into a
   clean project with scripts disabled to exercise the CLI and library exports
   (using the npm cache populated by `npm ci` when available).

The job has no repository secrets, no external service dependencies and no
Docker requirement. `npm test` runs both unit and fixture suites locally.
