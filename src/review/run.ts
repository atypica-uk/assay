import type { AssayModel, LoadedConfig } from "../config/config.js";
import { parseReviewPayload, type ReviewPayload } from "../contracts/review.js";
import { loadContext, type ReviewContext } from "../context/context.js";
import { AssayError } from "../errors.js";
import { noopReviewEngine, type ReviewEngine } from "./engine.js";
import type { ReviewTelemetry, TelemetrySnapshot } from "../telemetry/collector.js";
import { createTelemetryForConfig } from "../telemetry/config.js";
import { applyPolicy, resolvePolicy, type PolicyDecision } from "./policy.js";

export interface RunReviewOptions {
  config: LoadedConfig;
  /** Pre-fetched context; skips fixture/event loading when provided. */
  context?: ReviewContext;
  fixture?: string;
  event?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  signal?: AbortSignal;
  /** Skip the PR-head workspace check and print a warning instead. */
  allowWorkspaceMismatch?: boolean;
  /** Login of the account that submits the review; compared with the PR author. */
  actor?: string;
  modelOverride?: AssayModel;
  telemetry?: ReviewTelemetry;
  onEvent?: (event: unknown) => void;
  /** Receives non-fatal host warnings, such as a workspace override warning. */
  onWarning?: (message: string) => void;
  engine?: ReviewEngine;
}

/** A completed review plus the normalized context that produced it. */
export interface ReviewRun {
  context: ReviewContext;
  engine: string;
  payload: ReviewPayload;
  policy: PolicyDecision;
  telemetry: TelemetrySnapshot;
}

/** Loads review context, runs the engine and validates the payload contract. */
export async function runReview(options: RunReviewOptions): Promise<ReviewRun> {
  const telemetry =
    options.telemetry ?? createTelemetryForConfig(options.config.config);
  let context: ReviewContext;
  if (options.context !== undefined) {
    context = options.context;
  } else {
    const started = Date.now();
    try {
      context = loadContext({
        ...(options.fixture === undefined ? {} : { fixture: options.fixture }),
        ...(options.event === undefined ? {} : { event: options.event }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        limits: options.config.config.limits,
      });
      telemetry.recordSpan("prefetch", started, "ok");
    } catch (error) {
      telemetry.recordSpan("prefetch", started, "error");
      if (error instanceof AssayError) telemetry.recordFailure(error.code);
      throw error;
    }
  }
  try {
    resolvePolicy(context, options.config.config);
  } catch (error) {
    if (error instanceof AssayError) telemetry.recordFailure(error.code);
    throw error;
  }
  const engine = options.engine ?? noopReviewEngine;
  let payload;
  try {
    payload = parseReviewPayload(
      await engine.review(context, options.config.config, {
        workspace: options.config.workspace,
        ...(options.allowWorkspaceMismatch === undefined
          ? {}
          : { allowWorkspaceMismatch: options.allowWorkspaceMismatch }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.modelOverride === undefined
          ? {}
          : { modelOverride: options.modelOverride }),
        telemetry,
        ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
        ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
      }),
    );
  } catch (error) {
    if (error instanceof AssayError) telemetry.recordFailure(error.code);
    throw error;
  }
  if (payload.pr.number !== context.pr.number) {
    throw new AssayError({
      code: "CONTRACT_INVALID",
      message: `Review payload is for PR #${payload.pr.number}, but the context is PR #${context.pr.number}`,
    });
  }
  if (payload.pr.baseSha !== context.pr.baseSha || payload.pr.headSha !== context.pr.headSha) {
    throw new AssayError({
      code: "CONTRACT_INVALID",
      message:
        "Review payload base/head SHAs do not match the reviewed context; refusing to continue",
    });
  }
  let applied;
  try {
    applied = applyPolicy({
      payload,
      context,
      config: options.config.config,
      env: options.env ?? process.env,
      ...(options.actor === undefined ? {} : { actor: options.actor }),
    });
  } catch (error) {
    if (error instanceof AssayError) telemetry.recordFailure(error.code);
    throw error;
  }
  const finalPayload = parseReviewPayload(applied.payload);
  return {
    context,
    engine: engine.name,
    payload: finalPayload,
    policy: applied.decision,
    telemetry: telemetry.snapshot(finalPayload),
  };
}
