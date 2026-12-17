# Review policy and approval gate

A repository can own its review gate without weakening Assay's safety defaults.
Set `review.policyFile` to a repository-relative JSON or YAML file. Prefetch
reads that path from the **base ref** only, never from the PR head; the PR's own
copy is never trusted. Policy files are loaded from `policyFiles` in the
prefetched base context.

The file is parsed and validated before any model call. Missing configured
files, truncated files, invalid JSON/YAML, schema errors, unknown classifier or
condition references and condition cycles fail with `POLICY_INVALID` and an
actionable message. Omitting `review.policyFile` disables file-driven rules;
the safety clamps still apply.

See [`examples/assay-policy.json`](../examples/assay-policy.json).

## Format

```json
{
  "version": 1,
  "classifiers": {
    "docs": { "paths": ["docs/**", "**/*.md"] },
    "source": { "paths": ["src/**"] }
  },
  "conditions": {
    "large-change": { "any": [{ "minFiles": 40 }, { "minChangedLines": 1500 }] }
  },
  "gate": {
    "requestChanges": { "any": [{ "automation": true }, { "condition": "large-change" }] },
    "comment": { "classifier": "docs" },
    "approve": { "minFiles": 0 }
  }
}
```

- `version` is `1`.
- `classifiers` maps lowercase ids to one or more relative glob `paths`.
  `docs/**` and `**/*.md` use Node path-glob matching; absolute paths and `..`
  traversal are rejected. Both the current and previous path of a rename are
  considered.
- `conditions` maps lowercase ids to reusable condition trees.
- `gate` has optional `requestChanges`, `comment` and `approve` conditions.

Unknown keys anywhere are rejected.

### Condition primitives

A condition is exactly one of:

- `{ "classifier": "name" }`: at least one changed file matches the classifier.
- `{ "onlyClassifier": "name" }`: there is at least one changed file and every
  changed file matches the classifier.
- `{ "absentClassifier": "name" }`: no changed file matches the classifier.
- `{ "condition": "name" }`: references a named condition (cycles rejected).
- `{ "minFiles": n }`: at least `n` changed files.
- `{ "minChangedLines": n }`: total added plus deleted lines is at least `n`.
- `{ "sensitivePaths": true | false }`: matches prefetched sensitive paths
  (`.env`, secret/credential directories, key material, CI workflows, container
  builds); detected from changed files when prefetch did not supply them.
- `{ "automation": true | false }`: matches CI/automation configuration such as
  `.github/workflows/**`, `.github/actions/**`, Dependabot/Renovate files,
  `.gitlab-ci.yml`, `.circleci/**`, `Jenkinsfile`, `azure-pipelines.yml` and
  `.buildkite/**`.
- `{ "always": true }`.
- `{ "all": [ ... ] }`, `{ "any": [ ... ] }`, `{ "not": condition }`.

### Gate precedence

Rules are evaluated in safety order: `requestChanges`, then `comment`, then
`approve`. The first matching rule selects the policy verdict. If no rule
matches, the host payload verdict is kept. Policy `request_changes` without an
existing blocking finding adds a deterministic confirmed `policy` finding (with
verification) so the payload contract remains valid and the reason is visible.

## Safety clamps

The policy cannot weaken these rules:

- Confirmed blocking findings always require `request_changes`.
- Unverified findings (`unknown` verification) always require at least
  `comment`.
- Low-confidence confirmations (`low_confidence` verification) always require
  at least `comment` and are not blocking findings.
- Low coverage always requires at least `comment`: degraded prefetch, skipped
  files, no finder coverage, no files reviewed, or a failed finder/verification
  note.
- A self-authored review cannot `approve`; it is clamped to at least
  `comment`. The compared identity is the account that submits the review: the
  CLI resolves the configured GitHub token's login with `GET /user` (or a
  library caller passes `actor`). Installation tokens — the GitHub Actions
  `GITHUB_TOKEN` and GitHub App tokens — act as a bot and cannot read `/user`,
  so they are never treated as the PR author. `GITHUB_ACTOR` is the account
  that triggered the workflow (for example the person who added a label), not
  the submitting account, and is not compared.
- A `request_changes` verdict always has a confirmed blocking finding.

A loose policy cannot approve around these clamps. Active clamps are recorded in
the policy decision and, when a clamp changed either the host verdict or the
selected verdict, in the review payload coverage notes (`policy clamp: ...`).
A matched rule is recorded as `policy gate: <verdict>`. Both notes stay in the
payload coverage notes and job summary; the body's plain-words verdict line
(`(policy gate; would have been: ...)`) carries the outcome instead, and
`submit.display.coverageNotes: "summaryOnly"` removes even the trust-related
Coverage section from the body.

### Policy outcome and ungated verdict

When a gate rule or a safety clamp changes the verdict from the host engine
verdict, the review records the outcome in four places:

- **Payload:** `summary.policy` alongside `summary.verdict`, for example
  `{ "verdict": "comment", "rule": "comment", "ungatedVerdict": "approve", "hostVerdict": "approve" }`.
  `hostVerdict` is the host review verdict before gate rules and clamps;
  `ungatedVerdict` is the host verdict with safety clamps applied and without
  the gate rule, so it never reports an `approve` that a clamp would have
  blocked; `verdict` matches `summary.verdict`. `rule` is the matched gate rule
  and is omitted when only a clamp changed the verdict. A clamp-only outcome
  looks like `{ "verdict": "comment", "ungatedVerdict": "comment", "hostVerdict": "approve" }`.
  When a clamp and a gate rule hold the same verdict (for example a
  self-authored `approve` review with a comment-only policy),
  `ungatedVerdict` equals `verdict` and `hostVerdict` still shows the review
  engine's verdict before either the gate rule or the clamps.
- **Review body:** the verdict line names the would-have-been verdict, for
  example `**Verdict:** comment (policy gate; would have been: approve)`, and
  when a clamp also held it, `**Verdict:** comment (policy clamp; would have
  been: approve)` or `policy gate and clamp; would have been: approve`. The
  `policy gate: ...` and `policy clamp: ...` notes stay in the payload coverage
  notes (not repeated in the review body).
- **Job summary and telemetry:** the job summary heading carries the same
  note, and `metrics.policy` and the `assay_review_policy_gate` metric expose
  the outcome for counting would-have-approved reviews across runs. A gate
  `approve` rule on a `comment` review reports the host verdict in
  `hostVerdict` and `ungatedVerdict` in either direction.

When neither a gate rule nor a clamp changes the verdict, nothing extra is
recorded or shown. `summary.policy` is part of the payload and is included in
the submission review key, so a re-run whose policy outcome changes posts an
updated review rather than deduplicating against the earlier one.

## Exit codes and annotations

CLI review exit codes reflect the final (post-policy) verdict:

| Exit code | Meaning |
| --- | --- |
| `0` | `approve` |
| `10` | `comment` |
| `20` | `request_changes` |
| `1` | runtime, policy or submission failure |
| `2` | CLI usage error |
| `130` | review aborted by `SIGINT` (128 + 2); aborts before submission starts |
| `143` | review aborted by `SIGTERM` (128 + 15); aborts before submission starts |

`SIGINT` and `SIGTERM` cancel GitHub prefetch and an in-flight review through
the engine abort path. The CLI waits for the engine to close its runtime
resources before exiting, so isolated executor containers, networks and IPC
directories are cleaned up rather than orphaned. A signal received after
host-side submission has started does not cancel the write sequence: the CLI
lets the submission complete so no partial review is written, then returns the
verdict exit code.

After writing the payload, metrics and job summary, the CLI flushes stdout and
stderr and exits explicitly. This ensures a completed run cannot hang on any
lingering runtime handle left by the embedded Foundry/OpenCode host after it
closes.

`--annotations` prints GitHub workflow annotations for the verdict and
confirmed anchored findings ahead of the payload on stdout. The Action passes `--annotations` and
treats verdict codes `10`/`20` as successful step completion, surfacing the
verdict through annotations and the submitted review; runtime/usage errors and
signal aborts still fail the step. Local runs without `--annotations` print
pure JSON.

## Base-branch rule

Prefetch requests the policy file from `contents/...?ref=<baseRef>` only. Tests
in `test/github.test.ts` assert the request uses the base ref and never the head
ref; `test/policy.test.ts` covers valid, invalid, missing, truncated, unknown
reference and cyclic policies.
