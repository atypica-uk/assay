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
- **Brokered tool audits.** Optional `github_api`/`http_get` plugin audit
  entries are normalized into a bounded `toolAudits` snapshot list (up to 500
  entries): tool name, run/session/agent/call ids, method, path or URL/host,
  status, duration, byte counts, operation/policy decision and a short error
  label. Tokens, request/response bodies and URL query/fragment values are
  never included.

## Adding Foundry plugins

`createFoundryReviewEngine({ plugins: [...] })` accepts any `FoundryPlugin` and
appends it to Assay's built-in telemetry and configured Vertex/plugin list.
Plugin ids must be unique across all built-ins and caller plugins; collisions
fail with `CONFIG_INVALID` before Foundry starts. This is the extension point for
observability exporters and other host-side plugins, for example:

```ts
import { otel } from "@atypica/foundry-plugin-opentelemetry";
import { createFoundryReviewEngine } from "@atypica/assay";

const engine = createFoundryReviewEngine({
  plugins: [otel({ endpoint: "http://collector:4318" })],
});
```

Caller-supplied plugins execute trusted host code in every runtime mode; treat
adding one as adding a dependency. Brokered-tool plugins remain isolated-only
and are configured separately through `brokeredTools` (see
[Configuration](configuration.md#brokered-tool-fields)). Assay enables Foundry's
host broker compatibility mode only when its own `brokeredTools` are configured;
that mode is global for the run, so caller-supplied brokered tools alongside
Assay's built-in ones must supply `execute`. When Assay's `brokeredTools` are
off, Foundry's default sidecar broker remains selected and caller-supplied
brokered tools must supply a sidecar descriptor (callback-only plugins fail
closed).

Assay intentionally does not resolve arbitrary plugin package names from
`assay.json`. `assay.json` is trusted repository configuration for the declared
schema fields (see [threat model T11](threat-model.md) and
[Security](security.md)); because the GitHub Action checks out the PR head,
protect that path with CODEOWNERS/branch rules or load config from a trusted
base ref for untrusted PRs. Resolving arbitrary package names from config would
additionally execute arbitrary host code; use `FoundryEngineOptions.plugins`
from trusted host code or the typed first-party `brokeredTools` configuration.
Declarative arbitrary package references are therefore not adopted for #57
phase 2.

## Spans

The fixed span names are:

`prefetch`, `find`, `verify`, `dedupe`, `suggestions`, `summarize`, `submit`.

Each span has `durationMs` and a bounded status (`ok` or `error`). Missing
stages are omitted rather than emitted as zero-length spans.

## Metrics

Prometheus text is written with `--metrics <file>` and exposed in this fixed
set:

- `assay_review_info{verdict="approve|comment|request_changes"}`
- `assay_review_policy_gate{host_verdict="...",rule="...",ungated_verdict="...",verdict="..."}`
  when a policy gate rule or safety clamp changed the verdict; `rule` is
  `approve`, `comment`, `request_changes` or `none` (clamp only), and
  `metrics.policy` carries the same `{ verdict, rule?, ungatedVerdict,
  hostVerdict }` value in the telemetry snapshot
- `assay_review_findings_total`, `assay_review_findings_blocking_total`
- `assay_review_findings_by_criterion_total{criterion="..."}`
- `assay_review_findings_by_severity_total{severity="blocker|major|minor|nit"}`
- `assay_review_verifications_total{status="confirmed|refuted|unknown|low_confidence"}`
- `assay_review_unverified_total` (verification failures / `unknown` only)
- `assay_review_coverage{kind="finders|files_reviewed|files_skipped"}`
- `assay_review_duplicates_total`
- `assay_review_suggestions_total`
- `assay_review_tool_calls_total{status="started|completed|failed"}`
- `assay_review_tool_errors_total`
- `assay_review_tokens_total{kind="input|output|total"}`
- `assay_review_cost_usd_total`, `assay_review_turns_total`, `assay_review_attempts_total`
  (cost is omitted when unknown; `assay_review_cost_unknown 1` is emitted instead)
- `assay_review_runs_total{model="..."}`
- `assay_review_failures_total{code="..."}` when a terminal failure code is known
- `assay_review_span_duration_ms{span="...",status="..."}`

## Cardinality and privacy

- Criterion labels are restricted to configured built-in/custom criterion ids
  plus `policy`; unknown values become `other`.
- Model labels are restricted to configured model chains (including resolved
  preset chains); unknown values become `other`. Only
  `provider/model[@variant]`-shaped values are kept. `metrics.modelsByStage`
  records the same bounded labels per stage (`find`, `verify`, `summarize`)
  from runtime run usage so the job summary can show which model ran each
  stage.
- Failure codes must match an uppercase `^[A-Z][A-Z0-9_]{0,63}$` shape; other
  codes become `other`.
- Severity, verdict, verification status, span name and span status are closed
  enums.
- No prompts, code, PR bodies, findings, comments, repository paths, tokens or
  unbounded IDs appear in metric labels.

## Logs, annotations and job summary

- The CLI writes a compact one-line summary to stderr:
  `review <verdict>: N finding(s) ... tokens, cost, turns`; cost is `$0.0000`
  style when reported, or `cost unknown (runtime reported no cost)`.
- `--annotations` prints GitHub workflow commands for the verdict and
  confirmed anchored findings ahead of the payload.
- When `GITHUB_STEP_SUMMARY` is set (GitHub Actions always sets it), the CLI
  appends a markdown job summary built from the same final payload and
  telemetry snapshot. The summary includes a `Models:` line naming the model
  that ran each stage (`find`, `verify`, `summarize`) from runtime run usage,
  so a fallback model is visible; when a run reports no usage model (for
  example the noop engine or scripted fixtures), the configured chain head is
  shown instead. When a policy gate rule or safety clamp changed the verdict,
  the summary heading says so and names the would-have-been verdict, for
  example `## Assay review: comment (policy gate; would have been: approve)`
  or `## Assay review: comment (policy clamp; would have been: approve)`. The
  Action passes `--annotations`; verdict exit codes are reported through
  annotations/summary while runtime errors remain failures.
- Metrics or job-summary write failures print a warning and never fail a
  review.
- Telemetry metrics and job-summary verification/finding counts intentionally
  include every candidate preserved in the payload (confirmed, refuted, unknown
  and low-confidence confirmations) for debugging and evaluation. The posted
  GitHub review body is intentionally concise: first sentence of the bounded
  overview, a one-line outcome when there are confirmed findings or the
  deterministic fallback overview is used, verdict (with policy outcome in
  plain words), non-inline confirmed findings and reduced-coverage notes only.
  Inline
  comments collapse verifier reasoning and evidence; full detail remains in the
  JSON payload; the job summary keeps the bounded overview, counts, coverage
  and usage. The body separately discloses the counts of unknown candidates
  and low-confidence confirmations.

Example:

```sh
node dist/cli.js review --config assay.json --github --dry-run \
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

- Token/cost/tool counts depend on Foundry usage. When a run uses tokens but
  the runtime reports no cost (for example the isolated Vertex route), the run
  records `usage.costSource: "unknown"` instead of pretending cost is `$0.0000`:
  the log line and job summary say `cost unknown (runtime reported no cost)`,
  the review body (with `submit.display.cost`) says `- **Cost:** unknown
  (runtime reported no cost)`, `assay_review_cost_usd_total` is omitted and
  `assay_review_cost_unknown 1` is emitted. Cost estimation for routes without
  provider prices is tracked in atypica-uk/foundry#235; when Foundry reports a
  cost, `costSource` is `"reported"` and the value is shown as before.
- Spans are wall-clock observations from host/event timestamps, not distributed
  traces.
- Assay does not ship a metrics exporter; it writes Prometheus text or exposes
  the collector API for an external sink.
