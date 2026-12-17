# Evaluation harness

The evaluation harness measures review quality against a corpus of pull
requests with known outcomes: some cases contain a finding the reviewer must
catch, some are known-clean and must produce nothing, and some contain noise
the verifier must refute. It runs the real review pipeline over every case,
scores the payload against ground truth, and gates the result on thresholds and
a recorded baseline so quality regressions cannot land silently.

```sh
npm run eval            # replay the seeded corpus; gates on thresholds + baseline
node dist/cli.js eval run --help
node dist/cli.js eval compare --help
```

## Modes

| Mode | Engine | Credentials | When to use |
| --- | --- | --- | --- |
| `replay` (default) | Scripted Foundry runtime with the case's `scripted-model.json` responses | None; the run environment is emptied | Every change and CI: deterministic, fast, no cost |
| `live` | Real Foundry engine with the case's configured provider | Requires `ASSAY_LIVE=1` and the provider credentials | Periodic quality/cost measurement of real models |

Live mode is gated: `--mode live` without `ASSAY_LIVE=1` exits with a usage
error (code 2). No live eval runs in CI. Seeded cases carry a test model and
scripted responses, so live mode needs a `--config <file>` override with the
real model/provider settings; replay mode is fully deterministic — the
scripted runtime returns fixed responses and fixed usage — so its quality and
usage metrics are stable across machines and comparable against a recorded
baseline.

## Corpus format

The corpus root (`eval/corpus/` by default) holds one directory per case. The
directory name is the case id: lowercase letters, digits and hyphens. Each case
mirrors the `fixtures/pr-basic/` layout:

| File | Required | Purpose |
| --- | --- | --- |
| `pr.json` | yes | Normalized pull request context (same schema as fixture `pr.json`) |
| `files.json` | recommended | Changed-file list feeding the review contexts |
| `commits.json` | recommended | Commit history for history-aware criteria |
| `diff.patch` | recommended | The PR diff the finders read |
| `assay.json` | no | Case configuration; defaults are synthesized when absent |
| `case.json` | no | `{version, title, tags?, notes?}` describing the case |
| `scripted-model.json` | required for replay | Scripted finder/verifier/suggester/summarizer responses and usage |
| `expected/ground-truth.json` | yes | The known outcome the case is scored against |

Loading is fail-closed: a missing ground truth, a duplicate ground-truth key, an
unmatchable expectation (no anchor and no `titlePattern`), an invalid
`titlePattern`, a malformed case directory or an empty corpus abort the run with
`EVAL_INVALID` before any model call.

### Ground truth

```json
{
  "version": 1,
  "verdict": "request_changes",
  "findings": [
    {
      "key": "deadline",
      "criterion": "correctness",
      "severity": "major",
      "anchor": { "path": "src/fetch.ts", "startLine": 24, "endLine": 27 },
      "blocking": true
    }
  ]
}
```

- `verdict` is optional: `null` or absent means the case's verdict is not
  scored. When present, the payload's final verdict must equal it.
- Findings are matched on **criterion plus anchor or title pattern**, never on
  finding ids — ids are generated and would couple the corpus to implementation
  details:
  - the produced finding's criterion must equal the expectation's;
  - with an `anchor`, the produced finding must carry an anchor on the same path
    whose start line falls in `[startLine - lineTolerance, endLine + lineTolerance]`;
  - with a `titlePattern`, the produced title must match the regular expression
    (case-sensitive). An expectation must declare at least one of anchor or
    titlePattern, so every expectation is matchable.
- `blocking: true` additionally requires a **confirmed** produced finding that
  matched to appear in the payload's `summary.blockingFindingIds`.
- Each produced finding matches at most one expectation (the first in
  ground-truth order); every produced finding that matches an expectation beyond
  the first counts as a duplicate. Produced findings that match nothing are
  false positives. Refuted findings remain in the payload — the harness scores
  what the pipeline actually produced, including its verification outcomes.

### Seeded cases

| Case | Shape | What it proves |
| --- | --- | --- |
| `deadline-escape` | One true-positive blocker, confirmed | Detection, blocking verdict and `request_changes` |
| `clean-change` | Finder produces nothing | Known-clean changes yield `approve` and zero findings |
| `duplicate-drafts` | Two finder drafts of one issue | Dedupe collapses them to a single finding |
| `refuted-noise` | Finder noise, verifier refutes | Refutation keeps the payload honest; verdict stays `approve` |

## Scoring

Each case produces a `CaseScore`: produced/expected/detected counts, missed
ground-truth keys, false positives, duplicates, verdict correctness, blocking
correctness, verified count, coverage, usage and wall time. Only `confirmed`
verifications count as verified; `refuted`, `unknown` and `low_confidence`
verifications do not. The aggregate
`EvalSummary` (the shape written by `--out` and recorded as a baseline) exposes:

- `cases.{total,scored,failed}` — failed cases are pipeline errors, scored
  separately so a crash is visible rather than silently improving metrics;
- `findings.{produced,detected,missed,falsePositives,duplicates}`;
- `quality.{precision,recall,falsePositiveRate,duplicateRate,verdictAccuracy,blockingAccuracy,verificationAccuracy}`
  — precision is matched produced findings over produced findings (0 when
  nothing was produced but findings were expected); recall is detected over
  expected ground-truth findings (1 when a case expects none); the accuracy
  metrics are `null` when no case declares the expectation they measure;
- `coverage.{filesReviewed,changedFiles,ratio}`;
- `usage.{inputTokens,outputTokens,totalTokens,costUsd,costSource,turns,attempts}`;
- `latency.{totalMs,p50Ms,p95Ms}` — wall-clock timing is noisy on every
  machine, so latency metrics are **neutral** for baseline comparison (shown
  when they move, never gating). Gate them with explicit threshold rules when a
  run must stay within a budget.

## Raw output

`eval run --raw <dir>` retains one JSON artifact per case
(`<dir>/<case-id>.json`): the raw review payload for scored cases, or the
bounded failure record (`{code, message}`) for cases that could not run. Raw
artifacts are for debugging corpus and pipeline changes; the pipeline keeps
credentials host-side by construction, replay mode runs with an empty
environment, and failure messages are redacted for common token patterns and
credential-named environment values before writing. Raw payloads still contain
review data from the case (findings, evidence snippets and summary prose), so
treat them as private corpus output and keep them out of version control — the
repository ignores `eval/runs/`.

## Thresholds and baselines

`eval/thresholds.json` declares absolute bounds on aggregate metrics:

```json
{
  "version": 1,
  "rules": [{ "metric": "quality.recall", "min": 1 }]
}
```

The thresholds file must contain at least one rule. Every rule needs a `min` or
a `max` on one of the metric names above, and `min` cannot exceed `max`; invalid
rules fail validation. A metric that is not applicable (`null`, for example
accuracy when no case declares that expectation) fails its rule closed rather
than being skipped. `eval run` applies `eval/thresholds.json` automatically
when it exists (override with `--thresholds`), exits 1 on any violation and
prints each breach on stderr. The seeded thresholds gate failed cases,
precision/recall floors, verdict, blocking and verification accuracies,
duplicates and false positives.

A baseline is a recorded `EvalSummary` (`eval/baseline.json` by default):

```sh
node dist/cli.js eval run --record-baseline        # write/replace the baseline
node dist/cli.js eval run                          # compare against it (auto-detected)
node dist/cli.js eval run --baseline-tolerance 0.05 # allow a 5% band
```

`--record-baseline` writes the baseline only after a passing run (no failed
cases and no threshold breaches) and skips the comparison pass; a failing run
does not overwrite the baseline. Otherwise `eval run` compares the recorded run
against `eval/baseline.json` when it exists (override with `--baseline`) and
exits 1 when any directional metric regressed. Comparison respects each
metric's direction: quality metrics improve when higher, cost and error metrics
improve when lower, and structural counts (`cases.total`, `findings.produced`,
`coverage.ratio`) plus latency are neutral because they depend on the corpus
shape and machine timing, not on review quality. `--baseline-tolerance` widens
the regression band relatively; a baseline of zero makes any movement a change.
Filtered runs (`--filter`) skip the automatic baseline comparison because a
subset aggregates differently from the full corpus, and an automatic baseline
only applies when its recorded mode and corpus match the current run. An
explicit `--baseline` from another mode or corpus fails with `EVAL_INVALID`.
A metric that was applicable in the baseline but becomes `null` in the current
run (for example removing all expected verdicts) counts as a regression. Failed
cases still contribute their captured usage to cost/token totals. The seeded
baseline is committed and deterministic in replay mode, so the CI gate is
stable; CI and `npm run eval` pass explicit `--thresholds` and `--baseline`
paths so deleting either file fails the gate instead of disabling it.

## Comparing two configurations

`eval compare` runs the corpus twice under two configuration overrides and
diffs the aggregate metrics in one command:

```sh
node dist/cli.js eval compare \
  --config-a configs/baseline.json \
  --config-b configs/candidate.json
```

`--config-a`/`--config-b` merge their fields over each case's `assay.json`:
override fields win, nested objects merge and arrays replace, so a small
model/provider/`review.modelChains` override compares configurations while
preserving each case's criteria and finder setup. `eval run --config <file>`
uses the same merge for all cases. Cases without `assay.json` use the override
alone; without either, neutral eval defaults apply. Use `--config <file>` with
`eval run --mode live` to supply the real model/provider over the seeded cases.
`--out-a`/`--out-b` write each pass as a machine-readable summary. The
comparison prints one row per metric that moved (directional rows always;
neutral rows when the value moved, e.g. latency) and exits 0 — it is a
measurement tool, not a gate.

## Adding a case

1. Create `eval/corpus/<case-id>/` with the files above. Copy a seeded case as
   a starting point; the case id must be lowercase.
2. Write `expected/ground-truth.json` first: decide the verdict, the findings
   that must be caught (criterion + anchor or titlePattern) and which are
   blocking. Keep ground truth free of credentials and real repository names.
3. Write `scripted-model.json` with the finder/verifier responses that exercise
   the case (replay mode fails closed when it is missing).
4. Run `npm run eval` and confirm the per-case line reads as intended; update
   `eval/thresholds.json` or re-record the baseline only when the change is
   intentional, and review that diff in the pull request.

Aim for one behaviour per case: detection, false-positive discipline, dedupe,
verification and verdict policy are each pinned by a dedicated case.

## CI

The CI `check` job runs the replay gate after the build with explicit gate
files so a missing file fails closed:

```yaml
- name: Eval replay gate
  run: node dist/cli.js eval run --thresholds eval/thresholds.json --baseline eval/baseline.json
```

Replay needs no credentials, so the gate runs on every pull request with no
secrets. Live evaluation is a deliberate, local act: set `ASSAY_LIVE=1` and the
provider credentials, then run
`node dist/cli.js eval run --mode live --out eval/runs/live.json`.
