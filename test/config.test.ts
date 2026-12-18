import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/config.js";
import { AssayError } from "../src/errors.js";
import { resolveReviewProfile } from "../src/review/profile.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
let root: string | undefined;

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function temp(): string {
  root = mkdtempSync(path.join(tmpdir(), "assay-config-"));
  return root;
}

function write(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function expectCode(fn: () => unknown, code: AssayError["code"]): AssayError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AssayError);
    expect((error as AssayError).code).toBe(code);
    return error as AssayError;
  }
  throw new Error("expected an AssayError");
}

const MINIMAL = {
  version: 1,
  model: { provider: "anthropic", model: "claude-sonnet-5-5" },
};

describe("config", () => {
  it("applies defaults and resolves the workspace from the config directory", () => {
    const dir = temp();
    const workspace = path.join(dir, "repo");
    mkdirSync(workspace);
    const file = path.join(dir, "assay.json");
    write(file, JSON.stringify({ ...MINIMAL, paths: { workspace: "repo" } }));

    const loaded = loadConfig(file, dir);

    expect(loaded.path).toBe(file);
    expect(loaded.workspace).toBe(workspace);
    expect(loaded.config.limits).toEqual({
      maxFiles: 200,
      maxDiffBytes: 1_000_000,
      maxTurns: 300,
      maxTokens: 2_000_000,
      maxCostUsd: 20,
      timeoutMs: 2_700_000,
    });
    const resolved = resolveReviewProfile(loaded.config).config;
    expect(resolved.review.level).toBe("standard");
    expect(resolved.review.maxFindings).toBe(50);
    expect(resolved.review.finders).toBe(2);
    expect(resolved.review.verifierConcurrency).toBe(4);
    expect(loaded.config.review.verifyMode).toBe("verify");
    expect(loaded.config.review.lowConfidenceThreshold).toBe(0.5);
    expect(loaded.config.review.customCriteria).toEqual([]);
    expect(loaded.config.review.reconcilePriorThreads).toBe(true);
    expect(loaded.config.review.suggestions).toEqual({
      enabled: true,
      maxCount: 10,
      maxReplacementChars: 4_000,
      concurrency: 4,
    });
    expect(loaded.config.github).toEqual({
      apiUrl: "https://api.github.com",
      tokenEnv: "GITHUB_TOKEN",
      prefetch: { template: true, linkedIssues: true, priorThreads: true },
    });
    expect(loaded.config.brokeredTools).toEqual({
      github: { stages: {} },
      httpGet: { stages: {} },
    });
    expect(loaded.config.review.policyFiles).toEqual([]);
    expect(loaded.config.submit).toEqual({
      display: {
        cost: false,
        models: false,
        pipeline: false,
        refuted: false,
        held: false,
        confidence: false,
        evidence: "collapsed",
        category: true,
        coverageNotes: "body",
      },
      inlineComments: true,
      resolveThreads: true,
      dismissStaleReviews: true,
      replaceRequestedReviewers: false,
      labels: [],
      reviewers: [],
      teams: [],
    });
    expect(loaded.config.access).toEqual({
      publicRepositories: true,
      privateRepositories: true,
      forkPullRequests: false,
      dependabot: false,
      triggerLabels: [],
      allowedAssociations: ["OWNER", "MEMBER", "COLLABORATOR"],
      authors: [],
      organizations: [],
      teams: [],
    });
  });

  it("loads YAML and merges explicit limits", () => {
    const dir = temp();
    const file = path.join(dir, "assay.yaml");
    write(
      file,
      [
        "version: 1",
        "model:",
        "  provider: openrouter",
        "  model: vendor/model",
        "limits:",
        "  maxFiles: 10",
        "  maxCostUsd: 0.5",
        "",
      ].join("\n"),
    );

    const loaded = loadConfig(file, dir);
    expect(loaded.config.model?.provider).toBe("openrouter");
    expect(loaded.config.limits.maxFiles).toBe(10);
    expect(loaded.config.limits.maxCostUsd).toBe(0.5);
    expect(loaded.config.limits.maxTokens).toBe(2_000_000);
    expect(loaded.workspace).toBe(dir);
  });

  it("supports a workspace override including when the configured workspace is missing", () => {
    const dir = temp();
    const configDir = path.join(dir, "configs");
    const cwd = path.join(dir, "work");
    const checkout = path.join(cwd, "checkout");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(checkout, { recursive: true });
    const file = path.join(configDir, "assay.json");
    write(
      file,
      JSON.stringify({
        ...MINIMAL,
        paths: { workspace: "missing-workspace" },
      }),
    );

    expectCode(() => loadConfig(file, cwd), "CONFIG_INVALID");
    expect(loadConfig(file, cwd, { workspace: "checkout" }).workspace).toBe(checkout);
    expect(loadConfig(file, cwd, { workspace: checkout }).workspace).toBe(checkout);

    const missing = expectCode(
      () => loadConfig(file, cwd, { workspace: "missing-override" }),
      "CONFIG_INVALID",
    );
    expect(missing.message).toContain("Workspace does not exist");
    expect(missing.message).toContain(path.join(cwd, "missing-override"));
    write(path.join(cwd, "not-a-dir"), "file");
    const notDirectory = expectCode(
      () => loadConfig(file, cwd, { workspace: "not-a-dir" }),
      "CONFIG_INVALID",
    );
    expect(notDirectory.message).toContain("Workspace is not a directory");
    expectCode(() => loadConfig(file, cwd, { workspace: "  " }), "CONFIG_INVALID");
  });

  it("applies Vertex key-file and workspace validation to the override", () => {
    const dir = temp();
    const configDir = path.join(dir, "configs");
    const cwd = path.join(dir, "work");
    const checkout = path.join(cwd, "checkout");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(checkout, { recursive: true });
    const key = path.join(cwd, "service-account.json");
    const file = path.join(configDir, "assay.json");
    write(
      file,
      JSON.stringify({
        ...MINIMAL,
        runtime: {
          mode: "isolated",
          vertex: { project: "test-project", keyFilename: key },
        },
        paths: { workspace: "missing-workspace" },
      }),
    );

    expect(loadConfig(file, cwd, { workspace: "checkout" }).workspace).toBe(checkout);
    const inside = path.join(checkout, "key.json");
    write(file, JSON.stringify({
      ...MINIMAL,
      runtime: {
        mode: "isolated",
        vertex: { project: "test-project", keyFilename: inside },
      },
      paths: { workspace: "missing-workspace" },
    }));
    const error = expectCode(
      () => loadConfig(file, cwd, { workspace: "checkout" }),
      "CONFIG_INVALID",
    );
    expect(error.message).toContain("runtime.vertex.keyFilename");
  });

  it("fails with CONFIG_MISSING when the file does not exist", () => {
    const dir = temp();
    expectCode(() => loadConfig("missing.json", dir), "CONFIG_MISSING");
  });

  it("rejects malformed files, unknown keys and invalid values", () => {
    const dir = temp();
    const cases: Array<[string, string]> = [
      ["bad.json", "{"],
      ["unknown.json", JSON.stringify({ ...MINIMAL, extra: true })],
      [
        "provider.json",
        JSON.stringify({ ...MINIMAL, model: { provider: "Anthropic", model: "x" } }),
      ],
      ["limit.json", JSON.stringify({ ...MINIMAL, limits: { maxFiles: 0 } })],
      ["finders.json", JSON.stringify({ ...MINIMAL, review: { finders: 5 } })],
      [
        "verifier-model.json",
        JSON.stringify({
          ...MINIMAL,
          review: { verifierModel: { provider: "Bad Provider", model: "x" } },
        }),
      ],
      [
        "env.json",
        JSON.stringify({ ...MINIMAL, github: { tokenEnv: "not a name" } }),
      ],
      [
        "association.json",
        JSON.stringify({ ...MINIMAL, access: { allowedAssociations: ["ADMIN"] } }),
      ],
      ["team.json", JSON.stringify({ ...MINIMAL, access: { teams: ["not-a-team"] } })],
      [
        "trigger-label.json",
        JSON.stringify({ ...MINIMAL, access: { triggerLabels: ["   "] } }),
      ],
      [
        "policy-path.json",
        JSON.stringify({ ...MINIMAL, review: { policyFile: "../outside.json" } }),
      ],
      ["empty.json", JSON.stringify({ version: 1 })],
    ];
    for (const [name, content] of cases) {
      const file = path.join(dir, name);
      write(file, content);
      expectCode(() => loadConfig(file, dir), "CONFIG_INVALID");
    }
  });

  it("rejects an unsupported extension and a missing workspace", () => {
    const dir = temp();
    const file = path.join(dir, "assay.toml");
    write(file, "version = 1");
    expectCode(() => loadConfig(file, dir), "CONFIG_INVALID");

    const missing = path.join(dir, "missing-workspace.json");
    write(missing, JSON.stringify({ ...MINIMAL, paths: { workspace: "nope" } }));
    expectCode(() => loadConfig(missing, dir), "CONFIG_INVALID");
  });

  it("accepts a modelPreset without a model and reads it back", () => {
    const dir = temp();
    const file = path.join(dir, "preset.json");
    write(file, JSON.stringify({ version: 1, modelPreset: "anthropic/balanced" }));
    const loaded = loadConfig(file, dir);
    expect(loaded.config.modelPreset).toBe("anthropic/balanced");
    expect(loaded.config.model).toBeUndefined();
  });

  it("requires model or modelPreset and rejects both", () => {
    const dir = temp();
    const neither = path.join(dir, "neither.json");
    write(neither, JSON.stringify({ version: 1 }));
    const missing = expectCode(() => loadConfig(neither, dir), "CONFIG_INVALID");
    expect(missing.message).toContain("model");
    expect(missing.message).toContain("modelPreset");

    const both = path.join(dir, "both.json");
    write(
      both,
      JSON.stringify({
        ...MINIMAL,
        modelPreset: "anthropic/balanced",
      }),
    );
    const conflict = expectCode(() => loadConfig(both, dir), "CONFIG_INVALID");
    expect(conflict.message).toContain("either model or modelPreset");
  });

  it("rejects unknown presets and presets the runtime cannot serve", () => {
    const dir = temp();
    const unknown = path.join(dir, "unknown-preset.json");
    write(unknown, JSON.stringify({ version: 1, modelPreset: "google/balanced" }));
    const unknownError = expectCode(() => loadConfig(unknown, dir), "CONFIG_INVALID");
    expect(unknownError.message).toContain("anthropic/balanced, anthropic/economy");

    const isolated = path.join(dir, "isolated-preset.json");
    write(
      isolated,
      JSON.stringify({
        version: 1,
        modelPreset: "anthropic/balanced",
        runtime: { mode: "isolated" },
      }),
    );
    const isolatedError = expectCode(() => loadConfig(isolated, dir), "CONFIG_INVALID");
    expect(isolatedError.message).toContain("anthropic/balanced, anthropic/economy");

    const vertex = path.join(dir, "vertex-preset.json");
    write(
      vertex,
      JSON.stringify({
        version: 1,
        modelPreset: "anthropic/balanced",
        runtime: { mode: "isolated", vertex: { project: "test-project", location: "global" } },
      }),
    );
    expect(loadConfig(vertex, dir).config.modelPreset).toBe("anthropic/balanced");
  });

  it("formats zod issues with locations", () => {
    const dir = temp();
    const file = path.join(dir, "bad.json");
    write(file, JSON.stringify({ ...MINIMAL, limits: { maxFiles: 0 } }));
    const error = expectCode(() => loadConfig(file, dir), "CONFIG_INVALID");
    expect(error.details).toEqual(
      expect.arrayContaining([expect.stringContaining("limits.maxFiles")]),
    );
  });

  it("rejects non-HTTP provider base URLs", () => {
    const dir = temp();
    const file = path.join(dir, "url.json");
    write(
      file,
      JSON.stringify({ ...MINIMAL, provider: { baseUrl: "file:///etc/passwd" } }),
    );
    expectCode(() => loadConfig(file, dir), "CONFIG_INVALID");
  });

  it("requires isolated runtime mode for the Vertex plugin", () => {
    const dir = temp();
    const embedded = path.join(dir, "embedded.json");
    write(
      embedded,
      JSON.stringify({
        ...MINIMAL,
        runtime: { vertex: { project: "test-project" } },
      }),
    );
    expectCode(() => loadConfig(embedded, dir), "CONFIG_INVALID");

    const isolated = path.join(dir, "isolated.json");
    write(
      isolated,
      JSON.stringify({
        ...MINIMAL,
        runtime: {
          mode: "isolated",
          vertex: { project: "test-project", location: "europe-west4" },
        },
      }),
    );
    const loaded = loadConfig(isolated, dir);
    expect(loaded.config.runtime).toEqual({
      mode: "isolated",
      vertex: { project: "test-project", location: "europe-west4" },
    });
  });

  it("defaults brokeredTools off and validates brokered tool configuration", () => {
    const dir = temp();
    const minimal = path.join(dir, "minimal.json");
    write(minimal, JSON.stringify(MINIMAL));
    const loaded = loadConfig(minimal, dir);
    expect(loaded.config.brokeredTools).toEqual({
      github: { stages: {} },
      httpGet: { stages: {} },
    });

    const embedded = path.join(dir, "embedded-brokered.json");
    write(
      embedded,
      JSON.stringify({
        ...MINIMAL,
        brokeredTools: { github: { stages: { find: { repositories: ["acme/app"] } } } },
      }),
    );
    const embeddedError = expectCode(() => loadConfig(embedded, dir), "CONFIG_INVALID");
    expect(embeddedError.message).toContain("runtime.mode to be isolated");

    const enterprise = path.join(dir, "enterprise-brokered.json");
    write(
      enterprise,
      JSON.stringify({
        ...MINIMAL,
        runtime: { mode: "isolated" },
        github: { apiUrl: "https://github.example.test/api/v3" },
        brokeredTools: { github: { stages: { find: {} } } },
      }),
    );
    const enterpriseError = expectCode(() => loadConfig(enterprise, dir), "CONFIG_INVALID");
    expect(enterpriseError.message).toContain("github.apiUrl");

    const configured = path.join(dir, "configured-brokered.json");
    write(
      configured,
      JSON.stringify({
        ...MINIMAL,
        runtime: { mode: "isolated" },
        brokeredTools: {
          github: {
            stages: {
              find: { repositories: ["acme/app"] },
              verify: {},
            },
          },
          httpGet: {
            stages: {
              find: { hosts: ["docs.example.com"] },
              suggest: { hosts: ["example.org"] },
            },
          },
        },
      }),
    );
    const parsed = loadConfig(configured, dir).config.brokeredTools;
    expect(parsed.github.stages).toEqual({
      find: { repositories: ["acme/app"] },
      verify: { repositories: [] },
    });
    expect(parsed.httpGet.stages).toEqual({
      find: { hosts: ["docs.example.com"] },
      suggest: { hosts: ["example.org"] },
    });

    for (const [name, brokeredTools] of [
      ["bad-repo", { github: { stages: { find: { repositories: ["not a repo"] } } } }],
      ["bad-host", { httpGet: { stages: { find: { hosts: ["https://docs.example.com"] } } } }],
      ["empty-hosts", { httpGet: { stages: { find: { hosts: [] } } } }],
      ["wildcard-host", { httpGet: { stages: { find: { hosts: ["*.example.com"] } } } }],
      ["unknown-stage", { github: { stages: { summary: {} } } }],
      ["unknown-tool", { gitlab: { stages: { find: {} } } }],
    ] as Array<[string, unknown]>) {
      const file = path.join(dir, `${name}.json`);
      write(
        file,
        JSON.stringify({
          ...MINIMAL,
          runtime: { mode: "isolated" },
          brokeredTools,
        }),
      );
      expectCode(() => loadConfig(file, dir), "CONFIG_INVALID");
    }
  });

  it("validates the Vertex key file path", () => {
    const dir = temp();
    const writeConfig = (name: string, keyFilename: string) => {
      const file = path.join(dir, name);
      write(
        file,
        JSON.stringify({
          ...MINIMAL,
          runtime: {
            mode: "isolated",
            vertex: { project: "test-project", keyFilename },
          },
        }),
      );
      return file;
    };
    expectCode(
      () => loadConfig(writeConfig("blank.json", "   "), dir),
      "CONFIG_INVALID",
    );
    expectCode(
      () => loadConfig(writeConfig("relative.json", "key.json"), dir),
      "CONFIG_INVALID",
    );
    expectCode(
      () => loadConfig(writeConfig("inside.json", path.join(dir, "key.json")), dir),
      "CONFIG_INVALID",
    );
    const outside = path.join(path.dirname(dir), `${path.basename(dir)}-key.json`);
    expect(loadConfig(writeConfig("outside.json", outside), dir).config.runtime.vertex?.keyFilename).toBe(
      outside,
    );
  });

  it("keeps assay.example.json submit.display complete with current defaults", () => {
    const example = JSON.parse(
      readFileSync(path.join(repoRoot, "assay.example.json"), "utf8"),
    ) as { submit?: { display?: Record<string, unknown> } };
    const parsed = loadConfig("assay.example.json", repoRoot).config;
    expect(example.submit?.display).toEqual(parsed.submit.display);
  });
});
