# Change-risk signal evaluation

Issue: [#109](https://github.com/atypica-uk/assay/issues/109)

> **Outcome:** evaluated and closed as not worth building; the prototype was removed. See [change-risk evaluation outcome](2026-12-18-change-risk-evaluation-outcome.md).

## Status

Evaluation and design record only. This spec proposes a deterministic change-risk signal and how to validate it against real pull requests before implementing it.

## Intent

Assay reports finding `severity` and verifier `confidence`. Neither answers "how much does this change matter if something is wrong?" A PR-level change-risk signal can distinguish a README edit from an infrastructure, configuration or shared-library change with no tests, while staying distinct from per-finding certainty.

## What Assay already has

- `src/context/risk.ts` detects sensitive paths (`.env`, credential paths, key material, CI workflows, container builds) and automation/CI paths.
- `review.level: auto` (`src/review/profile.ts`) already uses draft state, sensitive files, file count and diff size to choose review depth.
- `ReviewContext.files` carries per-file path, previous path, status, additions, deletions and binary state; the context also carries the diff, commits, PR metadata and top-level `truncations`, `degraded` and `filesSkipped` markers.
- Policy conditions (`docs/policy.md`) already support `classifiers`, `sensitivePaths`, `automation`, `minFiles` and `minChangedLines`.
- `submit.display` controls the optional detail blocks and inline/body detail options, but there is no risk or size display option today.

## Proposed answers to the evaluation questions

### One score or separate dimensions?

Per-PR, separate dimensions, with an optional derived display level:

- `change`: one or more concrete categories from `docs`, `tests`, `application`, `configuration`, `infrastructure`, `automation`, `dependencies` (multiple categories are listed directly, e.g. `application` + `automation`).
- `blastRadius`: `low`, `medium` or `high` from sensitive/shared paths, cross-cutting scope, size and configuration/infrastructure involvement; `unknown` when the context is incomplete.
- `tests`: `touched`, `not-touched`, `not-expected`, `not-applicable` (for example docs-only changes) or `unknown` when the context is incomplete. "Tests touched" must not be presented as "covered".
- `level`: `low`, `medium`, `high` or `unknown` derived from the dimensions for compact display.
- `status`: `complete`, `partial` or `unknown` for context completeness.
- `reasons`: a small bounded list of fixed explanations, for example "changed automation/CI configuration" or "application code changed without test-file changes".

Avoid a numeric 0–100 score until calibration data exists. It implies precision the heuristics cannot support. Do not attach risk per finding: findings already carry severity and confidence, and a finding can be real (high confidence) while low impact.

### Deterministic heuristics or model judgment?

Deterministic host heuristics first:

- Pure function over `ReviewContext` (bounded changed-file metadata, diff statistics and truncation/degraded markers), reusing existing risk helpers and path categories.
- Repository-specific path categories belong in config or repo-specific rules rather than hardcoded universal rules. Generic defaults should cover common documentation, test, dependency-lockfile, IaC/migration and CI paths, but projects vary.
- No extra model call or prompt in v1: deterministic output is explainable, testable, cheap and has no new prompt-injection surface.
- If the context is truncated or degraded (for example `filesSkipped > 0`, diff truncation or `degraded` entries), set `status` to `partial`, `level` and `blastRadius` to `unknown` and `tests` to `unknown` with an "incomplete review context" reason, and avoid definitive docs/test-only reasons; if no usable metadata exists use `status: "unknown"`. Missing files must not look safe.
- Keep PR size as a separate input/reason, not the risk score itself: a large docs-only PR is not high risk.

### Policy gate or display/telemetry only?

Display/telemetry only at first, off by default. Existing policy conditions can already gate on `sensitivePaths`, `automation`, classifiers and size. A high-risk label should not silently force `request_changes` until real-PR evaluation shows it is reliable and maintainers opt into a policy rule. Safety clamps remain unchanged.

### Where it shows up

- `submit.display.risk` (or equivalent opt-in): one line in the collapsed `Review details` block, for example
  `- **Risk (heuristic):** high — automation/CI changed; application code changed without test-file changes`.
- Job summary: one bounded line using the same result.
- Metrics (if added later): fixed enums only (`level`, `blastRadius`, `tests`), no paths, raw diff text or unbounded labels.
- Docs: explain in `docs/policy.md`/`docs/observability.md` that `confidence` is per-finding verifier certainty, `severity` is per-finding impact, and risk is a PR-level deterministic heuristic, not a verdict.

### Example result shape

```json
{
  "status": "complete",
  "level": "high",
  "dimensions": {
    "change": ["application", "automation"],
    "blastRadius": "high",
    "tests": "not-touched"
  },
  "reasons": [
    "changed automation/CI configuration",
    "application code changed without test-file changes"
  ]
}
```

## Evaluation plan before building

The bundled fixtures and eval corpus are too small and synthetic to calibrate risk. Evaluate against a sample of real pull requests, ideally 20–50 spanning:

- docs-only and typo fixes;
- test-only changes;
- small application fixes with and without test changes;
- CI/workflow changes;
- dependency/lockfile updates;
- infrastructure/configuration or migration changes;
- larger cross-cutting refactors.

For each sample, record expected categories and whether a maintainer would want extra scrutiny. Compare against a prototype pure function and check:

- false highs (for example docs-only marked high);
- false lows (infrastructure/migration or sensitive paths without tests marked low);
- consistency across repeated runs;
- whether reasons are understandable and actionable;
- behavior with skipped files, truncated diffs and degraded prefetch (`unknown`/`partial`).

Keep evaluation inputs out of the repository if they contain private content, and never log credentials or raw diff content in metrics. If the prototype is useful on real PRs, decide whether to add the payload field or compute it from context at display/telemetry time; if not, close #109 without adding config or contract surface.

## Non-goals

- Model-authored risk scores or verdicts.
- Combining risk with finding severity/confidence.
- Automatic policy gating in the first iteration.
- Full per-file risk listings.

## Prototype mechanism

The unintegrated evaluation mechanism is available now:

- `assessChangeRisk` (`src/review/risk.ts`, exported from the package root) is a pure deterministic function over `ReviewContext`-compatible fields; it has no config, prompt, payload or verdict wiring.
- `scripts/evaluate-risk.mjs` (also `npm run risk:eval -- ...`) fetches bounded context for accessible PRs with a read-only token, runs the assessor and prints a JSON array with one result per PR. It disables optional linked-issue, template and prior-review reads, performs no writes and prints neither token nor diff content.

```sh
npm run build
GITHUB_TOKEN=... npm run risk:eval -- owner/repo#123 "https://github.com/owner/repo/pull/124"
```

The evaluator accepts `owner/repo#number` refs, PR URLs or `--input <file>` (one ref per line), `--token-env <name>` for a different token variable and `--rules <file>` for external repository-specific rules. Use it to collect the sample results described above before deciding whether to integrate risk into config, payloads, display or telemetry.

### Repository-specific rules experiment

Rules are modeled as an external JSON/YAML file per repository for evaluation (`--rules <file>`); they are not loaded from the reviewed repository yet. If the model proves useful, the product version would load rules from the trusted base ref like the policy file, never from the PR head.

```json
{
  "version": 1,
  "rules": [
    {
      "paths": ["apps/**/*.tf"],
      "blastRadius": "low",
      "testExpectation": "not-expected",
      "reason": "Test-environment Terraform"
    },
    {
      "paths": ["**/*.tf"],
      "kind": "infrastructure",
      "blastRadius": "medium",
      "testExpectation": "not-expected",
      "reason": "Terraform change; tests not expected for IaC"
    },
    {
      "paths": ["**/*.md", "docs/**"],
      "kind": "docs",
      "blastRadius": "low",
      "testExpectation": "not-expected"
    }
  ],
  "thresholds": {
    "largeLines": 800,
    "largeFiles": 40,
    "untestedApplicationLines": 100,
    "untestedApplicationFiles": 5
  }
}
```

- Rules are ordered path globs; the first matching rule per field sets `kind`, `blastRadius` or `testExpectation` for each changed path (including `previousPath`). Put more specific rules before broader ones.
- Each current/previous path is resolved independently: unmatched paths keep the built-in classification and blast-radius defaults, then the file/PR combines kinds by union and blast radius by maximum. Sensitive path detection still forces high blast radius.
- `testExpectation` defaults to `expected` for each behavioral path. `not-expected` means missing tests do not raise risk and yields `tests: "not-expected"` only when every behavioral path shares it; mixed or unmatched behavioral paths remain `not-touched` when tests were not changed.
- Rule `reason` strings are deduplicated in rule order and appended after incomplete-context, sensitive-path and category reasons. The overall reason list is capped at five, so later reasons may be omitted.
- Optional `thresholds` override the large/untested defaults per repository.
