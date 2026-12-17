import type {
  AssayConfig,
  AssayLimits,
  AssayModel,
  ModelChains,
  ReviewConfig,
} from "../config/config.js";
import type { ReviewContext } from "../context/context.js";
import { AssayError } from "../errors.js";
import { resolvePresetChains } from "./presets.js";

/** A concrete review level after `auto` resolution. */
export type ReviewLevel = "quick" | "standard" | "deep";

/** A review configuration with level defaults and concrete chains resolved. */
export interface ResolvedReviewConfig
  extends Omit<
    ReviewConfig,
    "level" | "finders" | "maxFindings" | "verifierConcurrency" | "modelChains"
  > {
  level: ReviewLevel;
  finders: number;
  maxFindings: number;
  verifierConcurrency: number;
  modelChains: {
    find: AssayModel[];
    verify: AssayModel[];
    summarize: AssayModel[];
  };
}

/** A runnable configuration after review level and model chain resolution. */
export interface ResolvedAssayConfig extends Omit<AssayConfig, "review"> {
  review: ResolvedReviewConfig;
}

export interface ReviewProfile {
  level: ReviewLevel;
  config: ResolvedAssayConfig;
}

export interface ResolveReviewProfileOptions {
  modelOverride?: AssayModel;
}

const LEVEL_PRESETS: Record<
  ReviewLevel,
  {
    finders: number;
    maxFindings: number;
    verifierConcurrency: number;
    limits?: Partial<AssayLimits>;
  }
> = {
  quick: {
    finders: 1,
    maxFindings: 25,
    verifierConcurrency: 2,
    limits: {
      maxTurns: 150,
      maxTokens: 1_000_000,
      maxCostUsd: 10,
      timeoutMs: 1_350_000,
    },
  },
  standard: { finders: 2, maxFindings: 50, verifierConcurrency: 4 },
  deep: { finders: 4, maxFindings: 100, verifierConcurrency: 8 },
};

function invalid(message: string): never {
  throw new AssayError({ code: "CONFIG_INVALID", message });
}

function narrowLimits(
  base: AssayLimits,
  ...overrides: Array<Partial<AssayLimits> | undefined>
): AssayLimits {
  const result = { ...base };
  for (const override of overrides) {
    if (override === undefined) continue;
    if (override.maxFiles !== undefined) result.maxFiles = Math.min(result.maxFiles, override.maxFiles);
    if (override.maxDiffBytes !== undefined) {
      result.maxDiffBytes = Math.min(result.maxDiffBytes, override.maxDiffBytes);
    }
    if (override.maxTurns !== undefined) result.maxTurns = Math.min(result.maxTurns, override.maxTurns);
    if (override.maxTokens !== undefined) {
      result.maxTokens = Math.min(result.maxTokens, override.maxTokens);
    }
    if (override.maxCostUsd !== undefined) {
      result.maxCostUsd = Math.min(result.maxCostUsd, override.maxCostUsd);
    }
    if (override.timeoutMs !== undefined) {
      result.timeoutMs = Math.min(result.timeoutMs, override.timeoutMs);
    }
  }
  return result;
}

function selectAutoLevel(context: ReviewContext | undefined): ReviewLevel {
  if (context === undefined) return "standard";
  if (context.pr.draft) return "quick";
  const diffBytes = Buffer.byteLength(context.diff, "utf8");
  const sensitive = context.sensitiveFiles?.length ?? 0;
  if (sensitive > 0 || context.files.length > 40 || diffBytes > 150_000) {
    return "deep";
  }
  if (
    context.files.length <= 5 &&
    diffBytes <= 20_000 &&
    (context.degraded?.length ?? 0) === 0
  ) {
    return "quick";
  }
  return "standard";
}

function baseChains(config: AssayConfig): {
  find: AssayModel[];
  verify: AssayModel[];
  summarize: AssayModel[];
} {
  if (config.modelPreset !== undefined) {
    return resolvePresetChains(config.modelPreset, config.runtime);
  }
  if (config.model === undefined) {
    invalid("Configure model or modelPreset");
  }
  return {
    find: [config.model],
    verify: [config.model],
    summarize: [config.model],
  };
}

function defaultChains(config: AssayConfig): {
  find: AssayModel[];
  verify: AssayModel[];
  summarize: AssayModel[];
} {
  const configured: ModelChains | undefined = config.review.modelChains;
  const base = baseChains(config);
  const find = configured?.find ?? base.find;
  const verify =
    configured?.verify ??
    (config.review.verifierModel === undefined
      ? base.verify
      : [config.review.verifierModel]);
  const summarize =
    configured?.summarize ??
    (config.review.summarizerModel === undefined
      ? base.summarize
      : [config.review.summarizerModel]);
  return { find, verify, summarize };
}

function validateChain(
  stage: string,
  chain: readonly AssayModel[],
  metadata: AssayConfig["modelMetadata"],
): void {
  if (chain.length === 0) invalid(`The ${stage} model chain must not be empty`);
  if (chain.length > 8) invalid(`The ${stage} model chain must have at most 8 models`);
  const seen = new Set<string>();
  for (const model of chain) {
    const key = `${model.provider}\u0000${model.model}\u0000${model.variant ?? ""}`;
    if (seen.has(key)) {
      invalid(
        `Duplicate model in the ${stage} chain: ${model.provider}/${model.model}${model.variant === undefined ? "" : `@${model.variant}`}`,
      );
    }
    seen.add(key);
    if (model.variant !== undefined) {
      const declared = metadata?.[model.provider]?.find((entry) => entry.id === model.model);
      if (declared === undefined) {
        invalid(
          `Variant "${model.variant}" on ${model.provider}/${model.model} cannot be validated: declare modelMetadata for that model`,
        );
      }
      if (!(declared.variants ?? []).includes(model.variant)) {
        invalid(
          `Unknown variant "${model.variant}" for ${model.provider}/${model.model}; declared variants: ${(declared.variants ?? []).join(", ") || "none"}`,
        );
      }
    }
  }
}

/** Resolves review level defaults, model chains, variants and narrow-only limits. */
export function resolveReviewProfile(
  config: AssayConfig,
  context?: ReviewContext,
  options: ResolveReviewProfileOptions = {},
): ReviewProfile {
  const level =
    config.review.level === "auto" ? selectAutoLevel(context) : config.review.level;
  const preset = LEVEL_PRESETS[level];
  const override = config.review.levels?.[level];
  const limits = narrowLimits(config.limits, preset.limits, override?.limits);
  const finders = config.review.finders ?? override?.finders ?? preset.finders;
  const maxFindings = config.review.maxFindings ?? override?.maxFindings ?? preset.maxFindings;
  const verifierConcurrency =
    config.review.verifierConcurrency ??
    override?.verifierConcurrency ??
    preset.verifierConcurrency;

  const base = defaultChains(config);
  const chains =
    options.modelOverride === undefined
      ? {
          find: override?.models?.find ?? base.find,
          verify: override?.models?.verify ?? base.verify,
          summarize: override?.models?.summarize ?? base.summarize,
        }
      : {
          find: [options.modelOverride],
          verify: [options.modelOverride],
          summarize: [options.modelOverride],
        };

  validateChain("find", chains.find, config.modelMetadata);
  validateChain("verify", chains.verify, config.modelMetadata);
  validateChain("summarize", chains.summarize, config.modelMetadata);
  for (const stage of ["find", "verify", "summarize"] as const) {
    const chain = config.review.modelChains?.[stage];
    if (chain !== undefined) validateChain(stage, chain, config.modelMetadata);
  }
  for (const [level, override] of Object.entries(config.review.levels ?? {})) {
    for (const stage of ["find", "verify", "summarize"] as const) {
      const chain = override?.models?.[stage];
      if (chain !== undefined) {
        validateChain(`levels.${level}.models.${stage}`, chain, config.modelMetadata);
      }
    }
  }
  for (const [stage, model] of [
    ["model", config.model],
    ["verifierModel", config.review.verifierModel],
    ["summarizerModel", config.review.summarizerModel],
  ] as const) {
    if (model !== undefined) validateChain(stage, [model], config.modelMetadata);
  }

  const resolved: ResolvedAssayConfig = {
    ...config,
    limits,
    review: {
      ...config.review,
      level,
      finders,
      maxFindings,
      verifierConcurrency,
      modelChains: {
        find: [...chains.find],
        verify: [...chains.verify],
        summarize: [...chains.summarize],
      },
    },
  };
  return { level, config: resolved };
}
