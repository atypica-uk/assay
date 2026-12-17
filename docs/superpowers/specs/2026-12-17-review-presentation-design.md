# Review presentation — design

Issue: [#108](https://github.com/atypica-uk/assay/issues/108)

## Intent

The findings from Assay's reviews are good; the review as posted on a PR reads
like debug output. Make the PR body and inline comments a short note to the
author, and give operators a `submit.display` config for how much detail the
review shows.

## Goals

- PR body: one short paragraph (first sentence of the bounded overview) and one
  outcome line derived from the confirmed findings, then the verdict line.
- Policy outcome stays in plain words on the verdict line (existing
  `formatPolicyOutcome`); `policy gate:`/`policy clamp:` notes no longer appear
  in the body Coverage section. Operational notes (policy gate/clamp, skipped
  files, failed finders, degraded prefetch, truncation) stay in the payload
  notes and the job summary.
- Coverage section in the body only for trust-relevant notes: skipped files,
  failed finders, degraded prefetch, truncated context/findings, summary failure.
- Inline findings: `**minor** · correctness · <title>` (criterion shown by
  default), the statement (finding body) with a collapsible "Why" containing the
  verifier's reasoning, and a `<details><summary>Evidence (n)</summary>` block;
  suggested change stays visible.
- `submit.display` options: `cost`, `models`, `pipeline`, `refuted`,
  `confidence`, `evidence` (`collapsed` default / `open` / `hidden`),
  `category` (default on), `coverageNotes` (`body` default / `summaryOnly`).
  Debug sections (cost, models, pipeline, refuted) render in one collapsed
  `<details><summary>Review details</summary>` block at the end of the body.
- `risk` / size signals are not implemented here; follow-up issue to evaluate a
  change-risk score.

## Non-goals

- A new model-authored `brief` field in the summary contract (full overview
  stays in the payload and job summary; the body derives its short form).
- Changing the payload contract or inline comment markers / review key.

## Approaches

1. **Render-time config only, summary untouched** (picked). `reviewBody` and
   `buildInlineCommentBody` take a `ReviewDisplayOptions` derived from
   `config.submit.display` plus optional runtime display data (cost, stage
   models, pipeline counts) threaded from the CLI. Short body summary = first
   sentence of the bounded overview + derived outcome line.
   - Trade-off: no contract/prompt/eval churn; body summary is derived, not
     model-written.
2. **Model-authored `brief` in the summary contract.** Better prose; but a
   contract change, prompt/eval/golden churn, and a model can still make it
   long.
3. **Hybrid** = 1 plus later `brief`. Rejected for now; 1 is the stepping stone.

## Decisions

- Criterion is shown as the payload `criterion` id (hyphens to spaces for custom
  ids); there is no human display name in the payload.
- Outcome line: `No confirmed findings.` / `1 minor finding: <title>` /
  `2 findings: 1 major, 1 minor`; blocking count appended when > 0.
- Debug sections always collapsed in one `Review details` block; `refuted`
  lists candidate titles only in a nested collapsed list.
- `confidence` shows the finding and verifier confidence percentages after the
  finding header.
- `coverageNotes: "summaryOnly"` removes the body Coverage section entirely;
  notes remain in the payload and job summary.
- Pipeline counts: candidates per finder (from `summary.coverage.finders`),
  confirmed, refuted, unverified (unknown + low-confidence? no: unknown
  + low-confidence unverified), deduplicated (reconciliation duplicates).
- Risk/size: follow-up issue only.
