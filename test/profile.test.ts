import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assayConfigSchema, limitsSchema, type AssayModel } from "../src/config/config.js";
import { loadContext, type ChangedFile, type ReviewContext } from "../src/context/context.js";
import { AssayError } from "../src/errors.js";
import {
  buildAgents,
  buildFoundryConfig,
  FIND_MODEL_SET,
  SUMMARIZE_MODEL_SET,
  VERIFY_MODEL_SET,
} from "../src/review/foundry/workflow.js";
import { resolveReviewProfile } from "../src/review/profile.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const context = loadContext({
  fixture: path.join(repoRoot, "fixtures/pr-basic"),
  limits: limitsSchema.parse({}),
});

function model(provider: string, id: string, variant?: string): AssayModel {
  return {
    provider,
    model: id,
    ...(variant === undefined ? {} : { variant }),
  };
}

function config(overrides: Record<string, unknown> = {}) {
  return assayConfigSchema.parse({
    version: 1,
    model: model("base", "base-model"),
    ...overrides,
  });
}

function changedFiles(count: number): ChangedFile[] {
  return Array.from({ length: count }, (_, index) => ({
    path: `src/file-${index}.ts`,
    status: "modified" as const,
    additions: 1,
    deletions: 0,
    binary: false,
  }));
}

describe("review profile", () => {
  it("resolves standard defaults and independent stage chains", () => {
    const base = resolveReviewProfile(
      config({
        review: {
          modelChains: {
            find: [model("a", "one"), model("b", "two")],
            verify: [model("c", "three")],
          },
        },
      }),
    );
    expect(base.level).toBe("standard");
    expect(base.config.review.finders).toBe(2);
    expect(base.config.review.maxFindings).toBe(50);
    expect(base.config.review.verifierConcurrency).toBe(4);
    expect(base.config.review.modelChains).toEqual({
      find: [model("a", "one"), model("b", "two")],
      verify: [model("c", "three")],
      summarize: [model("base", "base-model")],
    });

    const aliases = resolveReviewProfile(
      config({
        review: {
          verifierModel: model("v", "verifier"),
          summarizerModel: model("s", "summary"),
        },
      }),
    );
    expect(aliases.config.review.modelChains.verify).toEqual([model("v", "verifier")]);
    expect(aliases.config.review.modelChains.summarize).toEqual([model("s", "summary")]);
  });

  it("builds ordered Foundry model sets for each stage", () => {
    const resolved = resolveReviewProfile(
      config({
        review: {
          modelChains: {
            find: [model("a", "one"), model("b", "two")],
            verify: [model("c", "three"), model("d", "four")],
          },
        },
      }),
    );
    const foundryConfig = buildFoundryConfig(resolved.config);
    expect(foundryConfig.modelSets).toEqual({
      [FIND_MODEL_SET]: [
        { providerID: "a", modelID: "one" },
        { providerID: "b", modelID: "two" },
      ],
      [VERIFY_MODEL_SET]: [
        { providerID: "c", modelID: "three" },
        { providerID: "d", modelID: "four" },
      ],
      [SUMMARIZE_MODEL_SET]: [{ providerID: "base", modelID: "base-model" }],
    });
    const agents = buildAgents(resolved.config);
    expect(agents.map((agent) => agent.model)).toEqual([
      { set: FIND_MODEL_SET },
      { set: VERIFY_MODEL_SET },
      { set: VERIFY_MODEL_SET },
      { set: SUMMARIZE_MODEL_SET },
    ]);
  });

  it("wires the Vertex plugin and read-only workspace in isolated mode", () => {
    const resolved = resolveReviewProfile(
      config({
        runtime: {
          mode: "isolated",
          vertex: {
            project: "test-project",
            location: "europe-west4",
            providerID: "google-vertex",
          },
        },
      }),
    );
    const foundryConfig = buildFoundryConfig(resolved.config, [], {
      workspace: "/repo",
    });
    expect(foundryConfig.runtime).toEqual({
      mode: "isolated",
      workspace: { path: "/repo", readOnly: true },
    });
    expect(foundryConfig.plugins).toHaveLength(1);
    expect(foundryConfig.plugins?.[0]?.id).toBe("atypica.vertex");
    const route = foundryConfig.plugins?.[0]?.providerRoutes?.[0];
    expect(route?.providerID).toBe("google-vertex");
    expect(route?.baseURL).toBe("https://europe-west4-aiplatform.googleapis.com");
    expect(route?.canonical).toBe("google-vertex");

    expect(buildFoundryConfig(resolveReviewProfile(config()).config).runtime).toEqual({
      mode: "embedded",
    });

    const missingWorkspace = resolveReviewProfile(
      config({ runtime: { mode: "isolated" } }),
    );
    expect(() => buildFoundryConfig(missingWorkspace.config)).toThrow(
      "Isolated runtime requires a workspace path",
    );
  });

  it("validates variants in level overrides that are not selected", () => {
    const settings = config({
      model: model("test", "base"),
      modelMetadata: { test: [{ id: "other", variants: ["high"] }] },
      review: {
        level: "standard",
        levels: {
          deep: { models: { find: [model("test", "other", "bogus")] } },
        },
      },
    });
    expect(() => resolveReviewProfile(settings)).toThrow('Unknown variant "bogus"');
  });

  it("applies review level presets and narrow-only overrides", () => {
    const quick = resolveReviewProfile(config({ review: { level: "quick" } }));
    expect(quick.level).toBe("quick");
    expect(quick.config.review.finders).toBe(1);
    expect(quick.config.review.maxFindings).toBe(25);
    expect(quick.config.review.verifierConcurrency).toBe(2);
    expect(quick.config.limits).toMatchObject({
      maxTurns: 150,
      maxTokens: 1_000_000,
      maxCostUsd: 10,
      timeoutMs: 1_350_000,
    });

    const deep = resolveReviewProfile(config({ review: { level: "deep" } }));
    expect(deep.config.review.finders).toBe(4);
    expect(deep.config.review.maxFindings).toBe(100);
    expect(deep.config.review.verifierConcurrency).toBe(8);
    expect(deep.config.limits.maxTurns).toBe(300);

    const narrowed = resolveReviewProfile(
      config({
        limits: { maxTokens: 500_000 },
        review: {
          level: "quick",
          finders: 3,
          levels: { quick: { limits: { maxTokens: 9_000_000 }, verifierConcurrency: 1 } },
        },
      }),
    );
    expect(narrowed.config.review.finders).toBe(3);
    expect(narrowed.config.review.verifierConcurrency).toBe(1);
    expect(narrowed.config.limits.maxTokens).toBe(500_000);
  });

  it("selects auto levels from PR size, risk and draft state", () => {
    const level = (ctx: ReviewContext) =>
      resolveReviewProfile(config({ review: { level: "auto" } }), ctx).level;

    expect(level(context)).toBe("quick");
    expect(level({ ...context, pr: { ...context.pr, draft: true } })).toBe("quick");
    expect(level({ ...context, files: changedFiles(10) })).toBe("standard");
    expect(
      level({
        ...context,
        sensitiveFiles: [{ path: ".env", reason: "environment file" }],
      }),
    ).toBe("deep");
    expect(level({ ...context, files: changedFiles(41) })).toBe("deep");
    expect(level({ ...context, diff: "x".repeat(150_001) })).toBe("deep");
    expect(level({ ...context, degraded: ["commits: failed"] })).toBe("standard");
  });

  it("allows level-specific model mixes and a single per-run override", () => {
    const withLevelMix = resolveReviewProfile(
      config({
        review: {
          level: "deep",
          levels: {
            deep: {
              models: {
                find: [model("deep", "finder")],
                verify: [model("deep", "verifier")],
              },
            },
          },
        },
      }),
    );
    expect(withLevelMix.config.review.modelChains.find).toEqual([model("deep", "finder")]);
    expect(withLevelMix.config.review.modelChains.verify).toEqual([model("deep", "verifier")]);

    const overridden = resolveReviewProfile(
      config({
        review: {
          level: "standard",
          modelChains: {
            find: [model("a", "one"), model("b", "two")],
            verify: [model("c", "three")],
          },
        },
      }),
      context,
      { modelOverride: model("local", "dev-model") },
    );
    expect(overridden.config.review.modelChains).toEqual({
      find: [model("local", "dev-model")],
      verify: [model("local", "dev-model")],
      summarize: [model("local", "dev-model")],
    });
  });

  it("validates variants against declared model metadata", () => {
    const valid = resolveReviewProfile(
      config({
        modelMetadata: { anthropic: [{ id: "claude", variants: ["high"] }] },
        review: { modelChains: { find: [model("anthropic", "claude", "high")] } },
      }),
    );
    expect(valid.config.review.modelChains.find[0]!.variant).toBe("high");

    for (const settings of [
      config({
        modelMetadata: { anthropic: [{ id: "claude", variants: ["low"] }] },
        review: { modelChains: { find: [model("anthropic", "claude", "high")] } },
      }),
      config({ review: { modelChains: { find: [model("anthropic", "claude", "high")] } } }),
    ]) {
      try {
        resolveReviewProfile(settings);
        throw new Error("expected rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(AssayError);
        expect((error as AssayError).code).toBe("CONFIG_INVALID");
      }
    }

    expect(
      assayConfigSchema.safeParse({
        version: 1,
        model: model("base", "base-model"),
        review: {
          modelChains: {
            find: [model("a", "one"), model("a", "one")],
          },
        },
      }).success,
    ).toBe(false);
  });

  it("resolves preset chains without a model", () => {
    const resolved = resolveReviewProfile(
      assayConfigSchema.parse({ version: 1, modelPreset: "anthropic/balanced" }),
    );
    expect(resolved.config.review.modelChains).toEqual({
      find: [model("anthropic", "claude-opus-5-5")],
      verify: [model("anthropic", "claude-sonnet-5-5")],
      summarize: [model("anthropic", "claude-haiku-5-5")],
    });
  });

  it("lets one stage override a preset while the others stay on it", () => {
    const viaChain = resolveReviewProfile(
      assayConfigSchema.parse({
        version: 1,
        modelPreset: "anthropic/economy",
        review: { modelChains: { verify: [model("other", "verifier")] } },
      }),
    );
    expect(viaChain.config.review.modelChains).toEqual({
      find: [model("anthropic", "claude-sonnet-5-5")],
      verify: [model("other", "verifier")],
      summarize: [model("anthropic", "claude-haiku-5-5")],
    });

    const viaAlias = resolveReviewProfile(
      assayConfigSchema.parse({
        version: 1,
        modelPreset: "anthropic/economy",
        review: { verifierModel: model("other", "verifier") },
      }),
    );
    expect(viaAlias.config.review.modelChains).toEqual({
      find: [model("anthropic", "claude-sonnet-5-5")],
      verify: [model("other", "verifier")],
      summarize: [model("anthropic", "claude-haiku-5-5")],
    });

    const viaLevel = resolveReviewProfile(
      assayConfigSchema.parse({
        version: 1,
        modelPreset: "anthropic/economy",
        review: { level: "deep", levels: { deep: { models: { find: [model("deep", "finder")] } } } },
      }),
    );
    expect(viaLevel.config.review.modelChains).toEqual({
      find: [model("deep", "finder")],
      verify: [model("anthropic", "claude-sonnet-5-5")],
      summarize: [model("anthropic", "claude-haiku-5-5")],
    });
  });

  it("replaces every preset chain with --model", () => {
    const resolved = resolveReviewProfile(
      assayConfigSchema.parse({ version: 1, modelPreset: "anthropic/balanced" }),
      context,
      { modelOverride: model("local", "dev-model") },
    );
    expect(resolved.config.review.modelChains).toEqual({
      find: [model("local", "dev-model")],
      verify: [model("local", "dev-model")],
      summarize: [model("local", "dev-model")],
    });
  });

  it("resolves preset chains to the isolated Vertex provider id", () => {
    const isolated = resolveReviewProfile(
      assayConfigSchema.parse({
        version: 1,
        modelPreset: "anthropic/balanced",
        runtime: {
          mode: "isolated",
          vertex: { project: "test-project", location: "global", providerID: "google-vertex" },
        },
      }),
    );
    expect(isolated.config.review.modelChains).toEqual({
      find: [model("google-vertex", "claude-opus-5-5")],
      verify: [model("google-vertex", "claude-sonnet-5-5")],
      summarize: [model("google-vertex", "claude-haiku-5-5")],
    });
  });
});
