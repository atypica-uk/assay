import type { AssayConfig, AssayModel } from "../config/config.js";
import { REVIEW_CONTRACT_VERSION } from "../contracts/review.js";
import type { ReviewContext } from "../context/context.js";
import type { ReviewTelemetry } from "../telemetry/collector.js";

/** Shared per-run options an engine may use. */
export interface ReviewEngineOptions {
  /** Absolute path to the checked-out repository. */
  workspace: string;
  /** Skip the PR-head workspace check and print a warning instead. */
  allowWorkspaceMismatch?: boolean;
  /** Single model override for all review stages (local development/eval). */
  modelOverride?: AssayModel;
  telemetry?: ReviewTelemetry;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onEvent?: (event: unknown) => void;
  /** Receives non-fatal host warnings, such as a workspace override warning. */
  onWarning?: (message: string) => void;
}

/** A review implementation; the no-op engine is replaced by Foundry. */
export interface ReviewEngine {
  readonly name: string;
  review(
    context: ReviewContext,
    config: AssayConfig,
    options: ReviewEngineOptions,
  ): Promise<unknown>;
}

/** Deterministic engine used for scaffolding and keyless dry runs. */
export const noopReviewEngine: ReviewEngine = {
  name: "noop",
  async review(context) {
    const payload = {
      contractVersion: REVIEW_CONTRACT_VERSION,
      pr: {
        number: context.pr.number,
        title: context.pr.title,
        author: context.pr.author,
        baseSha: context.pr.baseSha,
        headSha: context.pr.headSha,
        ...(context.pr.url === undefined ? {} : { url: context.pr.url }),
      },
      findings: [],
      verifications: [],
      summary: {
        verdict: "comment",
        overview:
          "Dry run: no review engine is configured, so no review was performed.",
        blockingFindingIds: [],
        coverage: {
          finders: 0,
          filesReviewed: context.files.length,
          filesSkipped: context.filesSkipped,
          notes: [
            `context: ${context.source}`,
            ...context.truncations.map((entry) => `truncated: ${entry}`),
            ...(context.degraded ?? []).map((entry) => `prefetch degraded: ${entry}`),
          ].slice(0, 20),
        },
        residualRisks: ["Automated review did not run."],
      },
    };
    return payload;
  },
};
