import { describe, expect, it } from "vitest";
import { assayConfigSchema } from "../src/config/config.js";
import { REVIEW_PAYLOAD_EXAMPLE } from "../src/contracts/examples.js";
import type { ReviewPayload } from "../src/contracts/review.js";
import { planSubmission } from "../src/github/submit.js";
import { ReviewTelemetry } from "../src/telemetry/collector.js";
import { createTelemetryForConfig } from "../src/telemetry/config.js";
import {
  BUILTIN_PRICING,
  estimateTokenCost,
  pricingForModel,
} from "../src/telemetry/pricing.js";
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

const vertexModel = { providerID: "vertex", modelID: "claude-sonnet-5-5" };
const vertexOpus = { providerID: "vertex", modelID: "claude-opus-5-5" };
const vertexHaiku = { providerID: "vertex", modelID: "claude-haiku-5-5" };

describe("cost estimation", () => {
  it("prices Anthropic models from the built-in table including cache tokens", () => {
    expect(pricingForModel("claude-sonnet-5-5")).toEqual(BUILTIN_PRICING["claude-sonnet-5-5"]);
    expect(pricingForModel("claude-sonnet-5-5@default")).toEqual(
      BUILTIN_PRICING["claude-sonnet-5-5"],
    );
    expect(pricingForModel("mystery")).toBeUndefined();

    const cost = estimateTokenCost(BUILTIN_PRICING["claude-sonnet-5-5"]!, {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    });
    expect(cost).toBeCloseTo(2 + 10 + 0.1 + 2.5, 10);
    expect(estimateTokenCost({ input: 3, output: 15 }, {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })).toBeCloseTo(3, 10);
  });

  it("estimates cost from tokens when the runtime reports zero cost on Vertex", () => {
    const collector = new ReviewTelemetry();
    collector.observeWorkflowEvent({
      type: "workflow.completed",
      workflowID: "assay-find",
      result: {
        usage: {
          inputTokens: 100_000,
          outputTokens: 10_000,
          cacheReadTokens: 20_000,
          cacheWriteTokens: 5_000,
          totalTokens: 135_000,
          cost: 0,
          turns: 5,
          attempts: 5,
          model: vertexModel,
        },
      },
    });
    collector.observeWorkflowEvent({
      type: "workflow.completed",
      workflowID: "assay-summary",
      result: {
        usage: {
          inputTokens: 1_000,
          outputTokens: 500,
          totalTokens: 1_500,
          cost: 0,
          model: vertexHaiku,
        },
      },
    });
    const usage = collector.snapshot(payload()).metrics.usage;
    const sonnet =
      (100_000 * 2 + 10_000 * 10 + 20_000 * 0.1 + 5_000 * 2.5) / 1_000_000;
    const haiku = (1_000 * 0.1 + 500 * 0.5) / 1_000_000;
    expect(usage.costSource).toBe("estimated");
    expect(usage.costUsd).toBeCloseTo(sonnet + haiku, 10);
    expect(usage.costUsd).toBeGreaterThan(0);
  });

  it("reports unknown cost with the unpriced models when no price is known", () => {
    const collector = workflowUsage({
      inputTokens: 1_000,
      outputTokens: 500,
      totalTokens: 1_500,
      cost: 0,
      model: { providerID: "vertex", modelID: "gemini-9-unknown" },
    });
    const usage = collector.snapshot(payload()).metrics.usage;
    expect(usage.costSource).toBe("unknown");
    expect(usage.costUsd).toBe(0);
    expect(usage.unpricedModels).toEqual(["vertex/gemini-9-unknown"]);
  });

  it("prefers a runtime-reported non-zero cost", () => {
    const collector = workflowUsage({
      inputTokens: 1_000,
      outputTokens: 500,
      totalTokens: 1_500,
      cost: 0.42,
      model: vertexModel,
    });
    const usage = collector.snapshot(payload()).metrics.usage;
    expect(usage).toMatchObject({ costSource: "reported", costUsd: 0.42 });
    expect(usage.unpricedModels).toBeUndefined();
  });

  it("uses configured modelMetadata pricing overrides and the configured fallback model", () => {
    const config = assayConfigSchema.parse({
      version: 1,
      model: { provider: "vertex", model: "custom-model" },
      runtime: { mode: "isolated", vertex: {} },
      modelMetadata: {
        vertex: [{ id: "custom-model", pricing: { input: 1, output: 2 } }],
      },
    });
    const collector = createTelemetryForConfig(config);
    collector.observeWorkflowEvent({
      type: "workflow.completed",
      workflowID: "assay-summary",
      result: {
        usage: {
          inputTokens: 1_000_000,
          outputTokens: 500_000,
          totalTokens: 1_500_000,
          cost: 0,
        },
      },
    });
    const usage = collector.snapshot(payload()).metrics.usage;
    expect(usage.costSource).toBe("estimated");
    expect(usage.costUsd).toBeCloseTo(2, 10);

    const preset = assayConfigSchema.parse({
      version: 1,
      modelPreset: "anthropic/balanced",
      runtime: { mode: "isolated", vertex: {} },
    });
    const unpriced = createTelemetryForConfig(preset);
    unpriced.observeWorkflowEvent({
      type: "workflow.completed",
      workflowID: "assay-find",
      result: {
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          cost: 0,
          model: vertexOpus,
        },
      },
    });
    const presetUsage = unpriced.snapshot(payload()).metrics.usage;
    expect(presetUsage.costSource).toBe("estimated");
    expect(presetUsage.costUsd).toBeCloseTo((10 * 4 + 5 * 20) / 1_000_000, 12);
  });

  it("renders unknown cost in the log line, job summary, metrics and review body", () => {
    const collector = workflowUsage({
      inputTokens: 1_000,
      outputTokens: 500,
      totalTokens: 1_500,
      cost: 0,
      turns: 2,
      model: { providerID: "vertex", modelID: "gemini-9-unknown" },
    });
    const review = payload();
    const snapshot = collector.snapshot(review);
    const compact = renderCompactSummary(snapshot);
    expect(compact).toContain("1500 tokens, cost unknown (no pricing for vertex/gemini-9-unknown)");
    expect(compact).not.toContain("$0.0000");
    const job = renderJobSummary(review, snapshot);
    expect(job).toContain("cost unknown (no pricing for vertex/gemini-9-unknown)");
    expect(job).not.toContain("$0.0000");
    const metrics = renderPrometheus(snapshot);
    expect(metrics).not.toContain("assay_review_cost_usd_total");
    expect(metrics).toContain("assay_review_cost_unknown 1");

    const plan = planSubmission(
      review,
      assayConfigSchema.parse({
        version: 1,
        model: { provider: "vertex", model: "gemini-9-unknown" },
        submit: { display: { cost: true } },
      }),
      undefined,
      {
        costUsd: 0,
        costSource: "unknown",
        unpricedModels: ["vertex/gemini-9-unknown"],
      },
    );
    expect(plan.body).toContain("- **Cost:** unknown (no pricing for vertex/gemini-9-unknown)");
    expect(plan.body).not.toContain("$0.0000");

    const estimated = workflowUsage({
      inputTokens: 1_000_000,
      outputTokens: 0,
      totalTokens: 1_000_000,
      cost: 0,
      model: vertexModel,
    });
    const estSnapshot = estimated.snapshot(review);
    expect(formatUsageCost(estSnapshot.metrics.usage)).toBe("$2.0000");
    expect(renderPrometheus(estSnapshot)).toContain("assay_review_cost_usd_total 2");
    expect(renderPrometheus(estSnapshot)).not.toContain("assay_review_cost_unknown");
  });
});
