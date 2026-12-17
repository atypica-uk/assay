import { describe, expect, it } from "vitest";
import { assayConfigSchema } from "../src/config/config.js";
import { REVIEW_PAYLOAD_EXAMPLE } from "../src/contracts/examples.js";
import type { ReviewPayload } from "../src/contracts/review.js";
import { planSubmission } from "../src/github/submit.js";
import { ReviewTelemetry } from "../src/telemetry/collector.js";
import {
  formatUsageCost,
  renderCompactSummary,
  renderJobSummary,
  renderPrometheus,
} from "../src/telemetry/render.js";

function payload(): ReviewPayload {
  return structuredClone(REVIEW_PAYLOAD_EXAMPLE) as ReviewPayload;
}

function workflowUsage(usage: Record<string, unknown>): ReviewTelemetry {
  const collector = new ReviewTelemetry();
  collector.observeWorkflowEvent({
    type: "workflow.completed",
    workflowID: "assay-find",
    result: { usage },
  });
  return collector;
}

describe("unknown cost reporting", () => {
  it("marks tokens without a reported cost as unknown instead of zero", () => {
    const collector = workflowUsage({
      inputTokens: 150_000,
      outputTokens: 4_418,
      totalTokens: 154_418,
      cost: 0,
      turns: 19,
      model: { providerID: "vertex", modelID: "claude-sonnet-5-5" },
    });
    const usage = collector.snapshot(payload()).metrics.usage;
    expect(usage).toMatchObject({ costUsd: 0, costSource: "unknown", totalTokens: 154_418 });
    expect(collector.usageSnapshot().costSource).toBe("unknown");
  });

  it("keeps reported cost and reports none without token usage", () => {
    const reported = workflowUsage({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cost: 0.42,
    }).snapshot(payload()).metrics.usage;
    expect(reported).toMatchObject({ costUsd: 0.42, costSource: "reported" });

    const none = new ReviewTelemetry().snapshot(payload()).metrics.usage;
    expect(none).toMatchObject({ costUsd: 0, costSource: "none" });
  });

  it("renders unknown cost in the log line, job summary, metrics and review body", () => {
    const collector = workflowUsage({
      inputTokens: 1_000,
      outputTokens: 500,
      totalTokens: 1_500,
      cost: 0,
      turns: 2,
      model: { providerID: "vertex", modelID: "claude-sonnet-5-5" },
    });
    const review = payload();
    const snapshot = collector.snapshot(review);
    const compact = renderCompactSummary(snapshot);
    expect(compact).toContain("1500 tokens, cost unknown (runtime reported no cost)");
    expect(compact).not.toContain("$0.0000");
    const job = renderJobSummary(review, snapshot);
    expect(job).toContain("1500 tokens, cost unknown (runtime reported no cost)");
    expect(job).not.toContain("$0.0000");
    const metrics = renderPrometheus(snapshot);
    expect(metrics).not.toContain("assay_review_cost_usd_total");
    expect(metrics).toContain("assay_review_cost_unknown 1");

    const plan = planSubmission(
      review,
      assayConfigSchema.parse({
        version: 1,
        model: { provider: "vertex", model: "claude-sonnet-5-5" },
        submit: { display: { cost: true } },
      }),
      undefined,
      { costUsd: 0, costSource: "unknown" },
    );
    expect(plan.body).toContain("- **Cost:** unknown (runtime reported no cost)");
    expect(plan.body).not.toContain("$0.0000");

    const reported = workflowUsage({
      inputTokens: 1_000,
      outputTokens: 500,
      totalTokens: 1_500,
      cost: 0.25,
    }).snapshot(review);
    expect(formatUsageCost(reported.metrics.usage)).toBe("$0.2500");
    expect(renderPrometheus(reported)).toContain("assay_review_cost_usd_total 0.25");
    expect(renderPrometheus(reported)).not.toContain("assay_review_cost_unknown");
  });
});
