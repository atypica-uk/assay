import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { findingDraftSchema } from "../contracts/review.js";
import { AssayError } from "../errors.js";
import {
  isModelPresetName,
  MODEL_PRESET_NAMES,
  MODEL_PRESETS,
  presetFamilyProvider,
  type ModelPresetName,
} from "../review/presets.js";
import { formatIssues } from "../zodError.js";

const envName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]*$/, "must be an environment variable name");

const httpUrl = z
  .url()
  .refine(
    (value) => value.startsWith("https://") || value.startsWith("http://"),
    "must use http or https",
  );

const relativePath = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => !path.isAbsolute(value), "must be a relative path")
  .refine(
    (value) => !value.split("/").includes("..") && !value.includes("\\"),
    "must not contain traversal or backslashes",
  );

const modelSchema = z.strictObject({
  provider: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9._-]*$/, "must be a provider id"),
  model: z.string().min(1).max(200),
  variant: z.string().min(1).max(100).optional(),
});

/** One configured provider/model/variant reference. */
export type AssayModel = z.infer<typeof modelSchema>;

const modelChainSchema = z
  .array(modelSchema)
  .min(1)
  .max(8)
  .superRefine((models, context) => {
    const seen = new Set<string>();
    for (const [index, model] of models.entries()) {
      const key = `${model.provider}\u0000${model.model}\u0000${model.variant ?? ""}`;
      if (seen.has(key)) {
        context.addIssue({
          code: "custom",
          path: [index],
          message: `duplicate model "${model.provider}/${model.model}${model.variant === undefined ? "" : `@${model.variant}`}"`,
        });
      }
      seen.add(key);
    }
  });

/** Ordered fallback chains per review stage. */
export const modelChainsSchema = z.strictObject({
  find: modelChainSchema.optional(),
  verify: modelChainSchema.optional(),
  summarize: modelChainSchema.optional(),
});
export type ModelChains = z.infer<typeof modelChainsSchema>;

const providerSchema = z.strictObject({
  baseUrl: httpUrl.optional(),
  apiKeyEnv: envName.optional(),
  includeUsage: z.boolean().optional(),
});

const vertexSchema = z.strictObject({
  project: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/, "must be a GCP project id")
    .optional(),
  location: z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/, "must be a Vertex location")
    .optional(),
  providerID: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9._-]*$/, "must be a provider id")
    .optional(),
  keyFilename: z
    .string()
    .min(1)
    .max(4096)
    .refine((value) => value.trim().length > 0, "must not be blank")
    .refine((value) => path.isAbsolute(value), "must be an absolute path")
    .optional(),
  canonical: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, "must be a provider id")
    .optional(),
});

const runtimeSchema = z.strictObject({
  mode: z.enum(["embedded", "isolated"]).default("embedded"),
  containerCommand: z.string().min(1).max(512).optional(),
  vertex: vertexSchema.optional(),
});

/** Defaults and hard bounds for one review run. */
export const limitsSchema = z.strictObject({
  maxFiles: z.number().int().min(1).max(5_000).default(200),
  maxDiffBytes: z.number().int().min(1).max(20_000_000).default(1_000_000),
  maxTurns: z.number().int().min(1).max(2_000).default(300),
  maxTokens: z.number().int().min(1).max(20_000_000).default(2_000_000),
  maxCostUsd: z.number().min(0).max(1_000).default(20),
  timeoutMs: z.number().int().min(1_000).max(86_400_000).default(2_700_000),
});

const limitsOverrideSchema = z.strictObject({
  maxFiles: z.number().int().min(1).max(5_000).optional(),
  maxDiffBytes: z.number().int().min(1).max(20_000_000).optional(),
  maxTurns: z.number().int().min(1).max(2_000).optional(),
  maxTokens: z.number().int().min(1).max(20_000_000).optional(),
  maxCostUsd: z.number().min(0).max(1_000).optional(),
  timeoutMs: z.number().int().min(1_000).max(86_400_000).optional(),
});

const levelOverrideSchema = z.strictObject({
  finders: z.number().int().min(1).max(4).optional(),
  maxFindings: z.number().int().min(1).max(200).optional(),
  verifierConcurrency: z.number().int().min(1).max(16).optional(),
  limits: limitsOverrideSchema.optional(),
  models: modelChainsSchema.optional(),
});

const levelsSchema = z.strictObject({
  quick: levelOverrideSchema.optional(),
  standard: levelOverrideSchema.optional(),
  deep: levelOverrideSchema.optional(),
});

const pricingSchema = z.strictObject({
  input: z.number().min(0).max(100_000),
  output: z.number().min(0).max(100_000),
  cache: z
    .strictObject({
      read: z.number().min(0).max(100_000).optional(),
      write: z.number().min(0).max(100_000).optional(),
    })
    .optional(),
});

const declaredModelSchema = z.strictObject({
  id: z.string().min(1).max(200),
  variants: z.array(z.string().min(1).max(100)).max(100).optional(),
  pricing: pricingSchema.optional(),
});

const modelMetadataSchema = z.record(
  z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9._-]*$/, "must be a provider id"),
  z.array(declaredModelSchema).max(1_000),
);

const criterionId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "must be a lowercase criterion id");

const customCriterionSchema = z.strictObject({
  id: criterionId,
  name: z.string().min(1).max(100),
  summary: z.string().min(1).max(200),
  prompt: z.string().min(1).max(4_000),
  severityGuidance: z.string().min(1).max(1_000),
  exampleFinding: findingDraftSchema,
});

const suggestionsSchema = z.strictObject({
  enabled: z.boolean().default(true),
  maxCount: z.number().int().min(0).max(50).default(10),
  maxReplacementChars: z.number().int().min(1).max(20_000).default(4_000),
  concurrency: z.number().int().min(1).max(16).default(4),
});

const reviewSchema = z.strictObject({
  level: z.enum(["auto", "quick", "standard", "deep"]).default("standard"),
  levels: levelsSchema.optional(),
  criteria: z.array(criterionId).min(1).max(32).optional(),
  customCriteria: z.array(customCriterionSchema).max(20).default([]),
  maxFindings: z.number().int().min(1).max(200).optional(),
  finders: z.number().int().min(1).max(4).optional(),
  verifierConcurrency: z.number().int().min(1).max(16).optional(),
  modelChains: modelChainsSchema.optional(),
  verifierModel: modelSchema.optional(),
  verifyMode: z.enum(["verify", "refute"]).default("verify"),
  lowConfidenceThreshold: z.number().min(0).max(1).default(0.5),
  summarizerModel: modelSchema.optional(),
  policyFiles: z.array(relativePath).max(20).default([]),
  policyFile: relativePath.optional(),
  reconcilePriorThreads: z.boolean().default(true),
  suggestions: z.prefault(suggestionsSchema, {}),
});
export type ReviewConfig = z.infer<typeof reviewSchema>;

const prefetchSchema = z.strictObject({
  template: z.boolean().default(true),
  linkedIssues: z.boolean().default(true),
  priorThreads: z.boolean().default(true),
});

const githubSchema = z.strictObject({
  apiUrl: httpUrl.default("https://api.github.com"),
  graphqlUrl: httpUrl.optional(),
  tokenEnv: envName.default("GITHUB_TOKEN"),
  prefetch: z.prefault(prefetchSchema, {}),
});

const brokeredRepositorySchema = z
  .string()
  .min(3)
  .max(140)
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "must be owner/name")
  .refine((value) => {
    const [owner, repo] = value.split("/");
    return (
      owner !== undefined &&
      repo !== undefined &&
      owner !== "." &&
      owner !== ".." &&
      repo !== "." &&
      repo !== ".."
    );
  }, "must be owner/name");

const brokeredHostnameSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(
    /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/,
    "must be a lowercase exact hostname without a scheme, port, path or wildcard",
  )
  .refine((value) => !value.includes(".."), "must not contain consecutive dots");

const githubBrokeredStageSchema = z.strictObject({
  repositories: z.array(brokeredRepositorySchema).max(50).default([]),
});

const githubBrokeredSchema = z.strictObject({
  stages: z.prefault(
    z.strictObject({
      find: githubBrokeredStageSchema.optional(),
      verify: githubBrokeredStageSchema.optional(),
      suggest: githubBrokeredStageSchema.optional(),
    }),
    {},
  ),
});

const httpGetBrokeredStageSchema = z.strictObject({
  hosts: z.array(brokeredHostnameSchema).min(1).max(50),
});

const httpGetBrokeredSchema = z.strictObject({
  stages: z.prefault(
    z.strictObject({
      find: httpGetBrokeredStageSchema.optional(),
      verify: httpGetBrokeredStageSchema.optional(),
      suggest: httpGetBrokeredStageSchema.optional(),
    }),
    {},
  ),
});

const brokeredToolsSchema = z.strictObject({
  github: z.prefault(githubBrokeredSchema, {}),
  httpGet: z.prefault(httpGetBrokeredSchema, {}),
});

const displaySchema = z.strictObject({
  cost: z.boolean().default(false),
  models: z.boolean().default(false),
  pipeline: z.boolean().default(false),
  refuted: z.boolean().default(false),
  confidence: z.boolean().default(false),
  evidence: z.enum(["collapsed", "open", "hidden"]).default("collapsed"),
  category: z.boolean().default(true),
  coverageNotes: z.enum(["body", "summaryOnly"]).default("body"),
});

/** What the posted review body and inline comments show. */
export type SubmitDisplay = z.infer<typeof displaySchema>;

const submitSchema = z.strictObject({
  display: z.prefault(displaySchema, {}),
  inlineComments: z.boolean().default(true),
  resolveThreads: z.boolean().default(true),
  dismissStaleReviews: z.boolean().default(true),
  replaceRequestedReviewers: z.boolean().default(false),
  labels: z.array(z.string().min(1).max(100)).max(50).default([]),
  reviewers: z.array(z.string().min(1).max(100)).max(20).default([]),
  teams: z
    .array(z.string().regex(/^[A-Za-z0-9._-]+$/, "must be a team slug"))
    .max(20)
    .default([]),
});

const pathsSchema = z.strictObject({
  workspace: z.string().min(1).max(4096).default("."),
});

const associationSchema = z.enum([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
  "CONTRIBUTOR",
  "FIRST_TIME_CONTRIBUTOR",
  "NONE",
  "MANNEQUIN",
]);

const accessSchema = z.strictObject({
  publicRepositories: z.boolean().default(true),
  privateRepositories: z.boolean().default(true),
  forkPullRequests: z.boolean().default(false),
  dependabot: z.boolean().default(false),
  triggerLabels: z
    .array(
      z
        .string()
        .min(1)
        .max(100)
        .refine((value) => value.trim().length > 0, "must not be blank"),
    )
    .max(50)
    .default([]),
  allowedAssociations: z.array(associationSchema).max(10).default([
    "OWNER",
    "MEMBER",
    "COLLABORATOR",
  ]),
  authors: z.array(z.string().min(1).max(100)).max(200).default([]),
  organizations: z
    .array(z.string().regex(/^[A-Za-z0-9-]+$/, "must be a GitHub organization login"))
    .max(50)
    .default([]),
  teams: z
    .array(
      z
        .string()
        .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, "must be org/team-slug"),
    )
    .max(50)
    .default([]),
});

const validPresetChoices = MODEL_PRESET_NAMES.join(", ");

const modelPresetSchema = z
  .string()
  .superRefine((value, context) => {
    if (!MODEL_PRESET_NAMES.includes(value as ModelPresetName)) {
      context.addIssue({
        code: "custom",
        message: `unknown model preset "${value}"; valid presets: ${validPresetChoices}`,
      });
    }
  })
  .transform((value) => value as ModelPresetName);

/** The strict Assay configuration schema. */
export const assayConfigSchema = z
  .strictObject({
    version: z.literal(1),
    model: modelSchema.optional(),
    modelPreset: modelPresetSchema.optional(),
    modelMetadata: modelMetadataSchema.optional(),
    provider: providerSchema.optional(),
    runtime: z.prefault(runtimeSchema, {}),
    review: z.prefault(reviewSchema, {}),
    limits: z.prefault(limitsSchema, {}),
    github: z.prefault(githubSchema, {}),
    brokeredTools: z.prefault(brokeredToolsSchema, {}),
    paths: z.prefault(pathsSchema, {}),
    access: z.prefault(accessSchema, {}),
    submit: z.prefault(submitSchema, {}),
  })
  .superRefine((config, context) => {
    if (config.model === undefined && config.modelPreset === undefined) {
      context.addIssue({
        code: "custom",
        path: ["model"],
        message: "Configure model or modelPreset (model is required without a preset)",
      });
    }
    if (config.model !== undefined && config.modelPreset !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["modelPreset"],
        message: "Set either model or modelPreset, not both",
      });
    }
    if (
      config.model === undefined &&
      config.modelPreset !== undefined &&
      isModelPresetName(config.modelPreset)
    ) {
      const family = MODEL_PRESETS[config.modelPreset].family;
      if (presetFamilyProvider(config.runtime, family) === undefined) {
        context.addIssue({
          code: "custom",
          path: ["modelPreset"],
          message: `modelPreset "${config.modelPreset}" cannot be served by the configured runtime; valid presets: ${validPresetChoices}`,
        });
      }
    }
    if (config.runtime.vertex !== undefined && config.runtime.mode !== "isolated") {
      context.addIssue({
        code: "custom",
        path: ["runtime", "vertex"],
        message: "runtime.vertex requires runtime.mode to be isolated",
      });
    }
    if (config.runtime.containerCommand !== undefined && config.runtime.mode !== "isolated") {
      context.addIssue({
        code: "custom",
        path: ["runtime", "containerCommand"],
        message: "runtime.containerCommand requires runtime.mode to be isolated",
      });
    }
    const githubStages = Object.values(config.brokeredTools.github.stages).filter(
      (stage) => stage !== undefined,
    );
    const httpStages = Object.values(config.brokeredTools.httpGet.stages).filter(
      (stage) => stage !== undefined,
    );
    if ((githubStages.length > 0 || httpStages.length > 0) && config.runtime.mode !== "isolated") {
      context.addIssue({
        code: "custom",
        path: ["brokeredTools"],
        message: "brokeredTools require runtime.mode to be isolated",
      });
    }
    if (githubStages.length > 0 && config.github.apiUrl !== "https://api.github.com") {
      context.addIssue({
        code: "custom",
        path: ["brokeredTools", "github"],
        message: "brokeredTools.github requires github.apiUrl to be https://api.github.com",
      });
    }
  });

/** A validated Assay configuration with defaults applied. */
export type AssayConfig = z.infer<typeof assayConfigSchema>;
/** The effective review limits. */
export type AssayLimits = z.infer<typeof limitsSchema>;

/** A validated configuration and the absolute paths resolved from its location. */
export interface LoadedConfig {
  path: string;
  directory: string;
  workspace: string;
  config: AssayConfig;
}

/** Resolution options for a workspace override. */
export interface ResolveConfigOptions {
  /** Replace paths.workspace for this resolution. */
  workspace?: string;
  /** Base directory for a relative workspace override; defaults to process.cwd(). */
  workspaceCwd?: string;
}

/** Options for loading a configuration file. */
export interface LoadConfigOptions {
  /** Replace paths.workspace; relative values resolve from the load cwd. */
  workspace?: string;
}

function invalid(message: string, details?: unknown, cause?: unknown): never {
  throw new AssayError({ code: "CONFIG_INVALID", message, details, cause });
}

function parseConfigFile(file: string, text: string): unknown {
  const extension = path.extname(file).toLowerCase();
  if (extension === ".yaml" || extension === ".yml") {
    try {
      return parseYaml(text);
    } catch (error) {
      invalid(`Configuration is not valid YAML: ${file}`, undefined, error);
    }
  }
  if (extension === ".json") {
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      invalid(`Configuration is not valid JSON: ${file}`, undefined, error);
    }
  }
  invalid(`Configuration must be a .json, .yaml or .yml file: ${file}`);
}

/** A parsed configuration file before schema defaults and workspace resolution. */
export interface ConfigDocument {
  path: string;
  directory: string;
  raw: unknown;
}

/** Reads and parses a configuration file without applying schema defaults. */
export function readConfigDocument(
  file: string,
  cwd: string = process.cwd(),
): ConfigDocument {
  const configPath = path.resolve(cwd, file);
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AssayError({
        code: "CONFIG_MISSING",
        message: `Configuration file not found: ${configPath}`,
        cause: error,
      });
    }
    invalid(`Configuration file could not be read: ${configPath}`, undefined, error);
  }
  return {
    path: configPath,
    directory: path.dirname(configPath),
    raw: parseConfigFile(configPath, text),
  };
}

/** Validates a parsed configuration object and resolves its workspace. */
export function resolveConfig(
  raw: unknown,
  configPath: string,
  directory: string = path.dirname(configPath),
  options: ResolveConfigOptions = {},
): LoadedConfig {
  const parsed = assayConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AssayError({
      code: "CONFIG_INVALID",
      message: `Configuration is invalid: ${configPath}\n${formatIssues(parsed.error)
        .map((line) => `  ${line}`)
        .join("\n")}`,
      details: formatIssues(parsed.error),
    });
  }

  const override = options.workspace;
  if (override !== undefined && override.trim() === "") {
    invalid("Workspace override must not be blank");
  }
  const workspace =
    override === undefined
      ? path.resolve(directory, parsed.data.paths.workspace)
      : path.resolve(options.workspaceCwd ?? process.cwd(), override);
  const label = override === undefined ? "Configured workspace" : "Workspace";
  let stats;
  try {
    stats = statSync(workspace);
  } catch (error) {
    invalid(`${label} does not exist: ${workspace}`, undefined, error);
  }
  if (!stats.isDirectory()) {
    invalid(`${label} is not a directory: ${workspace}`);
  }
  const keyFilename = parsed.data.runtime.vertex?.keyFilename;
  if (keyFilename !== undefined) {
    const relative = path.relative(workspace, path.resolve(keyFilename));
    if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
      invalid("runtime.vertex.keyFilename must be outside the configured workspace");
    }
  }

  return { path: configPath, directory, workspace, config: parsed.data };
}

/** Loads, parses and validates an Assay configuration file. */
export function loadConfig(
  file: string,
  cwd: string = process.cwd(),
  options: LoadConfigOptions = {},
): LoadedConfig {
  const document = readConfigDocument(file, cwd);
  return resolveConfig(document.raw, document.path, document.directory, {
    ...(options.workspace === undefined
      ? {}
      : { workspace: options.workspace, workspaceCwd: cwd }),
  });
}
