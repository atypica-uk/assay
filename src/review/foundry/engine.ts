import {
  createFoundry,
  streamWorkflow,
  type Foundry,
  type WorkflowDescriptor,
  type WorkflowEvent,
  type WorkflowInput,
  type WorkflowResult,
} from "@atypica/foundry";
import type { AssayConfig } from "../../config/config.js";
import { summaryDraftSchema, type SummaryDraft } from "../../contracts/review.js";
import type { ReviewContext } from "../../context/context.js";
import { AssayError } from "../../errors.js";
import type { ReviewEngine, ReviewEngineOptions } from "../engine.js";
import {
  buildPayload,
  compileFindings,
  summaryInput,
  type FinderResult,
} from "./compile.js";
import { contextForPrompt } from "./prompts.js";
import {
  budgetFromLimits,
  buildFindWorkflow,
  buildFoundryConfig,
  buildSummaryWorkflow,
  summaryBudgetFromLimits,
} from "./workflow.js";

export interface FoundryEngineOptions {
  /** Injectable for tests; defaults to Foundry's `createFoundry`. */
  create?: (config: AssayConfig) => Promise<Foundry>;
}

async function runToResult(
  foundry: Foundry,
  workflow: WorkflowDescriptor,
  input: WorkflowInput,
  onEvent: ((event: unknown) => void) | undefined,
): Promise<WorkflowResult> {
  let result: WorkflowResult | undefined;
  let failure: WorkflowEvent | undefined;
  for await (const event of streamWorkflow(foundry, workflow, input)) {
    onEvent?.(event);
    if (event.type === "workflow.completed") result = event.result;
    if (event.type === "workflow.failed") failure = event;
  }
  if (failure?.type === "workflow.failed") throw failure.error;
  if (result === undefined) {
    throw new AssayError({
      code: "REVIEW_FAILED",
      message: "Review workflow produced no terminal result",
    });
  }
  return result;
}

function finderResults(
  config: AssayConfig,
  artifacts: Readonly<Record<string, unknown>>,
): FinderResult[] {
  return Array.from({ length: config.review.finders }, (_, index) => ({
    id: `finder-${index + 1}`,
    drafts: artifacts[`findings-${index + 1}`],
    verified: artifacts[`verified-${index + 1}`],
  }));
}

function failureIDs(
  result: WorkflowResult,
  type: "step" | "verify",
): string[] {
  return (result.failures ?? [])
    .filter((failure) => failure.type === type)
    .map((failure) => failure.id);
}

/** Creates a review engine backed by Foundry agents and workflows. */
export function createFoundryReviewEngine(
  options: FoundryEngineOptions = {},
): ReviewEngine {
  return {
    name: "foundry",
    async review(context, config, engineOptions) {
      if (engineOptions.signal?.aborted) {
        throw new AssayError({ code: "REVIEW_ABORTED", message: "Review was aborted" });
      }
      const env = engineOptions.env ?? process.env;
      if (config.provider?.baseUrl !== undefined) {
        throw new AssayError({
          code: "REVIEW_FAILED",
          message:
            "provider.baseUrl is only supported by the isolated runtime, which is not wired yet; use a built-in provider",
        });
      }
      const keyEnv = config.provider?.apiKeyEnv;
      if (keyEnv !== undefined && (env[keyEnv] ?? "").trim() === "") {
        throw new AssayError({
          code: "REVIEW_FAILED",
          message: `Missing provider credential: set ${keyEnv}`,
        });
      }

      const foundry = await (options.create?.(config) ??
        createFoundry(buildFoundryConfig(config)));
      try {
        return await reviewWithFoundry(
          foundry,
          context,
          config,
          engineOptions,
        );
      } catch (error) {
        if (error instanceof AssayError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new AssayError({
          code: "REVIEW_FAILED",
          message: `Review failed: ${message}`,
          cause: error,
        });
      } finally {
        await foundry.close();
      }
    },
  };
}

async function reviewWithFoundry(
  foundry: Foundry,
  context: ReviewContext,
  config: AssayConfig,
  engineOptions: ReviewEngineOptions,
): Promise<ReturnType<typeof buildPayload>> {
  const input = {
    prompt: `Review pull request #${context.pr.number}`,
    directory: engineOptions.workspace,
    budget: budgetFromLimits(config),
    ...(engineOptions.signal === undefined ? {} : { signal: engineOptions.signal }),
  };
  const findResult = await runToResult(
    foundry,
    buildFindWorkflow(config),
    { ...input, artifacts: { context: contextForPrompt(context) } },
    engineOptions.onEvent,
  );
  if (engineOptions.signal?.aborted || findResult.status === "aborted") {
    throw new AssayError({ code: "REVIEW_ABORTED", message: "Review was aborted" });
  }
  const finderFailures = failureIDs(findResult, "step");
  const finderOutputs = finderResults(config, findResult.artifacts);
  if (finderOutputs.every((finder) => finder.drafts === undefined)) {
    const reasons = (findResult.failures ?? [])
      .filter((failure) => failure.type === "step")
      .map((failure) => `${failure.id}: ${failure.error.message}`)
      .join("; ");
    throw new AssayError({
      code: "REVIEW_FAILED",
      message: `No finder completed; refusing to produce a review${reasons === "" ? "" : ` (${reasons})`}`,
    });
  }
  const verifierFailures = failureIDs(findResult, "verify");
  const compiled = compileFindings(context, config, finderOutputs, {
    finderFailures,
    verifierFailures,
  });
  for (const failure of findResult.failures ?? []) {
    if (failure.type === "verify") {
      compiled.notes.push(`verification ${failure.id} failed: ${failure.error.message}`);
    }
  }

  let summary: SummaryDraft | undefined;
  if (!engineOptions.signal?.aborted) {
    try {
      const summaryResult = await runToResult(
        foundry,
        buildSummaryWorkflow(),
        {
          ...input,
          budget: summaryBudgetFromLimits(config),
          artifacts: { review: summaryInput(context, compiled) },
        },
        engineOptions.onEvent,
      );
      const parsed = summaryDraftSchema.safeParse(summaryResult.artifacts.summary);
      if (parsed.success) {
        summary = parsed.data;
      } else {
        compiled.notes.push("summary step failed; used deterministic overview");
        compiled.residualRisks.push(
          "The review narrative was generated without a summary model.",
        );
      }
    } catch (error) {
      if (engineOptions.signal?.aborted) throw error;
      compiled.notes.push("summary step failed; used deterministic overview");
      compiled.residualRisks.push(
        "The review narrative was generated without a summary model.",
      );
    }
  }

  return buildPayload(context, compiled, summary);
}
