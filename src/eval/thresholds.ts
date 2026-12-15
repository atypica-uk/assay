import { z } from "zod";
import { AssayError } from "../errors.js";
import { KNOWN_METRICS, summaryMetric, type EvalSummary, type KnownMetric } from "./score.js";

/** How a metric should move between runs; used by baseline comparison. */
export type MetricDirection = "higher" | "lower" | "neutral";

/**
 * Metric directions for regression analysis. Quality metrics improve when
 * higher, cost and error metrics improve when lower; structural counts are
 * neutral because they depend on the corpus, not on review quality.
 *
 * Latency metrics are neutral for baseline comparison: wall-clock timing is
 * noisy on any machine, so a fixed band would be arbitrary. Gate latency with
 * explicit threshold rules when a run must stay within a budget.
 */
export const METRIC_DIRECTIONS: Record<KnownMetric, MetricDirection> = {
  "cases.total": "neutral",
  "cases.scored": "higher",
  "cases.failed": "lower",
  "findings.produced": "neutral",
  "findings.detected": "higher",
  "findings.missed": "lower",
  "findings.falsePositives": "lower",
  "findings.duplicates": "lower",
  "quality.precision": "higher",
  "quality.recall": "higher",
  "quality.falsePositiveRate": "lower",
  "quality.duplicateRate": "lower",
  "quality.verdictAccuracy": "higher",
  "quality.blockingAccuracy": "higher",
  "quality.verificationAccuracy": "higher",
  "coverage.ratio": "neutral",
  "usage.inputTokens": "lower",
  "usage.outputTokens": "lower",
  "usage.totalTokens": "lower",
  "usage.costUsd": "lower",
  "usage.turns": "lower",
  "usage.attempts": "lower",
  "latency.totalMs": "neutral",
  "latency.p50Ms": "neutral",
  "latency.p95Ms": "neutral",
};

export const thresholdRuleSchema = z.strictObject({
  metric: z.enum(KNOWN_METRICS),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
});
export type ThresholdRule = z.infer<typeof thresholdRuleSchema>;

export const thresholdsSchema = z
  .strictObject({
    version: z.literal(1),
    rules: z.array(thresholdRuleSchema).min(1).max(200),
  })
  .superRefine((value, ctx) => {
    value.rules.forEach((rule, index) => {
      if (rule.min === undefined && rule.max === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["rules", index],
          message: `rule for "${rule.metric}" needs a min or a max`,
        });
      }
      if (rule.min !== undefined && rule.max !== undefined && rule.min > rule.max) {
        ctx.addIssue({
          code: "custom",
          path: ["rules", index],
          message: `rule for "${rule.metric}" has min greater than max`,
        });
      }
    });
  });
export type Thresholds = z.infer<typeof thresholdsSchema>;

export interface ThresholdViolation {
  metric: KnownMetric;
  value: number | null;
  bound: number;
  direction: "min" | "max";
}

function invalid(message: string, cause?: unknown): never {
  throw new AssayError({ code: "EVAL_INVALID", message, cause });
}

/** Parses and validates a thresholds document. */
export function parseThresholds(text: string): Thresholds {
  let input: unknown;
  try {
    input = JSON.parse(text) as unknown;
  } catch (error) {
    invalid("Thresholds file is not valid JSON", error);
  }
  const parsed = thresholdsSchema.safeParse(input);
  if (!parsed.success) {
    invalid("Thresholds file is invalid", parsed.error.issues);
  }
  return parsed.data;
}

/** Checks one summary against the threshold rules; missing metrics fail closed. */
export function evaluateThresholds(
  summary: EvalSummary,
  thresholds: Thresholds,
): ThresholdViolation[] {
  const violations: ThresholdViolation[] = [];
  for (const rule of thresholds.rules) {
    const value = summaryMetric(summary, rule.metric);
    if (value === null) {
      const direction = rule.min !== undefined ? "min" : "max";
      const bound = rule.min !== undefined ? rule.min : rule.max!;
      violations.push({ metric: rule.metric, value: null, bound, direction });
      continue;
    }
    if (rule.max !== undefined && value > rule.max) {
      violations.push({ metric: rule.metric, value, bound: rule.max, direction: "max" });
    }
    if (rule.min !== undefined && value < rule.min) {
      violations.push({ metric: rule.metric, value, bound: rule.min, direction: "min" });
    }
  }
  return violations;
}

/** One metric compared between a recorded baseline and a current run. */
export interface ComparisonRow {
  metric: KnownMetric;
  direction: MetricDirection;
  baseline: number | null;
  current: number | null;
  /** Current minus baseline; null when either side is not applicable. */
  delta: number | null;
  status: "improved" | "regressed" | "unchanged" | "not-comparable";
}

/**
 * Compares a current summary against a recorded baseline.
 *
 * `tolerance` is a relative band around the baseline: for a "higher" metric a
 * regression needs current < baseline * (1 - tolerance); for "lower", current
 * > baseline * (1 + tolerance). A baseline of zero makes any movement a
 * change, because a relative band cannot be computed.
 */
export function compareSummaries(
  baseline: EvalSummary,
  current: EvalSummary,
  tolerance: number,
): ComparisonRow[] {
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    invalid(`Baseline tolerance must be a finite number >= 0, got ${tolerance}`);
  }
  const rows: ComparisonRow[] = [];
  for (const metric of KNOWN_METRICS) {
    const before = summaryMetric(baseline, metric);
    const after = summaryMetric(current, metric);
    const direction = METRIC_DIRECTIONS[metric];
    if (before === null || after === null) {
      const status =
        before === after
          ? "unchanged"
          : direction !== "neutral" && before !== null && after === null
            ? "regressed"
            : direction !== "neutral" && before === null && after !== null
              ? "improved"
              : "not-comparable";
      rows.push({
        metric,
        direction,
        baseline: before,
        current: after,
        delta: null,
        status,
      });
      continue;
    }
    const delta = after - before;
    if (delta === 0) {
      rows.push({ metric, direction, baseline: before, current: after, delta: 0, status: "unchanged" });
      continue;
    }
    if (direction === "neutral") {
      rows.push({ metric, direction, baseline: before, current: after, delta, status: "unchanged" });
      continue;
    }
    const improved =
      direction === "higher" ? after > before : after < before;
    let regressed = !improved;
    if (before !== 0) {
      const band = direction === "higher" ? before * (1 - tolerance) : before * (1 + tolerance);
      regressed = direction === "higher" ? after < band : after > band;
    }
    rows.push({
      metric,
      direction,
      baseline: before,
      current: after,
      delta,
      status: regressed ? "regressed" : improved ? "improved" : "unchanged",
    });
  }
  return rows;
}