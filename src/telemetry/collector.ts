import type { ReviewPayload, ReviewVerdict } from "../contracts/review.js";
import {
  estimateTokenCost,
  pricingForModel,
  type TokenPricing,
} from "./pricing.js";

interface ModelTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

/** Fixed span names emitted for one review run. */
export const TELEMETRY_SPAN_NAMES = [
  "prefetch",
  "find",
  "verify",
  "dedupe",
  "suggestions",
  "summarize",
  "submit",
] as const;
export type TelemetrySpanName = (typeof TELEMETRY_SPAN_NAMES)[number];

export interface TelemetrySpan {
  name: TelemetrySpanName;
  durationMs: number;
  status: string;
}

/** How `usage.costUsd` was obtained. */
export type CostSource = "reported" | "estimated" | "unknown" | "none";

export interface TelemetryUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Reported or estimated cost in USD; 0 when `costSource` is unknown or none. */
  costUsd: number;
  costSource: CostSource;
  /** Model labels that used tokens but had no known pricing (unknown cost). */
  unpricedModels?: string[];
  turns: number;
  attempts: number;
}

/** Stage keys used for per-stage model attribution. */
export const REVIEW_MODEL_STAGES = ["find", "verify", "summarize"] as const;
export type ReviewModelStage = (typeof REVIEW_MODEL_STAGES)[number];

export interface ReviewMetrics {
  verdict: ReviewVerdict;
  /** Present when a policy gate rule or safety clamp changed the verdict. */
  policy?: {
    verdict: ReviewVerdict;
    rule?: ReviewVerdict;
    ungatedVerdict: ReviewVerdict;
    hostVerdict: ReviewVerdict;
  };
  findings: {
    total: number;
    blocking: number;
    byCriterion: Record<string, number>;
    bySeverity: Record<string, number>;
  };
  verifications: {
    confirmed: number;
    refuted: number;
    unknown: number;
    lowConfidence: number;
    unverified: number;
  };
  coverage: {
    finders: number;
    filesReviewed: number;
    filesSkipped: number;
    notes: number;
  };
  duplicates: number;
  suggestions: number;
  toolCalls: { started: number; completed: number; failed: number };
  toolErrors: number;
  models: Record<string, number>;
  modelsByStage: Record<ReviewModelStage, Record<string, number>>;
  usage: TelemetryUsage;
  failureCode?: string;
}

/** One bounded host-side brokered tool audit record; never token or bodies. */
export interface BrokeredToolAudit {
  tool: string;
  runID: string;
  sessionID: string;
  agentID: string;
  callID: string;
  method: string;
  path?: string;
  url?: string;
  host?: string;
  status?: number;
  durationMs: number;
  requestBytes?: number;
  responseBytes?: number;
  redirects?: number;
  operation?: string;
  authorized?: boolean;
  policy?: "allow" | "deny" | "error";
  error?: string;
}

export interface TelemetrySnapshot {
  metrics: ReviewMetrics;
  spans: TelemetrySpan[];
  toolAudits?: BrokeredToolAudit[];
}

export interface TelemetryOptions {
  allowedCriteria?: readonly string[];
  allowedModels?: readonly string[];
  /** Per-model token pricing for estimating cost when the runtime reports none. */
  pricing?: Readonly<Record<string, TokenPricing>>;
  /** Model label used when a usage record carries no model attribution. */
  fallbackModel?: string;
}

const FAILURE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,119}$/;

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function integer(value: unknown): number {
  return Math.floor(finite(value));
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function normalizeLabel(
  value: string | undefined,
  allowed: ReadonlySet<string> | undefined,
  pattern: RegExp,
): string {
  if (value === undefined) return "other";
  if (allowed !== undefined && !allowed.has(value)) return "other";
  return pattern.test(value) ? value : "other";
}

/** Collects bounded metrics and fixed-name spans from events and the final payload. */
export class ReviewTelemetry {
  readonly #allowedCriteria: ReadonlySet<string>;
  readonly #allowedModels: ReadonlySet<string>;
  readonly #pricing: Readonly<Record<string, TokenPricing>> | undefined;
  readonly #fallbackModel: string | undefined;
  readonly #tokensByModel = new Map<string, ModelTokens>();
  #reportedCostUsd = 0;
  readonly #seen = new WeakSet<object>();
  readonly #openSpans = new Map<string, number>();
  readonly #spans = new Map<TelemetrySpanName, TelemetrySpan>();
  readonly #completedWorkflows = new Set<string>();
  readonly #runModels = new Map<string, number>();
  readonly #usageModels = new Map<string, number>();
  readonly #stageModels: Record<ReviewModelStage, Map<string, number>> = {
    find: new Map(),
    verify: new Map(),
    summarize: new Map(),
  };
  #usage: TelemetryUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    costSource: "none",
    turns: 0,
    attempts: 0,
  };
  #toolCalls = { started: 0, completed: 0, failed: 0 };
  #failureCode: string | undefined;
  readonly #toolAudits: BrokeredToolAudit[] = [];

  constructor(options: TelemetryOptions = {}) {
    this.#allowedCriteria = new Set(options.allowedCriteria ?? []);
    this.#allowedModels = new Set(options.allowedModels ?? []);
    this.#pricing = options.pricing;
    this.#fallbackModel = options.fallbackModel;
  }

  /** Records the start time of a fixed-name span. */
  startSpan(name: TelemetrySpanName): void {
    try {
      this.#openSpans.set(name, Date.now());
    } catch {
      // Telemetry must never affect the review.
    }
  }

  /** Ends an open span; missing start times are ignored. */
  endSpan(name: TelemetrySpanName, status = "ok"): void {
    try {
      const started = this.#openSpans.get(name);
      if (started === undefined) return;
      this.#openSpans.delete(name);
      this.#spans.set(name, {
        name,
        durationMs: Math.max(0, Date.now() - started),
        status: normalizeLabel(status, undefined, /^[a-z][a-z0-9_-]{0,31}$/),
      });
    } catch {
      // Telemetry must never affect the review.
    }
  }

  /** Records a completed span from a start timestamp. */
  recordSpan(name: TelemetrySpanName, startedAt: number, status = "ok"): void {
    try {
      this.#spans.set(name, {
        name,
        durationMs: Math.max(0, Date.now() - startedAt),
        status: normalizeLabel(status, undefined, /^[a-z][a-z0-9_-]{0,31}$/),
      });
    } catch {
      // Telemetry must never affect the review.
    }
  }

  /** Records a terminal failure code; only bounded upper-case codes are kept. */
  recordFailure(code: string): void {
    try {
      this.#failureCode = FAILURE_CODE_PATTERN.test(code) ? code : "other";
    } catch {
      // Telemetry must never affect the review.
    }
  }

  /** Records a bounded host-side brokered tool audit entry. */
  recordToolAudit(entry: BrokeredToolAudit): void {
    try {
      if (this.#toolAudits.length >= 500) return;
      const required = [
        entry.tool,
        entry.runID,
        entry.sessionID,
        entry.agentID,
        entry.callID,
        entry.method,
      ];
      if (required.some((value) => typeof value !== "string" || value.trim() === "")) return;
      const optionalText = (value: unknown, max: number): string | undefined =>
        typeof value === "string" && value !== "" ? value.slice(0, max) : undefined;
      const optionalNumber = (value: unknown): number | undefined =>
        typeof value === "number" && Number.isFinite(value) && value >= 0
          ? value
          : undefined;
      const optionalInteger = (value: unknown): number | undefined => {
        const number = optionalNumber(value);
        return number === undefined ? undefined : Math.floor(number);
      };
      const optionalBoolean = (value: unknown): boolean | undefined =>
        typeof value === "boolean" ? value : undefined;
      const policy =
        entry.policy === "allow" || entry.policy === "deny" || entry.policy === "error"
          ? entry.policy
          : undefined;
      const path = optionalText(entry.path, 2_048);
      const url = optionalText(entry.url, 2_048);
      const host = optionalText(entry.host, 253);
      const status = optionalInteger(entry.status);
      const requestBytes = optionalInteger(entry.requestBytes);
      const responseBytes = optionalInteger(entry.responseBytes);
      const redirects = optionalInteger(entry.redirects);
      const operation = optionalText(entry.operation, 64);
      const authorized = optionalBoolean(entry.authorized);
      const error = optionalText(entry.error, 200);
      this.#toolAudits.push({
        tool: entry.tool.slice(0, 64),
        runID: entry.runID.slice(0, 128),
        sessionID: entry.sessionID.slice(0, 128),
        agentID: entry.agentID.slice(0, 64),
        callID: entry.callID.slice(0, 128),
        method: entry.method.slice(0, 16),
        durationMs: Math.max(0, optionalNumber(entry.durationMs) ?? 0),
        ...(path === undefined ? {} : { path }),
        ...(url === undefined ? {} : { url }),
        ...(host === undefined ? {} : { host }),
        ...(status === undefined ? {} : { status }),
        ...(requestBytes === undefined ? {} : { requestBytes }),
        ...(responseBytes === undefined ? {} : { responseBytes }),
        ...(redirects === undefined ? {} : { redirects }),
        ...(operation === undefined ? {} : { operation }),
        ...(authorized === undefined ? {} : { authorized }),
        ...(policy === undefined ? {} : { policy }),
        ...(error === undefined ? {} : { error }),
      });
    } catch {
      // Telemetry must never affect the review.
    }
  }

  #see(value: unknown): boolean {
    if (typeof value !== "object" || value === null) return false;
    if (this.#seen.has(value)) return true;
    this.#seen.add(value);
    return false;
  }

  #modelLabel(raw: unknown): string | undefined {
    const model = record(raw);
    if (model === undefined) return undefined;
    const provider = text(model.providerID);
    const id = text(model.modelID);
    if (provider === undefined || id === undefined) return undefined;
    const variant = text(model.variant);
    const base = `${provider}/${id}`;
    const label = variant === undefined ? base : `${base}@${variant}`;
    if (this.#allowedModels.size === 0) {
      return normalizeLabel(label, undefined, MODEL_PATTERN);
    }
    if (this.#allowedModels.has(label)) {
      return normalizeLabel(label, this.#allowedModels, MODEL_PATTERN);
    }
    if (variant === undefined || variant === "default") {
      if (this.#allowedModels.has(base)) {
        return normalizeLabel(base, this.#allowedModels, MODEL_PATTERN);
      }
      const defaultLabel = `${base}@default`;
      if (this.#allowedModels.has(defaultLabel)) {
        return normalizeLabel(defaultLabel, this.#allowedModels, MODEL_PATTERN);
      }
      const matches = [...this.#allowedModels].filter((allowed) =>
        allowed.startsWith(`${base}@`),
      );
      if (matches.length === 1) {
        return normalizeLabel(matches[0], this.#allowedModels, MODEL_PATTERN);
      }
    }
    return "other";
  }

  #addModel(raw: unknown): void {
    const label = this.#modelLabel(raw);
    if (label === undefined) return;
    this.#runModels.set(label, (this.#runModels.get(label) ?? 0) + 1);
  }

  #addStageModel(stage: ReviewModelStage, raw: unknown): void {
    const label = this.#modelLabel(raw);
    if (label === undefined) return;
    const counts = this.#stageModels[stage];
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  /** Maps Foundry workflow/step ids (see foundry/workflow.ts) to review stages. */
  #stageForStep(workflowID: string | undefined, stepID: string | undefined): ReviewModelStage | undefined {
    if (workflowID === "assay-summary") return "summarize";
    if (workflowID === "assay-suggest") return "verify";
    if (workflowID === "assay-find") {
      if (stepID === "verifier") return "verify";
      if (stepID !== undefined && stepID.startsWith("finder-")) return "find";
    }
    return undefined;
  }

  #noteUsageModel(raw: unknown): void {
    const label = this.#modelLabel(raw);
    if (label === undefined) return;
    this.#usageModels.set(label, (this.#usageModels.get(label) ?? 0) + 1);
  }

  #addUsage(raw: unknown, workflowID: string | undefined): void {
    const usage = record(raw);
    if (usage === undefined) return;
    const key = workflowID ?? "<run>";
    if (this.#completedWorkflows.has(key)) return;
    this.#completedWorkflows.add(key);
    this.#usage.inputTokens += finite(usage.inputTokens);
    this.#usage.outputTokens += finite(usage.outputTokens);
    const total = finite(usage.totalTokens);
    this.#usage.totalTokens +=
      total > 0
        ? total
        : finite(usage.inputTokens) +
          finite(usage.outputTokens) +
          finite(usage.reasoningTokens);
    this.#reportedCostUsd += finite(usage.cost);
    this.#usage.turns += finite(usage.turns);
    this.#usage.attempts += finite(usage.attempts);
    this.#noteUsageModel(usage.model);
    const tools = record(usage.tools);
    if (tools !== undefined) {
      for (const value of Object.values(tools)) {
        const counts = record(value);
        if (counts === undefined) continue;
        this.#toolCalls.started += integer(counts.started);
        this.#toolCalls.completed += integer(counts.completed);
        this.#toolCalls.failed += integer(counts.failed);
      }
    }
    this.#recordTokens(this.#modelLabel(usage.model), usage);
  }

  #recordTokens(model: string | undefined, usage: Record<string, unknown>): void {
    const label = model ?? this.#fallbackModel ?? "other";
    const tokens = this.#tokensByModel.get(label) ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    };
    tokens.inputTokens += finite(usage.inputTokens);
    tokens.outputTokens += finite(usage.outputTokens);
    tokens.cacheReadTokens += finite(usage.cacheReadTokens);
    tokens.cacheWriteTokens += finite(usage.cacheWriteTokens);
    tokens.reasoningTokens += finite(usage.reasoningTokens);
    this.#tokensByModel.set(label, tokens);
  }

  #observeRun(value: unknown): void {
    if (this.#see(value)) return;
    const event = record(value);
    const type = text(event?.type);
    if (event === undefined || type === undefined) return;
    if (type === "run.completed") {
      const result = record(event.result);
      const usage = record(result?.usage);
      if (usage !== undefined) this.#addModel(usage.model);
    } else if (type === "run.failed") {
      // A failed step can be tolerated by a workflow; do not mark the review failed here.
    }
  }

  /** Observes one Foundry workflow event (also safe to call from a plugin sink). */
  observeWorkflowEvent(value: unknown): void {
    try {
      if (this.#see(value)) return;
      const event = record(value);
      const type = text(event?.type);
      const workflowID = text(event?.workflowID);
      if (event === undefined || type === undefined) return;
      if (type === "workflow.started") {
        if (workflowID === "assay-summary") this.#openSpans.set("summarize", Date.now());
        if (workflowID === "assay-suggest") this.#openSpans.set("suggestions", Date.now());
        return;
      }
      if (type === "parallel.started" && workflowID === "assay-find") {
        if (text(event.parallelID) === "finders") this.#openSpans.set("find", Date.now());
        return;
      }
      if (type === "parallel.completed" && workflowID === "assay-find") {
        if (text(event.parallelID) === "finders") {
          this.endSpan("find", integer(event.failed) > 0 ? "error" : "ok");
        }
        return;
      }
      if (type === "forEach.started" && workflowID === "assay-find") {
        if (text(event.forEachID) === "verification") {
          this.#openSpans.set("verify", Date.now());
        }
        return;
      }
      if (type === "forEach.completed" && workflowID === "assay-find") {
        if (text(event.forEachID) === "verification") {
          this.endSpan("verify", integer(event.failed) > 0 ? "error" : "ok");
        }
        return;
      }
      if (type === "step.event") {
        this.#observeRun(event.event);
        const inner = record(event.event);
        const stage = this.#stageForStep(workflowID, text(event.stepID));
        if (stage !== undefined && text(inner?.type) === "run.completed") {
          const result = record(inner?.result);
          const usage = record(result?.usage);
          if (usage !== undefined) this.#addStageModel(stage, usage.model);
        }
        return;
      }
      if (type === "workflow.completed") {
        if (workflowID === "assay-summary") this.endSpan("summarize");
        if (workflowID === "assay-suggest") this.endSpan("suggestions");
        const result = record(event.result);
        this.#addUsage(result?.usage, workflowID);
        return;
      }
      if (type === "workflow.failed") {
        const error = record(event.error);
        const code = text(error?.code);
        if (code !== undefined) this.recordFailure(code);
        if (workflowID === "assay-summary") this.endSpan("summarize", "error");
        if (workflowID === "assay-suggest") this.endSpan("suggestions", "error");
        if (workflowID === "assay-find") {
          this.endSpan("find", "error");
          this.endSpan("verify", "error");
        }
      }
    } catch {
      // Telemetry must never affect the review.
    }
  }

  /** Observes a Foundry run event (used by the event-sink plugin). */
  observeRunEvent(value: unknown): void {
    try {
      this.#observeRun(value);
    } catch {
      // Telemetry must never affect the review.
    }
  }

  /** Observes a Foundry SinkEvent wrapper. */
  observeSinkEvent(value: unknown): void {
    try {
      const sink = record(value);
      const scope = text(sink?.scope);
      if (scope === "workflow") this.observeWorkflowEvent(sink?.event);
      else if (scope === "run") this.observeRunEvent(sink?.event);
    } catch {
      // Telemetry must never affect the review.
    }
  }

  /** Finalizes usage cost: reported when non-zero, else estimated or unknown. */
  #finalUsage(): TelemetryUsage {
    const usage: TelemetryUsage = { ...this.#usage };
    if (this.#reportedCostUsd > 0) {
      usage.costUsd = this.#reportedCostUsd;
      usage.costSource = "reported";
      return usage;
    }
    if (usage.totalTokens <= 0 && usage.inputTokens <= 0 && usage.outputTokens <= 0) {
      usage.costSource = "none";
      return usage;
    }
    let cost = 0;
    const unpriced: string[] = [];
    for (const [model, tokens] of [...this.#tokensByModel.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const modelTokens =
        tokens.inputTokens +
        tokens.outputTokens +
        tokens.cacheReadTokens +
        tokens.cacheWriteTokens +
        tokens.reasoningTokens;
      if (modelTokens <= 0) continue;
      const modelId = model.split("/").slice(1).join("/");
      const pricing = pricingForModel(modelId, this.#pricing);
      if (pricing === undefined) {
        unpriced.push(model);
        continue;
      }
      cost += estimateTokenCost(pricing, {
        inputTokens: tokens.inputTokens,
        outputTokens: tokens.outputTokens + tokens.reasoningTokens,
        cacheReadTokens: tokens.cacheReadTokens,
        cacheWriteTokens: tokens.cacheWriteTokens,
      });
    }
    if (unpriced.length > 0) {
      usage.costUsd = 0;
      usage.costSource = "unknown";
      usage.unpricedModels = unpriced;
      return usage;
    }
    usage.costUsd = cost;
    usage.costSource = "estimated";
    return usage;
  }

  /** Returns a copy of accumulated usage totals without requiring a final payload. */
  usageSnapshot(): TelemetryUsage {
    return this.#finalUsage();
  }

  /** Produces the bounded metric and span snapshot for a final payload. */
  snapshot(payload: ReviewPayload): TelemetrySnapshot {
    const byCriterion: Record<string, number> = {};
    const bySeverity: Record<string, number> = {
      blocker: 0,
      major: 0,
      minor: 0,
      nit: 0,
    };
    for (const finding of payload.findings) {
      const criterion = normalizeLabel(
        finding.criterion,
        this.#allowedCriteria.size === 0 ? undefined : this.#allowedCriteria,
        /^[a-z0-9][a-z0-9-]{0,63}$/,
      );
      byCriterion[criterion] = (byCriterion[criterion] ?? 0) + 1;
      bySeverity[finding.severity] = (bySeverity[finding.severity] ?? 0) + 1;
    }
    const verifications = {
      confirmed: 0,
      refuted: 0,
      unknown: 0,
      lowConfidence: 0,
      unverified: 0,
    };
    for (const verification of payload.verifications) {
      switch (verification.status) {
        case "confirmed":
          verifications.confirmed += 1;
          break;
        case "refuted":
          verifications.refuted += 1;
          break;
        case "unknown":
          verifications.unknown += 1;
          verifications.unverified += 1;
          break;
        case "low_confidence":
          verifications.lowConfidence += 1;
          break;
      }
    }
    const models: Record<string, number> = {};
    const source =
      this.#runModels.size > 0 ? this.#runModels : this.#usageModels;
    for (const [model, count] of [...source.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      models[model] = count;
    }
    const sortedCounts = (values: Map<string, number>): Record<string, number> => {
      const result: Record<string, number> = {};
      for (const [model, count] of [...values.entries()].sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        result[model] = count;
      }
      return result;
    };
    const modelsByStage: Record<ReviewModelStage, Record<string, number>> = {
      find: sortedCounts(this.#stageModels.find),
      verify: sortedCounts(this.#stageModels.verify),
      summarize: sortedCounts(this.#stageModels.summarize),
    };
    const spans = TELEMETRY_SPAN_NAMES.flatMap((name) => {
      const span = this.#spans.get(name);
      return span === undefined ? [] : [span];
    });
    const failureCode =
      this.#failureCode === undefined
        ? undefined
        : normalizeLabel(this.#failureCode, undefined, FAILURE_CODE_PATTERN);
    return {
      metrics: {
        verdict: payload.summary.verdict,
        ...(payload.summary.policy === undefined
          ? {}
          : {
              policy: {
                verdict: payload.summary.policy.verdict,
                ...(payload.summary.policy.rule === undefined
                  ? {}
                  : { rule: payload.summary.policy.rule }),
                ungatedVerdict: payload.summary.policy.ungatedVerdict,
                hostVerdict: payload.summary.policy.hostVerdict,
              },
            }),
        findings: {
          total: payload.findings.length,
          blocking: payload.summary.blockingFindingIds.length,
          byCriterion,
          bySeverity,
        },
        verifications,
        coverage: {
          finders: payload.summary.coverage.finders,
          filesReviewed: payload.summary.coverage.filesReviewed,
          filesSkipped: payload.summary.coverage.filesSkipped,
          notes: payload.summary.coverage.notes.length,
        },
        duplicates: (payload.reconciliation?.outcomes ?? []).filter(
          (outcome) => outcome.status === "duplicate",
        ).length,
        suggestions: payload.findings.filter(
          (finding) => finding.suggestion !== undefined && finding.suggestion !== null,
        ).length,
        toolCalls: { ...this.#toolCalls },
        toolErrors: this.#toolCalls.failed,
        models,
        modelsByStage,
        usage: this.#finalUsage(),
        ...(failureCode === undefined ? {} : { failureCode }),
      },
      spans,
      ...(this.#toolAudits.length === 0
        ? {}
        : { toolAudits: this.#toolAudits.map((entry) => ({ ...entry })) }),
    };
  }
}
