import { describe, expect, it } from "vitest";
import { assayConfigSchema } from "../src/config/config.js";
import { REVIEW_PAYLOAD_EXAMPLE } from "../src/contracts/examples.js";
import type { ReviewPayload } from "../src/contracts/review.js";
import {
  ReviewTelemetry,
  type TelemetrySnapshot,
} from "../src/telemetry/collector.js";
import { createTelemetryForConfig } from "../src/telemetry/config.js";
import {
  createTelemetryPlugin,
  TELEMETRY_PLUGIN_ID,
  TELEMETRY_SINK_ID,
} from "../src/telemetry/plugin.js";
import {
  renderCompactSummary,
  renderJobSummary,
  renderPrometheus,
} from "../src/telemetry/render.js";

function payload(): ReviewPayload {
  const value = structuredClone(REVIEW_PAYLOAD_EXAMPLE) as ReviewPayload;
  value.findings[0]!.criterion = "correctness";
  value.findings[1]!.criterion = "tests";
  value.verifications[1]!.status = "unknown";
  value.reconciliation = {
    outcomes: [
      {
        threadIndex: 0,
        findingId: null,
        status: "duplicate",
        action: "keep",
        reason: "existing thread",
      },
    ],
  };
  return value;
}

function fixtureEvents(collector: ReviewTelemetry): void {
  collector.observeWorkflowEvent({
    type: "workflow.started",
    workflowID: "assay-find",
    runID: "run-1",
  });
  collector.observeWorkflowEvent({
    type: "parallel.started",
    workflowID: "assay-find",
    parallelID: "finders",
  });
  collector.observeWorkflowEvent({
    type: "parallel.completed",
    workflowID: "assay-find",
    parallelID: "finders",
    branches: 2,
    failed: 0,
  });
  collector.observeWorkflowEvent({
    type: "forEach.started",
    workflowID: "assay-find",
    forEachID: "verification",
  });
  collector.observeWorkflowEvent({
    type: "forEach.completed",
    workflowID: "assay-find",
    forEachID: "verification",
    items: 1,
    failed: 0,
  });
  collector.observeWorkflowEvent({
    type: "step.event",
    workflowID: "assay-find",
    stepID: "finder-1",
    event: {
      type: "run.completed",
      result: { usage: { model: { providerID: "test", modelID: "model" } } },
    },
  });
  collector.observeWorkflowEvent({
    type: "step.event",
    workflowID: "assay-find",
    stepID: "finder-2",
    event: {
      type: "run.completed",
      result: { usage: { model: { providerID: "unknown", modelID: "secret" } } },
    },
  });
  collector.observeWorkflowEvent({
    type: "workflow.completed",
    workflowID: "assay-find",
    result: {
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        cost: 0.01,
        turns: 2,
        attempts: 1,
        durationMs: 50,
        model: { providerID: "test", modelID: "model" },
        tools: {
          read: { started: 2, completed: 1, failed: 1 },
          grep: { started: 1, completed: 1, failed: 0 },
        },
      },
    },
  });
  collector.observeWorkflowEvent({
    type: "workflow.started",
    workflowID: "assay-summary",
    runID: "run-2",
  });
  collector.observeWorkflowEvent({
    type: "workflow.completed",
    workflowID: "assay-summary",
    result: {
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        cost: 0.001,
        turns: 1,
        attempts: 1,
      },
    },
  });
}

describe("review telemetry", () => {
  it("collects bounded metrics and spans from fixture workflow events", () => {
    const collector = new ReviewTelemetry({
      allowedCriteria: ["correctness"],
      allowedModels: ["test/model"],
    });
    fixtureEvents(collector);
    collector.recordSpan("prefetch", Date.now() - 2, "ok");
    collector.recordSpan("dedupe", Date.now() - 1, "ok");
    collector.recordSpan("submit", Date.now(), "ok");

    const snapshot = collector.snapshot(payload());
    expect(snapshot.metrics.verdict).toBe("request_changes");
    expect(snapshot.metrics.findings).toEqual({
      total: 2,
      blocking: 1,
      byCriterion: { correctness: 1, other: 1 },
      bySeverity: { blocker: 0, major: 1, minor: 1, nit: 0 },
    });
    expect(snapshot.metrics.verifications).toEqual({
      confirmed: 1,
      refuted: 0,
      unknown: 1,
      lowConfidence: 0,
      unverified: 1,
    });
    expect(snapshot.metrics.coverage).toEqual({
      finders: 2,
      filesReviewed: 2,
      filesSkipped: 0,
      notes: 1,
    });
    expect(snapshot.metrics.duplicates).toBe(1);
    expect(snapshot.metrics.suggestions).toBe(1);
    expect(snapshot.metrics.toolCalls).toEqual({ started: 3, completed: 2, failed: 1 });
    expect(snapshot.metrics.toolErrors).toBe(1);
    expect(snapshot.metrics.models).toEqual({ other: 1, "test/model": 1 });
    expect(snapshot.metrics.usage).toEqual({
      inputTokens: 110,
      outputTokens: 25,
      totalTokens: 135,
      costUsd: 0.011,
      costSource: "reported",
      turns: 3,
      attempts: 2,
    });
    expect(snapshot.spans.map((span) => span.name)).toEqual([
      "prefetch",
      "find",
      "verify",
      "dedupe",
      "summarize",
      "submit",
    ]);
    for (const span of snapshot.spans) {
      expect(span.durationMs).toBeGreaterThanOrEqual(0);
      expect(span.status).toBe("ok");
    }
  });

  it("deduplicates the same event delivered through workflow streaming and a sink", () => {
    const collector = new ReviewTelemetry({ allowedModels: ["test/model"] });
    const completed = {
      type: "workflow.completed",
      workflowID: "assay-summary",
      result: {
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10, cost: 0, turns: 1 },
      },
    };
    collector.observeWorkflowEvent(completed);
    collector.observeSinkEvent({ scope: "workflow", event: completed });
    expect(collector.snapshot(payload()).metrics.usage.totalTokens).toBe(10);
  });

  it("renders Prometheus metrics with bounded labels and no payload text", () => {
    const collector = new ReviewTelemetry({
      allowedCriteria: ["correctness"],
      allowedModels: ["test/model"],
    });
    fixtureEvents(collector);
    collector.recordFailure("POLICY_INVALID");
    const review = payload();
    const snapshot = collector.snapshot(review);
    const metrics = renderPrometheus(snapshot);

    expect(metrics).toContain('assay_review_info{verdict="request_changes"} 1');
    expect(metrics).toContain("assay_review_findings_total 2");
    expect(metrics).toContain(
      'assay_review_findings_by_criterion_total{criterion="correctness"} 1',
    );
    expect(metrics).toContain('assay_review_findings_by_criterion_total{criterion="other"} 1');
    expect(metrics).not.toContain('assay_review_verifications_total{status="unverified"}');
    expect(metrics).toContain('assay_review_verifications_total{status="unknown"} 1');
    expect(metrics).toContain('assay_review_runs_total{model="test/model"} 1');
    expect(metrics).toContain('assay_review_runs_total{model="other"} 1');
    expect(metrics).toContain('assay_review_failures_total{code="POLICY_INVALID"} 1');
    expect(metrics).toContain('assay_review_span_duration_ms{span="find"');
    expect(metrics).not.toContain(review.findings[0]!.title);
    expect(metrics).not.toContain(review.findings[0]!.body);
    expect(metrics).not.toContain(review.summary.overview);
  });

  it("renders compact and job summaries from the same payload", () => {
    const collector = new ReviewTelemetry({ allowedCriteria: ["correctness"] });
    fixtureEvents(collector);
    const review = payload();
    const snapshot: TelemetrySnapshot = collector.snapshot(review);
    const compact = renderCompactSummary(snapshot);
    expect(compact).toContain("review request_changes:");
    expect(compact).toContain("2 finding(s) (1 blocking)");
    expect(compact).toContain("1 unverified");

    const job = renderJobSummary(review, snapshot);
    expect(job).toContain("## Assay review: request_changes");
    expect(job).toContain(review.summary.overview);
    expect(job).toContain("- **Findings:** 2 (1 blocking)");
    expect(job).toContain("- **Verification:** 1 confirmed, 0 refuted, 1 unverified");
  });

  it("exposes a policy gate verdict change in metrics and the job summary", () => {
    const review = payload();
    review.summary.verdict = "comment";
    review.summary.blockingFindingIds = [];
    review.summary.policy = {
      verdict: "comment",
      rule: "comment",
      ungatedVerdict: "approve",
      hostVerdict: "approve",
    };
    const collector = new ReviewTelemetry({ allowedCriteria: ["correctness"] });
    const snapshot = collector.snapshot(review);
    expect(snapshot.metrics.policy).toEqual({
      verdict: "comment",
      rule: "comment",
      ungatedVerdict: "approve",
      hostVerdict: "approve",
    });
    const metrics = renderPrometheus(snapshot);
    expect(metrics).toContain(
      'assay_review_policy_gate{host_verdict="approve",rule="comment",ungated_verdict="approve",verdict="comment"} 1',
    );
    expect(metrics).toContain('assay_review_info{verdict="comment"} 1');
    const job = renderJobSummary(review, snapshot);
    expect(job).toContain(
      "## Assay review: comment (policy gate; would have been: approve)",
    );

    const weakening = payload();
    weakening.summary.verdict = "approve";
    weakening.summary.blockingFindingIds = [];
    weakening.summary.policy = {
      verdict: "approve",
      rule: "approve",
      ungatedVerdict: "comment",
      hostVerdict: "comment",
    };
    const weakeningSnapshot = new ReviewTelemetry({ allowedCriteria: ["correctness"] }).snapshot(
      weakening,
    );
    expect(renderPrometheus(weakeningSnapshot)).toContain(
      'assay_review_policy_gate{host_verdict="comment",rule="approve",ungated_verdict="comment",verdict="approve"} 1',
    );
    expect(renderJobSummary(weakening, weakeningSnapshot)).toContain(
      "## Assay review: approve (policy gate; would have been: comment)",
    );

    const clampOnly = payload();
    clampOnly.summary.verdict = "comment";
    clampOnly.summary.blockingFindingIds = [];
    clampOnly.summary.policy = {
      verdict: "comment",
      ungatedVerdict: "comment",
      hostVerdict: "approve",
    };
    const clampSnapshot = new ReviewTelemetry({ allowedCriteria: ["correctness"] }).snapshot(
      clampOnly,
    );
    expect(clampSnapshot.metrics.policy).toEqual({
      verdict: "comment",
      ungatedVerdict: "comment",
      hostVerdict: "approve",
    });
    expect(renderPrometheus(clampSnapshot)).toContain(
      'assay_review_policy_gate{host_verdict="approve",rule="none",ungated_verdict="comment",verdict="comment"} 1',
    );
    expect(renderJobSummary(clampOnly, clampSnapshot)).toContain(
      "## Assay review: comment (policy clamp; would have been: approve)",
    );

    const gated = payload();
    const plainSnapshot = new ReviewTelemetry({ allowedCriteria: ["correctness"] }).snapshot(gated);
    expect(plainSnapshot.metrics.policy).toBeUndefined();
    expect(renderPrometheus(plainSnapshot)).not.toContain("assay_review_policy_gate");
    expect(renderJobSummary(gated, plainSnapshot)).not.toContain("would have been");
  });

  it("reports low-confidence confirmations separately in metrics and summaries", () => {
    const review = payload();
    review.verifications[1]!.status = "low_confidence";
    const collector = new ReviewTelemetry({ allowedCriteria: ["correctness"] });
    const snapshot = collector.snapshot(review);
    expect(snapshot.metrics.verifications).toEqual({
      confirmed: 1,
      refuted: 0,
      unknown: 0,
      lowConfidence: 1,
      unverified: 0,
    });
    const metrics = renderPrometheus(snapshot);
    expect(metrics).toContain('assay_review_verifications_total{status="low_confidence"} 1');
    expect(metrics).toContain('assay_review_verifications_total{status="unknown"} 0');
    expect(metrics).toContain("assay_review_unverified_total 0");
    const compact = renderCompactSummary(snapshot);
    expect(compact).toContain("1 low-confidence");
    const job = renderJobSummary(review, snapshot);
    expect(job).toContain("1 low-confidence");
  });

  it("wraps the collector as a Foundry event-sink plugin and isolates sink failures", () => {
    const collector = new ReviewTelemetry({ allowedModels: ["test/model"] });
    const plugin = createTelemetryPlugin(collector);
    expect(plugin.id).toBe(TELEMETRY_PLUGIN_ID);
    const sink = plugin.sinks?.[0];
    expect(sink?.id).toBe(TELEMETRY_SINK_ID);

    sink?.onEvent({
      scope: "workflow",
      event: { type: "workflow.started", workflowID: "assay-summary" },
    } as never);
    sink?.onEvent({
      scope: "workflow",
      event: {
        type: "workflow.completed",
        workflowID: "assay-summary",
        result: { usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10, cost: 0, turns: 1 } },
      },
    } as never);
    const snapshot = collector.snapshot(payload());
    expect(snapshot.spans.map((span) => span.name)).toContain("summarize");
    expect(snapshot.metrics.usage.totalTokens).toBe(10);

    const broken = {
      observeSinkEvent() {
        throw new Error("sink exploded");
      },
    } as unknown as ReviewTelemetry;
    const brokenPlugin = createTelemetryPlugin(broken);
    expect(() =>
      brokenPlugin.sinks?.[0]?.onEvent({
        scope: "workflow",
        event: { type: "workflow.started", workflowID: "assay-summary" },
      } as never),
    ).not.toThrow();
  });

  it("bounds labels from configured criteria and model chains", () => {
    const settings = assayConfigSchema.parse({
      version: 1,
      model: { provider: "test", model: "base" },
      review: {
        criteria: ["correctness"],
        modelChains: { find: [{ provider: "test", model: "base" }] },
      },
    });
    const collector = createTelemetryForConfig(settings);
    collector.observeSinkEvent({
      scope: "run",
      event: {
        type: "run.completed",
        result: { usage: { model: { providerID: "test", modelID: "base" } } },
      },
    });
    const review = payload();
    review.findings[1]!.criterion = "unlisted-criterion";
    const snapshot = collector.snapshot(review);
    expect(snapshot.metrics.findings.byCriterion).toEqual({
      correctness: 1,
      other: 1,
    });
    expect(snapshot.metrics.models).toEqual({ "test/base": 1 });
  });

  it("maps runtime model ids without a variant to the configured variant label", () => {
    const settings = assayConfigSchema.parse({
      version: 1,
      model: { provider: "google-vertex", model: "claude-sonnet-5-5", variant: "default" },
      modelMetadata: {
        "google-vertex": [{ id: "claude-sonnet-5-5", variants: ["default"] }],
      },
      review: { level: "quick", finders: 1 },
    });
    const collector = createTelemetryForConfig(settings);
    collector.observeSinkEvent({
      scope: "run",
      event: {
        type: "run.completed",
        result: { usage: { model: { providerID: "google-vertex", modelID: "claude-sonnet-5-5" } } },
      },
    });
    const snapshot = collector.snapshot(payload());
    expect(snapshot.metrics.models).toEqual({
      "google-vertex/claude-sonnet-5-5@default": 1,
    });
  });

  it("keeps the base model label when a runtime event reports the default variant", () => {
    const collector = new ReviewTelemetry({
      allowedModels: ["google-vertex/claude-sonnet-5-5"],
    });
    collector.observeSinkEvent({
      scope: "run",
      event: {
        type: "run.completed",
        result: {
          usage: {
            model: {
              providerID: "google-vertex",
              modelID: "claude-sonnet-5-5",
              variant: "default",
            },
          },
        },
      },
    });
    expect(collector.snapshot(payload()).metrics.models).toEqual({
      "google-vertex/claude-sonnet-5-5": 1,
    });
  });

  it("prefers an explicit default variant over the single-variant heuristic", () => {
    const collector = new ReviewTelemetry({
      allowedModels: ["p/m@default", "p/m@high"],
    });
    collector.observeSinkEvent({
      scope: "run",
      event: {
        type: "run.completed",
        result: { usage: { model: { providerID: "p", modelID: "m", variant: "default" } } },
      },
    });
    collector.observeSinkEvent({
      scope: "run",
      event: {
        type: "run.completed",
        result: { usage: { model: { providerID: "p", modelID: "m" } } },
      },
    });
    expect(collector.snapshot(payload()).metrics.models).toEqual({
      "p/m@default": 2,
    });
  });

  it("attributes the model that ran each stage from run usage", () => {
    const settings = assayConfigSchema.parse({
      version: 1,
      modelPreset: "anthropic/balanced",
    });
    const collector = createTelemetryForConfig(settings);
    collector.observeWorkflowEvent({
      type: "step.event",
      workflowID: "assay-find",
      stepID: "finder-1",
      event: {
        type: "run.completed",
        result: { usage: { model: { providerID: "anthropic", modelID: "claude-opus-5-5" } } },
      },
    });
    collector.observeWorkflowEvent({
      type: "step.event",
      workflowID: "assay-find",
      stepID: "verifier",
      event: {
        type: "run.completed",
        result: { usage: { model: { providerID: "anthropic", modelID: "claude-sonnet-5-5" } } },
      },
    });
    collector.observeWorkflowEvent({
      type: "step.event",
      workflowID: "assay-suggest",
      stepID: "suggester",
      event: {
        type: "run.completed",
        result: { usage: { model: { providerID: "anthropic", modelID: "claude-sonnet-5-5" } } },
      },
    });
    collector.observeWorkflowEvent({
      type: "step.event",
      workflowID: "assay-summary",
      stepID: "summarize",
      event: {
        type: "run.completed",
        result: { usage: { model: { providerID: "anthropic", modelID: "claude-haiku-5-5" } } },
      },
    });
    const snapshot = collector.snapshot(payload());
    expect(snapshot.metrics.modelsByStage).toEqual({
      find: { "anthropic/claude-opus-5-5": 1 },
      verify: { "anthropic/claude-sonnet-5-5": 2 },
      summarize: { "anthropic/claude-haiku-5-5": 1 },
    });
  });

  it("shows per-stage models and fallbacks in the job summary", () => {
    const settings = assayConfigSchema.parse({
      version: 1,
      modelPreset: "anthropic/balanced",
    });
    const collector = createTelemetryForConfig(settings);
    collector.observeWorkflowEvent({
      type: "step.event",
      workflowID: "assay-find",
      stepID: "finder-1",
      event: {
        type: "run.completed",
        result: { usage: { model: { providerID: "anthropic", modelID: "claude-sonnet-5-5" } } },
      },
    });
    const review = payload();
    const snapshot = collector.snapshot(review);
    const job = renderJobSummary(review, snapshot, {
      modelsByStage: {
        find: ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5"],
        verify: ["anthropic/claude-sonnet-5-5"],
        summarize: ["anthropic/claude-haiku-5-5"],
      },
    });
    expect(job).toContain(
      "- **Models:** find=anthropic/claude-sonnet-5-5, verify=anthropic/claude-sonnet-5-5, summarize=anthropic/claude-haiku-5-5",
    );
  });

  it("records bounded brokered tool audit entries with attribution", () => {
    const collector = new ReviewTelemetry();
    collector.recordToolAudit({
      tool: "github_api",
      runID: "run-1",
      sessionID: "ses-1",
      agentID: "assay-finder",
      callID: "call-1",
      method: "GET",
      path: "/repos/acme/app/pulls/1",
      status: 200,
      durationMs: 12.8,
      requestBytes: 0,
      responseBytes: 42,
      policy: "allow",
      error: undefined,
      url: "x".repeat(5_000),
    });
    collector.recordToolAudit({
      tool: "http_get",
      runID: "run-1",
      sessionID: "ses-1",
      agentID: "assay-verifier",
      callID: "call-2",
      method: "GET",
      host: "docs.example.com",
      durationMs: 5,
      authorized: false,
      policy: "deny",
      error: "policy denied",
      redirects: 1,
    });
    collector.recordToolAudit({
      tool: "",
      runID: "run-1",
      sessionID: "ses-1",
      agentID: "agent",
      callID: "call",
      method: "GET",
      durationMs: 1,
    });
    const audits = collector.snapshot(payload()).toolAudits;
    expect(audits).toEqual([
      expect.objectContaining({
        tool: "github_api",
        runID: "run-1",
        agentID: "assay-finder",
        callID: "call-1",
        method: "GET",
        path: "/repos/acme/app/pulls/1",
        status: 200,
        responseBytes: 42,
        policy: "allow",
      }),
      expect.objectContaining({
        tool: "http_get",
        agentID: "assay-verifier",
        host: "docs.example.com",
        authorized: false,
        policy: "deny",
        error: "policy denied",
        redirects: 1,
      }),
    ]);
    expect(audits?.[0]?.url?.length).toBe(2_048);
    expect(audits?.[1]).not.toHaveProperty("status");
  });
});
