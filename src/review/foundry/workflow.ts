import {
  defineAgent,
  defineModelPolicy,
  defineModelSets,
  defineWorkflow,
  type AgentDescriptor,
  type Budget,
  type CapabilitySet,
  type FoundryConfig,
  type FoundryPlugin,
  type ModelRef,
  type PermissionRule,
  type RuntimeOptions,
  type WorkflowContext,
  type WorkflowDescriptor,
} from "@atypica/foundry";
import { vertex } from "@atypica/foundry-plugin-vertex";
import { z } from "zod";
import type { AssayModel } from "../../config/config.js";
import { AssayError } from "../../errors.js";
import type { CredentialFinding } from "../preflight.js";
import type { ResolvedAssayConfig } from "../profile.js";
import {
  evidenceSchema,
  findingDraftSchema,
  suggestionSchema,
  summaryDraftSchema,
  type Finding,
  type FindingDraft,
  type Suggestion,
} from "../../contracts/review.js";
import { finderResults, groupFinderResults } from "./dedupe.js";
import {
  finderPrompt,
  FINDER_SYSTEM,
  suggestionPrompt,
  SUGGESTION_SYSTEM,
  summarizerPrompt,
  SUMMARIZER_SYSTEM,
  VERIFIER_SYSTEM,
  verifierPrompt,
  type PromptContext,
} from "./prompts.js";
import {
  FINDER_AGENT,
  SUGGESTION_AGENT,
  SUMMARIZER_AGENT,
  VERIFIER_AGENT,
  brokeredToolNamesForStage,
  hasBrokeredTools,
  type BrokeredStage,
} from "./stages.js";

export {
  FINDER_AGENT,
  SUGGESTION_AGENT,
  SUMMARIZER_AGENT,
  VERIFIER_AGENT,
} from "./stages.js";

const REVIEW_RETRY = { attempts: 2 } as const;
const REVIEW_TOOLS = ["read", "glob", "grep"] as const;
const DENY_ALL_PERMISSION: PermissionRule = { action: "*", resource: "*", effect: "deny" };
const READ_ONLY_PERMISSIONS: readonly PermissionRule[] = [
  DENY_ALL_PERMISSION,
  { action: "read", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
];
const NO_TOOL_PERMISSIONS: readonly PermissionRule[] = [DENY_ALL_PERMISSION];

/** Explicit per-stage tool guard policy shared by agent descriptors and workflows. */
export interface StageGuardPolicy {
  readonly tools: readonly string[];
  readonly permissions: readonly PermissionRule[];
}

export const STAGE_GUARDS = {
  finder: { tools: REVIEW_TOOLS, permissions: READ_ONLY_PERMISSIONS },
  verifier: { tools: REVIEW_TOOLS, permissions: READ_ONLY_PERMISSIONS },
  suggester: { tools: REVIEW_TOOLS, permissions: READ_ONLY_PERMISSIONS },
  summarizer: { tools: [], permissions: NO_TOOL_PERMISSIONS },
} as const satisfies Record<string, StageGuardPolicy>;

function stageGuardFor(config: ResolvedAssayConfig, stage: BrokeredStage): StageGuardPolicy {
  const key =
    stage === "find" ? "finder" : stage === "verify" ? "verifier" : "suggester";
  const base = STAGE_GUARDS[key];
  const extra = brokeredToolNamesForStage(config, stage);
  if (extra.length === 0) return base;
  return {
    tools: [...base.tools, ...extra],
    permissions: [
      ...base.permissions,
      ...extra.map((action): PermissionRule => ({ action, resource: "*", effect: "allow" })),
    ],
  };
}

function stageCapabilities(
  config: ResolvedAssayConfig,
  tools: readonly string[],
  ctx?: Pick<WorkflowContext, "input">,
): CapabilitySet {
  const directory = config.runtime.mode === "isolated" ? ctx?.input.directory : undefined;
  return {
    tools: [...tools],
    ...(directory === undefined ? {} : { paths: [directory] }),
    allowShell: false,
  };
}

function isolatedCapabilities(
  config: ResolvedAssayConfig,
  tools: readonly string[],
  workspace?: string,
): CapabilitySet | undefined {
  return config.runtime.mode === "isolated"
    ? {
        tools: [...tools],
        ...(workspace === undefined || workspace.trim() === "" ? {} : { paths: [workspace] }),
        allowShell: false,
      }
    : undefined;
}

/** The strict verdict contract a verifier step must return. */
export const verifierVerdictSchema = z.strictObject({
  verdict: z.enum(["confirmed", "refuted"]),
  reason: z.string().min(1).max(4_000),
  confidence: z.number().min(0).max(1),
  evidence: z.array(evidenceSchema).max(16).default([]),
});

/** One finding queued for independent verification. */
export interface VerificationItem {
  key: string;
  draft: FindingDraft;
  raisedBy: number;
  finderCount: number;
}

/** One finding queued for suggestion authoring or vetting. */
export interface SuggestionItem {
  key: string;
  finding: Finding;
  candidate: Suggestion | null;
  diffExcerpt: string;
  styleContext: string;
}

export const suggestionDecisionSchema = z
  .strictObject({
    decision: z.enum(["accept", "reject", "author", "none"]),
    reason: z.string().min(1).max(1_000),
    suggestion: suggestionSchema.nullable(),
  })
  .superRefine((value, context) => {
    const needsSuggestion = value.decision === "accept" || value.decision === "author";
    if (needsSuggestion && value.suggestion === null) {
      context.addIssue({
        code: "custom",
        path: ["suggestion"],
        message: `${value.decision} requires a suggestion`,
      });
    }
    if (!needsSuggestion && value.suggestion !== null) {
      context.addIssue({
        code: "custom",
        path: ["suggestion"],
        message: `${value.decision} requires null suggestion`,
      });
    }
  });
export type SuggestionDecision = z.infer<typeof suggestionDecisionSchema>;

export const FIND_MODEL_SET = "assay-find";
export const VERIFY_MODEL_SET = "assay-verify";
export const SUMMARIZE_MODEL_SET = "assay-summarize";

function toConcrete(model: AssayModel): {
  providerID: string;
  modelID: string;
  variant?: string;
} {
  return {
    providerID: model.provider,
    modelID: model.model,
    ...(model.variant === undefined ? {} : { variant: model.variant }),
  };
}

function agent(input: {
  id: string;
  description: string;
  system: string;
  model: ModelRef;
  guard: StageGuardPolicy;
}): AgentDescriptor {
  return defineAgent({
    id: input.id,
    description: input.description,
    system: input.system,
    model: input.model,
    tools: [...input.guard.tools],
    permissions: input.guard.permissions.map((rule) => ({ ...rule })),
  });
}

/** Builds the reviewer, verifier and summarizer agents for one run. */
export function buildAgents(config: ResolvedAssayConfig): AgentDescriptor[] {
  return [
    agent({
      id: FINDER_AGENT,
      description: "Independent pull-request finder",
      system: FINDER_SYSTEM,
      model: { set: FIND_MODEL_SET },
      guard: stageGuardFor(config, "find"),
    }),
    agent({
      id: VERIFIER_AGENT,
      description: "Independent finding verifier",
      system: VERIFIER_SYSTEM,
      model: { set: VERIFY_MODEL_SET },
      guard: stageGuardFor(config, "verify"),
    }),
    agent({
      id: SUGGESTION_AGENT,
      description: "Suggestion author and independent vetter",
      system: SUGGESTION_SYSTEM,
      model: { set: VERIFY_MODEL_SET },
      guard: stageGuardFor(config, "suggest"),
    }),
    agent({
      id: SUMMARIZER_AGENT,
      description: "Review summarizer",
      system: SUMMARIZER_SYSTEM,
      model: { set: SUMMARIZE_MODEL_SET },
      guard: STAGE_GUARDS.summarizer,
    }),
  ];
}

export interface BuildFoundryConfigOptions {
  /** Absolute workspace path, mounted read-only in isolated mode. */
  workspace?: string;
}

function runtimeConfig(
  config: ResolvedAssayConfig,
  options: BuildFoundryConfigOptions,
): RuntimeOptions {
  if (config.runtime.mode !== "isolated") return { mode: "embedded" };
  if (options.workspace === undefined || options.workspace.trim() === "") {
    throw new AssayError({
      code: "CONFIG_INVALID",
      message: "Isolated runtime requires a workspace path",
    });
  }
  return {
    mode: "isolated",
    workspace: { path: options.workspace, readOnly: true },
    ...(config.runtime.containerCommand === undefined
      ? {}
      : { containerCommand: config.runtime.containerCommand }),
    ...(hasBrokeredTools(config)
      ? { broker: { mode: "host" as const } }
      : {}),
  };
}

function vertexPlugin(config: ResolvedAssayConfig): FoundryPlugin[] {
  const settings = config.runtime.vertex;
  if (settings === undefined) return [];
  return [
    vertex({
      ...(settings.project === undefined ? {} : { project: settings.project }),
      ...(settings.location === undefined ? {} : { location: settings.location }),
      ...(settings.providerID === undefined ? {} : { providerID: settings.providerID }),
      ...(settings.keyFilename === undefined ? {} : { keyFilename: settings.keyFilename }),
      ...(settings.canonical === undefined ? {} : { canonical: settings.canonical }),
    }),
  ];
}

/** Builds the Foundry configuration used by the review engine. */
export function buildFoundryConfig(
  config: ResolvedAssayConfig,
  plugins: readonly FoundryPlugin[] = [],
  options: BuildFoundryConfigOptions = {},
): FoundryConfig {
  const fallback = toConcrete(config.review.modelChains.find[0]!);
  const allPlugins = [...plugins, ...vertexPlugin(config)];
  return {
    modelPolicy: defineModelPolicy({
      tiers: { fast: fallback, balanced: fallback, powerful: fallback },
      defaultTier: "balanced",
    }),
    modelSets: defineModelSets({
      [FIND_MODEL_SET]: config.review.modelChains.find.map(toConcrete),
      [VERIFY_MODEL_SET]: config.review.modelChains.verify.map(toConcrete),
      [SUMMARIZE_MODEL_SET]: config.review.modelChains.summarize.map(toConcrete),
    }),
    agents: buildAgents(config),
    ...(allPlugins.length === 0 ? {} : { plugins: allPlugins }),
    runtime: runtimeConfig(config, options),
    validateModels: true,
  };
}

const FIND_WORKFLOW_SHARE = 0.7;
const FINDER_STAGE_SHARE = 0.5;
const FINDER_DURATION_SHARE = 0.6;
const SUGGESTION_WORKFLOW_SHARE = 0.15;
const SUMMARY_WORKFLOW_SHARE = 0.15;

function scaleBudget(budget: Budget, fraction: number, duration: boolean): Budget {
  return {
    maxCost: (budget.maxCost ?? 0) * fraction,
    maxTokens: Math.max(1, Math.floor((budget.maxTokens ?? 1) * fraction)),
    maxTurns: Math.max(1, Math.floor((budget.maxTurns ?? 1) * fraction)),
    ...(duration && budget.maxDurationMs !== undefined
      ? { maxDurationMs: Math.max(1, Math.floor(budget.maxDurationMs * fraction)) }
      : {}),
  };
}

/** The find and verify workflow budget; the summary keeps its own share. */
export function budgetFromLimits(config: ResolvedAssayConfig): Budget {
  const limits = config.limits;
  return scaleBudget(
    {
      maxCost: limits.maxCostUsd,
      maxTokens: limits.maxTokens,
      maxTurns: limits.maxTurns,
      maxDurationMs: limits.timeoutMs,
    },
    FIND_WORKFLOW_SHARE,
    true,
  );
}

/** Reserves half the find workflow for verification by capping each finder. */
export function finderStepBudget(config: ResolvedAssayConfig): Budget {
  const find = budgetFromLimits(config);
  const share = FINDER_STAGE_SHARE / config.review.finders;
  return {
    maxCost: (find.maxCost ?? 0) * share,
    maxTokens: Math.max(1, Math.floor((find.maxTokens ?? 1) * share)),
    maxTurns: Math.max(1, Math.floor((find.maxTurns ?? 1) * share)),
    ...(find.maxDurationMs === undefined
      ? {}
      : { maxDurationMs: Math.floor(find.maxDurationMs * FINDER_DURATION_SHARE) }),
  };
}

/** The suggestion workflow gets its own 15% share. */
export function suggestionBudgetFromLimits(config: ResolvedAssayConfig): Budget {
  const limits = config.limits;
  return scaleBudget(
    {
      maxCost: limits.maxCostUsd,
      maxTokens: limits.maxTokens,
      maxTurns: limits.maxTurns,
      maxDurationMs: limits.timeoutMs,
    },
    SUGGESTION_WORKFLOW_SHARE,
    true,
  );
}

/** The separate summary workflow gets the remaining 15% share. */
export function summaryBudgetFromLimits(config: ResolvedAssayConfig): Budget {
  const limits = config.limits;
  return scaleBudget(
    {
      maxCost: limits.maxCostUsd,
      maxTokens: limits.maxTokens,
      maxTurns: limits.maxTurns,
      maxDurationMs: limits.timeoutMs,
    },
    SUMMARY_WORKFLOW_SHARE,
    true,
  );
}

/** Builds the concurrent find and independent verify workflow. */
export function buildFindWorkflow(
  config: ResolvedAssayConfig,
  workspace?: string,
  hiddenFiles: readonly CredentialFinding[] = [],
  omittedDirectories: readonly string[] = [],
): WorkflowDescriptor {
  const finderCount = config.review.finders;
  const finderSteps = Array.from({ length: finderCount }, (_, index) => ({
    id: `finder-${index + 1}`,
    agent: FINDER_AGENT,
    consumes: ["context"],
    produces: {
      name: `findings-${index + 1}`,
      schema: z.array(findingDraftSchema).max(200),
    },
    prompt: (ctx: { artifacts: Readonly<Record<string, unknown>> }) =>
      finderPrompt(
        ctx.artifacts.context as PromptContext,
        config,
        index + 1,
        finderCount,
      ),
    budget: finderStepBudget(config),
    ...(config.runtime.mode === "isolated"
      ? {
          capabilities: (ctx: Pick<WorkflowContext, "input">) =>
            stageCapabilities(config, stageGuardFor(config, "find").tools, ctx),
        }
      : {}),
    retry: REVIEW_RETRY,
    continueOnError: true,
  }));
  const verificationItems = (ctx: {
    artifacts: Readonly<Record<string, unknown>>;
  }): VerificationItem[] => {
    const finders = finderResults(config, ctx.artifacts);
    const groups = groupFinderResults(finders);
    const completed = finders.filter((finder) => finder.drafts !== undefined).length;
    return groups.map((group) => ({
      key: group.key,
      draft: group.draft,
      raisedBy: new Set(group.sources.map((source) => source.finder)).size,
      finderCount: completed,
    }));
  };

  const verifierCapabilities = isolatedCapabilities(
    config,
    stageGuardFor(config, "verify").tools,
    workspace,
  );

  return defineWorkflow({
    id: "assay-find",
    inputs: ["context"],
    steps: [
      { id: "finders", type: "parallel", steps: finderSteps },
      {
        id: "verification",
        type: "forEach",
        items: verificationItems,
        produces: { name: "verification-results" },
        concurrency: config.review.verifierConcurrency,
        steps: [
          {
            id: "verifier",
            agent: VERIFIER_AGENT,
            produces: { name: "verdict", schema: verifierVerdictSchema },
            prompt: (ctx: { item?: unknown }) => {
              const item = ctx.item as VerificationItem;
              return verifierPrompt(
                item.draft,
                config.review.verifyMode,
                config,
                hiddenFiles,
                omittedDirectories,
                { raisedBy: item.raisedBy, finders: item.finderCount },
              );
            },
            ...(verifierCapabilities === undefined
              ? {}
              : { capabilities: verifierCapabilities }),
            retry: REVIEW_RETRY,
            continueOnError: true,
          },
        ],
      },
    ],
    output: ["verification-results"],
  });
}

/** Builds the suggestion authoring/vetting workflow over eligible findings. */
export function buildSuggestionWorkflow(
  config: ResolvedAssayConfig,
  hiddenFiles: readonly CredentialFinding[] = [],
  omittedDirectories: readonly string[] = [],
): WorkflowDescriptor {
  return defineWorkflow({
    id: "assay-suggest",
    inputs: ["suggestions"],
    steps: [
      {
        id: "suggestions",
        type: "forEach",
        items: (ctx: { artifacts: Readonly<Record<string, unknown>> }) =>
          (ctx.artifacts.suggestions as SuggestionItem[] | undefined) ?? [],
        produces: { name: "suggestion-results" },
        concurrency: config.review.suggestions.concurrency,
        steps: [
          {
            id: "suggester",
            agent: SUGGESTION_AGENT,
            produces: { name: "decision", schema: suggestionDecisionSchema },
            prompt: (ctx: { item?: unknown }) => {
              const item = ctx.item as SuggestionItem;
              return suggestionPrompt({
                finding: item.finding,
                candidate: item.candidate,
                diffExcerpt: item.diffExcerpt,
                styleContext: item.styleContext,
                config,
                hiddenFiles,
                omittedDirectories,
              });
            },
            ...(config.runtime.mode === "isolated"
              ? {
                  capabilities: (ctx: Pick<WorkflowContext, "input">) =>
                    stageCapabilities(config, stageGuardFor(config, "suggest").tools, ctx),
                }
              : {}),
            retry: REVIEW_RETRY,
            continueOnError: true,
          },
        ],
      },
    ],
    output: ["suggestion-results"],
  });
}

/** Builds the follow-up summary workflow over host-deduped findings. */
export function buildSummaryWorkflow(config: ResolvedAssayConfig): WorkflowDescriptor {
  return defineWorkflow({
    id: "assay-summary",
    inputs: ["review"],
    steps: [
      {
        id: "summarize",
        agent: SUMMARIZER_AGENT,
        consumes: ["review"],
        produces: { name: "summary", schema: summaryDraftSchema },
        prompt: (ctx: { artifacts: Readonly<Record<string, unknown>> }) =>
          summarizerPrompt(
            ctx.artifacts.review as Parameters<typeof summarizerPrompt>[0],
          ),
        ...(config.runtime.mode === "isolated"
          ? {
              capabilities: (ctx: Pick<WorkflowContext, "input">) =>
                stageCapabilities(config, STAGE_GUARDS.summarizer.tools, ctx),
            }
          : {}),
        retry: REVIEW_RETRY,
        continueOnError: true,
      },
    ],
  });
}
