import {
  createFoundry,
  streamWorkflow,
  type Foundry,
  type FoundryConfig,
  type FoundryPlugin,
  type WorkflowDescriptor,
  type WorkflowEvent,
  type WorkflowInput,
  type WorkflowResult,
} from "@atypica/foundry";
import { z } from "zod";
import { summaryDraftSchema, type SummaryDraft } from "../../contracts/review.js";
import type { ReviewContext } from "../../context/context.js";
import { AssayError } from "../../errors.js";
import { resolveCriteria } from "../criteria/index.js";
import { checkWorkspaceHead } from "../workspace.js";
import {
  assertIsolatedHost,
  filterCredentialDiff,
  findCredentialPaths,
  findCredentialPathsInDiff,
  hiddenCredentialsWarning,
  prepareIsolatedWorkspace,
  type CredentialFinding,
  type IsolatedWorkspaceView,
} from "../preflight.js";
import { resolveReviewProfile, type ResolvedAssayConfig } from "../profile.js";
import { reconcileCompiled } from "../reconcile.js";
import type { ReviewTelemetry } from "../../telemetry/collector.js";
import { createTelemetryPlugin } from "../../telemetry/plugin.js";
import type { ReviewEngine, ReviewEngineOptions } from "../engine.js";
import {
  buildPayload,
  compileFindings,
  summaryInput,
  type FinderResult,
  type VerifierResult,
} from "./compile.js";
import { contextForPrompt } from "./prompts.js";
import {
  applySuggestionResults,
  prepareSuggestions,
  suggestionNote,
  type SuggestionStats,
} from "./suggestions.js";
import {
  assertUniquePluginIds,
  createConfiguredBrokeredPlugins,
} from "./plugins.js";
import {
  budgetFromLimits,
  buildFindWorkflow,
  buildFoundryConfig,
  buildSuggestionWorkflow,
  buildSummaryWorkflow,
  suggestionBudgetFromLimits,
  summaryBudgetFromLimits,
  verifierVerdictSchema,
} from "./workflow.js";

export interface FoundryEngineOptions {
  /** Injectable for tests; defaults to Foundry's `createFoundry`. */
  create?: (config: ResolvedAssayConfig, foundryConfig: FoundryConfig) => Promise<Foundry>;
  /** Skip provider credential/route checks for scripted runtimes that make no model calls. */
  skipProviderChecks?: boolean;
  /** Additional host-side Foundry plugins appended alongside the built-ins. */
  plugins?: readonly FoundryPlugin[];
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
  config: ResolvedAssayConfig,
  artifacts: Readonly<Record<string, unknown>>,
): FinderResult[] {
  return Array.from({ length: config.review.finders }, (_, index) => ({
    id: `finder-${index + 1}`,
    drafts: artifacts[`findings-${index + 1}`],
  }));
}

const verificationArtifactSchema = z.array(
  z.looseObject({
    item: z.looseObject({ key: z.string().min(1) }),
    artifacts: z.looseObject({ verdict: z.unknown().optional() }),
  }),
);

function verificationResults(
  artifact: unknown,
  finders: readonly FinderResult[],
): { verifications: Map<string, VerifierResult>; failures: string[] } {
  const verifications = new Map<string, VerifierResult>();
  const failures: string[] = [];
  const parsed = verificationArtifactSchema.safeParse(artifact);
  for (const entry of parsed.success ? parsed.data : []) {
    const verdict = verifierVerdictSchema.safeParse(entry.artifacts.verdict);
    if (verdict.success) {
      verifications.set(entry.item.key, {
        status: verdict.data.verdict,
        reason: verdict.data.reason,
        evidence: verdict.data.evidence,
        confidence: verdict.data.confidence,
      });
    } else {
      verifications.set(entry.item.key, {
        status: "unknown",
        reason: "Verifier failed or returned an invalid verdict.",
      });
      failures.push(entry.item.key);
    }
  }
  for (const finder of finders) {
    if (!Array.isArray(finder.drafts)) continue;
    for (let index = 0; index < finder.drafts.length; index += 1) {
      const key = `${finder.id}:${index}`;
      if (verifications.has(key)) continue;
      verifications.set(key, {
        status: "unknown",
        reason: "Verifier failed or returned an invalid verdict.",
      });
      failures.push(key);
    }
  }
  return { verifications, failures };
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
      if (context.source === "github") {
        const problem = checkWorkspaceHead(engineOptions.workspace, context.pr.headSha);
        if (problem !== undefined) {
          if (engineOptions.allowWorkspaceMismatch === true) {
            engineOptions.onWarning?.(
              `Warning: ${problem} Continuing because --allow-workspace-mismatch is set.`,
            );
          } else {
            throw new AssayError({ code: "CONTEXT_INVALID", message: problem });
          }
        } else if (engineOptions.allowWorkspaceMismatch === true) {
          engineOptions.onWarning?.(
            `Warning: workspace mismatch override enabled; workspace HEAD matches PR head ${context.pr.headSha}.`,
          );
        }
      }
      const profile = resolveReviewProfile(config, context, {
        ...(engineOptions.modelOverride === undefined
          ? {}
          : { modelOverride: engineOptions.modelOverride }),
      });
      const effective = profile.config;
      resolveCriteria(effective);
      const env = engineOptions.env ?? process.env;
      let isolated: IsolatedWorkspaceView | undefined;
      try {
        let agentWorkspace = engineOptions.workspace;
        let agentContext = context;
        let hiddenFiles: CredentialFinding[] = [];
        let omittedDirectories: string[] = [];
        if (effective.runtime.mode === "isolated") {
          assertIsolatedHost();
          isolated = prepareIsolatedWorkspace(engineOptions.workspace, { env });
          agentWorkspace = isolated.workspace;
          omittedDirectories = isolated.omittedDirectories;
          const knownHidden = isolated.hidden.map((finding) => finding.path);
          const changedHidden = findCredentialPaths(
            context.files.flatMap((file) => [
              file.path,
              ...(file.previousPath === undefined ? [] : [file.previousPath]),
            ]),
            knownHidden,
          );
          const diffHidden = findCredentialPathsInDiff(context.diff, knownHidden);
          const merged = new Map<string, CredentialFinding>();
          for (const finding of [...isolated.hidden, ...changedHidden, ...diffHidden]) {
            if (!merged.has(finding.path)) merged.set(finding.path, finding);
          }
          hiddenFiles = [...merged.values()].sort((left, right) =>
            left.path.localeCompare(right.path),
          );
          const warning = hiddenCredentialsWarning(hiddenFiles, omittedDirectories);
          if (warning !== undefined) engineOptions.onWarning?.(warning);
          agentContext = { ...context, diff: filterCredentialDiff(context.diff, knownHidden) };
        }
        if (options.skipProviderChecks !== true) {
          if (effective.provider?.baseUrl !== undefined) {
            throw new AssayError({
              code: "REVIEW_FAILED",
              message:
                "provider.baseUrl is not supported yet; use a built-in provider or the isolated Vertex route",
            });
          }
          const keyEnv = effective.provider?.apiKeyEnv;
          if (keyEnv !== undefined && (env[keyEnv] ?? "").trim() === "") {
            throw new AssayError({
              code: "REVIEW_FAILED",
              message: `Missing provider credential: set ${keyEnv}`,
            });
          }
        }

        let foundry: Foundry | undefined;
        try {
          const configuredPlugins = await createConfiguredBrokeredPlugins(
            effective,
            env,
            engineOptions.telemetry,
          );
          const plugins: FoundryPlugin[] = [
            ...(engineOptions.telemetry === undefined
              ? []
              : [createTelemetryPlugin(engineOptions.telemetry)]),
            ...(options.plugins ?? []),
            ...configuredPlugins,
          ];
          const foundryConfig = buildFoundryConfig(effective, plugins, {
            workspace: agentWorkspace,
          });
          assertUniquePluginIds(foundryConfig.plugins ?? []);
          foundry = await (options.create?.(effective, foundryConfig) ??
            createFoundry(foundryConfig));
          return await reviewWithFoundry(
            foundry,
            agentContext,
            effective,
            engineOptions,
            engineOptions.telemetry,
            agentWorkspace,
            hiddenFiles,
            omittedDirectories,
          );
        } catch (error) {
          if (error instanceof AssayError) {
            engineOptions.telemetry?.recordFailure(error.code);
            throw error;
          }
          engineOptions.telemetry?.recordFailure("REVIEW_FAILED");
          const message = error instanceof Error ? error.message : String(error);
          throw new AssayError({
            code: "REVIEW_FAILED",
            message: `Review failed: ${message}`,
            cause: error,
          });
        } finally {
          if (foundry !== undefined) await foundry.close();
        }
      } finally {
        isolated?.cleanup();
      }
    },
  };
}

async function reviewWithFoundry(
  foundry: Foundry,
  context: ReviewContext,
  config: ResolvedAssayConfig,
  engineOptions: ReviewEngineOptions,
  telemetry: ReviewTelemetry | undefined,
  workspace: string,
  hiddenFiles: readonly CredentialFinding[],
  omittedDirectories: readonly string[],
): Promise<ReturnType<typeof buildPayload>> {
  const forward = (event: unknown): void => {
    try {
      telemetry?.observeWorkflowEvent(event);
    } catch {
      // Telemetry must never affect the review.
    }
    engineOptions.onEvent?.(event);
  };
  const input = {
    prompt: `Review pull request #${context.pr.number}`,
    directory: workspace,
    budget: budgetFromLimits(config),
    ...(engineOptions.signal === undefined ? {} : { signal: engineOptions.signal }),
  };
  const findResult = await runToResult(
    foundry,
    buildFindWorkflow(config, workspace, hiddenFiles, omittedDirectories),
    {
      ...input,
      artifacts: {
        context: contextForPrompt(context, hiddenFiles, omittedDirectories),
      },
    },
    forward,
  );
  if (engineOptions.signal?.aborted || findResult.status === "aborted") {
    throw new AssayError({ code: "REVIEW_ABORTED", message: "Review was aborted" });
  }
  const finderFailures = (findResult.failures ?? [])
    .filter((failure) => failure.type === "step" && failure.id.startsWith("finder-"))
    .map((failure) => failure.id);
  const finderOutputs = finderResults(config, findResult.artifacts);
  if (finderOutputs.every((finder) => finder.drafts === undefined)) {
    const reasons = (findResult.failures ?? [])
      .filter((failure) => failure.type === "step" && failure.id.startsWith("finder-"))
      .map((failure) => `${failure.id}: ${failure.error.message}`)
      .join("; ");
    throw new AssayError({
      code: "REVIEW_FAILED",
      message: `No finder completed; refusing to produce a review${reasons === "" ? "" : ` (${reasons})`}`,
    });
  }
  const verified = verificationResults(
    findResult.artifacts["verification-results"],
    finderOutputs,
  );
  const dedupeStarted = Date.now();
  let compiled;
  try {
    compiled = compileFindings(context, config, finderOutputs, {
      finderFailures,
      verificationFailures: verified.failures,
      verifications: verified.verifications,
    });
    compiled = reconcileCompiled(context, config, compiled);
  } catch (error) {
    telemetry?.recordSpan("dedupe", dedupeStarted, "error");
    throw error;
  }
  telemetry?.recordSpan("dedupe", dedupeStarted, "ok");

  if (config.review.suggestions.enabled) {
    const statuses = new Map(
      compiled.verifications.map((verification) => [
        verification.findingId,
        verification.status,
      ]),
    );
    const prepared = prepareSuggestions(context, config, compiled.findings, (id) =>
      statuses.get(id) ?? "unknown",
    );
    compiled.findings = prepared.findings;
    let stats: SuggestionStats = prepared.stats;
    if (prepared.items.length > 0) {
      try {
        const suggestionResult = await runToResult(
          foundry,
          buildSuggestionWorkflow(config, hiddenFiles, omittedDirectories),
          {
            ...input,
            budget: suggestionBudgetFromLimits(config),
            artifacts: { suggestions: prepared.items },
          },
          forward,
        );
        const applied = applySuggestionResults(
          prepared,
          suggestionResult.artifacts["suggestion-results"],
        );
        compiled.findings = applied.findings;
        stats = applied.stats;
      } catch (error) {
        if (engineOptions.signal?.aborted) throw error;
        const applied = applySuggestionResults(prepared, []);
        compiled.findings = applied.findings;
        stats = applied.stats;
        compiled.notes.push("suggestion vetting failed; suggestions removed");
      }
    }
    const note = suggestionNote(stats);
    if (note !== undefined) compiled.notes.push(note);
  } else {
    compiled.findings = compiled.findings.map((finding) =>
      finding.suggestion === undefined ? finding : { ...finding, suggestion: null },
    );
  }

  let summary: SummaryDraft | undefined;
  if (!engineOptions.signal?.aborted) {
    try {
      const summaryResult = await runToResult(
        foundry,
        buildSummaryWorkflow(config),
        {
          ...input,
          budget: summaryBudgetFromLimits(config),
          artifacts: { review: summaryInput(context, compiled) },
        },
        forward,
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
