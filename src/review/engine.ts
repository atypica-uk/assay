import type { AssayConfig } from "../config/config.js";
import {
  REVIEW_CONTRACT_VERSION,
  type ReviewPayload,
} from "../contracts/review.js";
import type { ReviewContext } from "../context/context.js";

/** A review implementation: prompts and Foundry workflows replace the no-op engine later. */
export interface ReviewEngine {
  readonly name: string;
  review(context: ReviewContext, config: AssayConfig): Promise<unknown>;
}

/** Deterministic engine used for scaffolding and dry runs. */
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
          ],
        },
        residualRisks: ["Automated review did not run."],
      },
    } satisfies ReviewPayload;
    return payload;
  },
};
