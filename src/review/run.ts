import type { LoadedConfig } from "../config/config.js";
import { parseReviewPayload, type ReviewPayload } from "../contracts/review.js";
import { loadContext, type ReviewContext } from "../context/context.js";
import { AssayError } from "../errors.js";
import { noopReviewEngine, type ReviewEngine } from "./engine.js";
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
  modelOverride?: LoadedConfig["config"]["model"];
  onEvent?: (event: unknown) => void;
  engine?: ReviewEngine;
}

/** A completed review plus the normalized context that produced it. */
export interface ReviewRun {
  context: ReviewContext;
  engine: string;
  payload: ReviewPayload;
  policy: PolicyDecision;
}

/** Loads review context, runs the engine and validates the payload contract. */
export async function runReview(options: RunReviewOptions): Promise<ReviewRun> {
  const context =
    options.context ??
    loadContext({
      ...(options.fixture === undefined ? {} : { fixture: options.fixture }),
      ...(options.event === undefined ? {} : { event: options.event }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      limits: options.config.config.limits,
    });
  resolvePolicy(context, options.config.config);
  const engine = options.engine ?? noopReviewEngine;
  const payload = parseReviewPayload(
    await engine.review(context, options.config.config, {
      workspace: options.config.workspace,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.modelOverride === undefined
        ? {}
        : { modelOverride: options.modelOverride }),
      ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
    }),
  );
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
  const applied = applyPolicy({
    payload,
    context,
    config: options.config.config,
    env: options.env ?? process.env,
  });
  return {
    context,
    engine: engine.name,
    payload: parseReviewPayload(applied.payload),
    policy: applied.decision,
  };
}
