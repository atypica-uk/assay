import type { ReviewPayload } from "../contracts/review.js";
import { formatPolicyOutcome } from "../review/policy.js";
import {
  REVIEW_MODEL_STAGES,
  type ReviewModelStage,
  type TelemetrySnapshot,
} from "./collector.js";

/** Configured stage chains used when no runtime model was reported for a stage. */
export type StageModelFallbacks = Partial<Record<ReviewModelStage, readonly string[]>>;

export interface RenderJobSummaryOptions {
  /** Configured per-stage chains, shown for stages without runtime attribution. */
  modelsByStage?: StageModelFallbacks;
}

function stageModels(
  snapshot: TelemetrySnapshot,
  stage: ReviewModelStage,
  fallbacks: StageModelFallbacks | undefined,
): string[] {
  const observed = snapshot.metrics.modelsByStage?.[stage] ?? {};
  const observedEntries = Object.entries(observed)
    .sort(([aName, aCount], [bName, bCount]) =>
      bCount === aCount ? aName.localeCompare(bName) : bCount - aCount,
    )
    .map(([model]) => model);
  if (observedEntries.length > 0) return observedEntries;
  const configured = fallbacks?.[stage];
  if (configured === undefined || configured.length === 0) return [];
  return [configured[0]!];
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function line(name: string, labels: Record<string, string> | undefined, value: number): string {
  const labelText =
    labels === undefined || Object.keys(labels).length === 0
      ? ""
      : `{${Object.entries(labels)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, label]) => `${key}="${escapeLabel(label)}"`)
          .join(",")}}`;
  return `${name}${labelText} ${Number.isFinite(value) ? value : 0}`;
}

/** Renders the bounded metric set in Prometheus text exposition format. */
export function renderPrometheus(snapshot: TelemetrySnapshot): string {
  const { metrics, spans } = snapshot;
  const lines: string[] = [];
  lines.push("# HELP assay_review_info Final review verdict.", "# TYPE assay_review_info gauge");
  lines.push(line("assay_review_info", { verdict: metrics.verdict }, 1));
  if (metrics.policy !== undefined) {
    lines.push(
      "# HELP assay_review_policy_gate Reviews whose verdict was changed by a policy gate rule or safety clamp.",
      "# TYPE assay_review_policy_gate gauge",
    );
    lines.push(
      line(
        "assay_review_policy_gate",
        {
          verdict: metrics.policy.verdict,
          rule: metrics.policy.rule ?? "none",
          ungated_verdict: metrics.policy.ungatedVerdict,
          host_verdict: metrics.policy.hostVerdict,
        },
        1,
      ),
    );
  }
  lines.push(
    "# HELP assay_review_findings_total Findings in the final payload.",
    "# TYPE assay_review_findings_total gauge",
  );
  lines.push(line("assay_review_findings_total", undefined, metrics.findings.total));
  lines.push(line("assay_review_findings_blocking_total", undefined, metrics.findings.blocking));
  for (const [criterion, count] of Object.entries(metrics.findings.byCriterion).sort()) {
    lines.push(
      line("assay_review_findings_by_criterion_total", { criterion }, count),
    );
  }
  for (const [severity, count] of Object.entries(metrics.findings.bySeverity).sort()) {
    lines.push(line("assay_review_findings_by_severity_total", { severity }, count));
  }
  lines.push(
    "# HELP assay_review_verifications_total Verification outcomes.",
    "# TYPE assay_review_verifications_total gauge",
  );
  for (const [status, count] of [
    ["confirmed", metrics.verifications.confirmed],
    ["refuted", metrics.verifications.refuted],
    ["unknown", metrics.verifications.unknown],
    ["low_confidence", metrics.verifications.lowConfidence],
  ] as const) {
    lines.push(line("assay_review_verifications_total", { status }, count));
  }
  lines.push(line("assay_review_unverified_total", undefined, metrics.verifications.unverified));
  lines.push(
    "# HELP assay_review_coverage Final review coverage.",
    "# TYPE assay_review_coverage gauge",
  );
  lines.push(line("assay_review_coverage", { kind: "finders" }, metrics.coverage.finders));
  lines.push(
    line("assay_review_coverage", { kind: "files_reviewed" }, metrics.coverage.filesReviewed),
  );
  lines.push(
    line("assay_review_coverage", { kind: "files_skipped" }, metrics.coverage.filesSkipped),
  );
  lines.push(line("assay_review_duplicates_total", undefined, metrics.duplicates));
  lines.push(line("assay_review_suggestions_total", undefined, metrics.suggestions));
  lines.push(
    "# HELP assay_review_tool_calls_total Tool activity aggregated from workflow usage.",
    "# TYPE assay_review_tool_calls_total gauge",
  );
  lines.push(line("assay_review_tool_calls_total", { status: "started" }, metrics.toolCalls.started));
  lines.push(
    line("assay_review_tool_calls_total", { status: "completed" }, metrics.toolCalls.completed),
  );
  lines.push(line("assay_review_tool_calls_total", { status: "failed" }, metrics.toolCalls.failed));
  lines.push(line("assay_review_tool_errors_total", undefined, metrics.toolErrors));
  lines.push(
    "# HELP assay_review_tokens_total Workflow token usage.",
    "# TYPE assay_review_tokens_total gauge",
  );
  lines.push(line("assay_review_tokens_total", { kind: "input" }, metrics.usage.inputTokens));
  lines.push(line("assay_review_tokens_total", { kind: "output" }, metrics.usage.outputTokens));
  lines.push(line("assay_review_tokens_total", { kind: "total" }, metrics.usage.totalTokens));
  if (metrics.usage.costSource !== "unknown") {
    lines.push(line("assay_review_cost_usd_total", undefined, metrics.usage.costUsd));
  }
  if (metrics.usage.costSource === "unknown") {
    lines.push(
      "# HELP assay_review_cost_unknown Reviews whose tokens had no known model pricing.",
      "# TYPE assay_review_cost_unknown gauge",
    );
    lines.push(line("assay_review_cost_unknown", undefined, 1));
  }
  lines.push(line("assay_review_turns_total", undefined, metrics.usage.turns));
  lines.push(line("assay_review_attempts_total", undefined, metrics.usage.attempts));
  for (const [model, runs] of Object.entries(metrics.models).sort()) {
    lines.push(line("assay_review_runs_total", { model }, runs));
  }
  if (metrics.failureCode !== undefined) {
    lines.push(line("assay_review_failures_total", { code: metrics.failureCode }, 1));
  }
  lines.push(
    "# HELP assay_review_span_duration_ms Fixed review stage spans.",
    "# TYPE assay_review_span_duration_ms gauge",
  );
  for (const span of spans) {
    lines.push(
      line("assay_review_span_duration_ms", { span: span.name, status: span.status }, span.durationMs),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Formats usage cost, saying "unknown" when no model pricing was available. */
export function formatUsageCost(usage: {
  costUsd: number;
  costSource?: string;
  unpricedModels?: string[];
}): string {
  if (usage.costSource === "unknown") {
    const models = usage.unpricedModels ?? [];
    return models.length > 0
      ? `cost unknown (no pricing for ${models.join(", ")})`
      : "cost unknown";
  }
  return `$${usage.costUsd.toFixed(4)}`;
}

/** Compact single-line run summary for job logs/stderr. */
export function renderCompactSummary(snapshot: TelemetrySnapshot): string {
  const { metrics } = snapshot;
  return [
    `review ${metrics.verdict}:`,
    `${metrics.findings.total} finding(s) (${metrics.findings.blocking} blocking),`,
    `${metrics.verifications.confirmed} confirmed, ${metrics.verifications.unverified} unverified,`,
    `${metrics.verifications.lowConfidence} low-confidence,`,
    `${metrics.coverage.filesReviewed} file(s),`,
    `${metrics.usage.totalTokens} tokens, ${formatUsageCost(metrics.usage)},`,
    `${metrics.usage.turns} turn(s)`,
  ].join(" ");
}

/** Markdown job summary generated from the same final payload and metrics. */
export function renderJobSummary(
  payload: ReviewPayload,
  snapshot: TelemetrySnapshot,
  options: RenderJobSummaryOptions = {},
): string {
  const { metrics, spans } = snapshot;
  const escape = (value: string): string =>
    value.replace(/[<>]/g, (char) => (char === "<" ? "&lt;" : "&gt;")).slice(0, 500);
  const policy = metrics.policy ?? payload.summary.policy;
  const verdict = policy?.verdict ?? metrics.verdict;
  const header = policy === undefined
    ? `## Assay review: ${verdict}`
    : `## Assay review: ${verdict} (${formatPolicyOutcome(policy)})`;
  const lines = [
    header,
    "",
    escape(payload.summary.overview),
    "",
    `- **Findings:** ${metrics.findings.total} (${metrics.findings.blocking} blocking)`,
    `- **Verification:** ${metrics.verifications.confirmed} confirmed, ${metrics.verifications.refuted} refuted, ${metrics.verifications.unverified} unverified, ${metrics.verifications.lowConfidence} low-confidence`,
    `- **Coverage:** ${metrics.coverage.finders} finder(s), ${metrics.coverage.filesReviewed} file(s) reviewed, ${metrics.coverage.filesSkipped} skipped`,
    `- **Suggestions:** ${metrics.suggestions}`,
    `- **Reconciliation duplicates:** ${metrics.duplicates}`,
    `- **Usage:** ${metrics.usage.totalTokens} tokens, ${formatUsageCost(metrics.usage)}, ${metrics.usage.turns} turn(s), ${metrics.toolCalls.completed} tool call(s)`,
  ];
  const stageLine = REVIEW_MODEL_STAGES.map((stage) => {
    const models = stageModels(snapshot, stage, options.modelsByStage);
    return models.length === 0 ? undefined : `${stage}=${models.join(" / ")}`;
  }).filter((entry): entry is string => entry !== undefined);
  if (stageLine.length > 0) {
    lines.push(`- **Models:** ${stageLine.join(", ")}`);
  }
  if (spans.length > 0) {
    lines.push(
      `- **Spans:** ${spans.map((span) => `${span.name}=${span.durationMs}ms`).join(", ")}`,
    );
  }
  if (metrics.failureCode !== undefined) {
    lines.push(`- **Failure:** \`${metrics.failureCode}\``);
  }
  return `${lines.join("\n")}\n`;
}
