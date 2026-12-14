# Observability

Assay emits bounded, privacy-safe review telemetry from the same final payload
used for annotations, the job summary and submission.

## Sources

- **Foundry event sink.** `createTelemetryPlugin()` wraps `ReviewTelemetry` as
  a Foundry plugin sink (`atypica.assay.telemetry` / `assay.telemetry`). It
  observes `workflow` and `run` events and is isolated: a throwing or failing
  sink never fails a review.
- **Workflow stream.** The engine forwards the same workflow events to the
  collector with object deduplication, so a real sink plus streamed events do
  not double-count usage.
- **Host spans.** Prefetch, dedupe/reconciliation, submission and CLI wrapper
  stages record fixed-name spans. Find, verify, suggestions and summary spans
  come from workflow lifecycle events.
- **Final payload.** Findings, verification statuses, coverage, blocking set,
  suggestions and reconciliation duplicates are derived from the final
  policy-applied payload.

## Spans

The fixed span names are:

`prefetch`, `find`, `verify`, `dedupe`, `suggestions`, `summarize`, `submit`.

Each span has `durationMs` and a bounded status (`ok` or `error`). Missing
stages are omitted rather than emitted as zero-length spans.

## Metrics

Prometheus text is written with `--metrics <file>` and exposed in this fixed
set:

- `assay_review_info{verdict="approve|comment|request_changes"}`
- `assay_review_findings_total`, `assay_review_findings_blocking_total`
- `assay_review_findings_by_criterion_total{criterion="..."}`
- `assay_review_findings_by_severity_total{severity="blocker|major|minor|nit"}`
- `assay_review_verifications_total{status="confirmed|refuted|unknown"}`
- `assay_review_unverified_total`
- `assay_review_coverage{kind="finders|files_reviewed|files_skipped"}`
- `assay_review_duplicates_total`
- `assay_review_suggestions_total`
- `assay_review_tool_calls_total{status="started|completed|failed"}`
- `assay_review_tool_errors_total`
- `assay_review_tokens_total{kind="input|output|total"}`
- `assay_review_cost_usd_total`, `assay_review_turns_total`, `assay_review_attempts_total`
- `assay_review_runs_total{model="..."}`
- `assay_review_failures_total{code="..."}` when a terminal failure code is known
- `assay_review_span_duration_ms{span="...",status="..."}`

## Cardinality and privacy

- Criterion labels are restricted to configured built-in/custom criterion ids
  plus `policy`; unknown values become `other`.
- Model labels are restricted to configured model chains; unknown values become
  `other`. Only `provider/model[@variant]`-shaped values are kept.
- Failure codes must match an uppercase `^[A-Z][A-Z0-9_]{0,63}$` shape; other
  codes become `other`.
- Severity, verdict, verification status, span name and span status are closed
  enums.
- No prompts, code, PR bodies, findings, comments, repository paths, tokens or
  unbounded IDs appear in metric labels.

## Logs, annotations and job summary

- The CLI writes a compact one-line summary to stderr:
  `review <verdict>: N finding(s) ... tokens, cost, turns`.
- `--annotations` prints GitHub workflow commands for the verdict and anchored
  findings ahead of the payload.
- When `GITHUB_STEP_SUMMARY` is set (GitHub Actions always sets it), the CLI
  appends a markdown job summary built from the same final payload and
  telemetry snapshot. The Action passes `--annotations`; verdict exit codes are
  reported through annotations/summary while runtime errors remain failures.
- Metrics or job-summary write failures print a warning and never fail a
  review.

Example:

```sh
node dist/cli.js review --config assay.json --github --dry-run \\
  --annotations --metrics assay-metrics.prom
```

## Example dashboard queries

Total verdicts over time:

```promql
sum by (verdict) (assay_review_info)
```

Open unverified findings (average per review):

```promql
avg(assay_review_unverified_total)
```

Blocking findings by severity:

```promql
sum by (severity) (assay_review_findings_by_severity_total{severity=~"blocker|major"})
```

Token and cost trends:

```promql
sum(rate(assay_review_tokens_total{kind="total"}[1h]))
sum(rate(assay_review_cost_usd_total[1h]))
```

Average stage latency:

```promql
avg by (span) (assay_review_span_duration_ms)
```

The built-in exposition is a gauge snapshot per run; convert it to a histogram
at your collector if you need percentiles.

Failure and duplicate rates:

```promql
sum by (code) (assay_review_failures_total)
avg(assay_review_duplicates_total)
```

## Limitations

- Token/cost/tool counts depend on provider-reported Foundry usage; unreported
  providers show zero.
- Spans are wall-clock observations from host/event timestamps, not distributed
  traces.
- Assay does not ship a metrics exporter; it writes Prometheus text or exposes
  the collector API for an external sink.
