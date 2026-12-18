import path from "node:path";
import { fileURLToPath } from "node:url";
import { definePlugin, type BrokeredToolContext, type FoundryConfig } from "@atypica/foundry";
import { github } from "@atypica/foundry-plugin-github";
import { httpGet } from "@atypica/foundry-plugin-http-get";
import { describe, expect, it, vi } from "vitest";
import { assayConfigSchema, limitsSchema } from "../src/config/config.js";
import { loadContext } from "../src/context/context.js";
import { createFoundryReviewEngine } from "../src/review/foundry/engine.js";
import {
  assertUniquePluginIds,
  createConfiguredBrokeredPlugins,
} from "../src/review/foundry/plugins.js";
import {
  buildAgents,
  buildFindWorkflow,
  buildFoundryConfig,
  buildSuggestionWorkflow,
} from "../src/review/foundry/workflow.js";
import { createTelemetryPlugin, TELEMETRY_PLUGIN_ID } from "../src/telemetry/plugin.js";
import { ReviewTelemetry, type BrokeredToolAudit } from "../src/telemetry/collector.js";
import { resolveReviewProfile } from "../src/review/profile.js";

vi.mock("../src/review/preflight.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/review/preflight.js")>();
  return { ...actual, assertIsolatedHost: vi.fn() };
});

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function emptyPlugin(id: string) {
  return definePlugin({
    id,
    apiVersion: 1,
    sinks: [{ id: `${id}.sink`, scopes: ["workflow"], onEvent() {} }],
  });
}
const context = loadContext({
  fixture: path.join(repoRoot, "fixtures/pr-basic"),
  limits: limitsSchema.parse({}),
});
const TOKEN = "ghp_brokered_test_token_1234567890";

function toolContext(agentID: string, callID = "call-1"): BrokeredToolContext {
  return {
    signal: new AbortController().signal,
    runID: "run-1",
    sessionID: "ses-1",
    agentID,
    callID,
    progress: () => undefined,
  };
}

function brokeredConfig(overrides: Record<string, unknown> = {}) {
  return assayConfigSchema.parse({
    version: 1,
    model: { provider: "test", model: "test-model" },
    runtime: { mode: "isolated" },
    github: { tokenEnv: "GITHUB_TOKEN" },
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
          verify: { hosts: ["api.example.com"] },
        },
      },
    },
    ...overrides,
  });
}

function collectAudits(telemetry: ReviewTelemetry): BrokeredToolAudit[] {
  const audits: BrokeredToolAudit[] = [];
  vi.spyOn(telemetry, "recordToolAudit").mockImplementation((entry) => {
    audits.push(entry);
  });
  return audits;
}

describe("configured brokered plugins", () => {
  it("returns no plugins and imports nothing when brokered tools are disabled", async () => {
    const config = assayConfigSchema.parse({
      version: 1,
      model: { provider: "test", model: "test-model" },
    });
    const telemetry = new ReviewTelemetry();
    const plugins = await createConfiguredBrokeredPlugins(config, {}, telemetry);
    expect(plugins).toEqual([]);
    expect(telemetry).toBeDefined();
  });

  it("wires gitHub_api with per-stage repository policy and telemetry audits", async () => {
    const config = brokeredConfig();
    const telemetry = new ReviewTelemetry();
    const audits = collectAudits(telemetry);
    const fetch = vi.fn(async (_input: string | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const plugins = await createConfiguredBrokeredPlugins(
      config,
      { GITHUB_TOKEN: TOKEN },
      telemetry,
      { factories: { github }, githubDependencies: { fetch: fetch as typeof globalThis.fetch } },
    );
    const plugin = plugins.find((entry) => entry.id === "atypica.github");
    expect(plugin).toBeDefined();
    const tool = plugin?.brokeredTools?.[0];
    expect(tool?.name).toBe("github_api");
    expect(tool?.sidecar).toBeUndefined();

    const allowed = await tool!.execute!(
      { method: "GET", path: "/repos/acme/app/pulls/12/files" },
      toolContext("assay-finder", "call-find"),
    );
    expect(allowed.isError).toBeUndefined();
    expect(allowed.content).not.toContain(TOKEN);
    expect(fetch).toHaveBeenCalledOnce();
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
      `Bearer ${TOKEN}`,
    );
    expect(audits[0]).toMatchObject({
      tool: "github_api",
      agentID: "assay-finder",
      callID: "call-find",
      method: "GET",
      path: "/repos/acme/app/pulls/12/files",
      status: 200,
      policy: "allow",
    });

    const wrongRepo = await tool!.execute!(
      { method: "GET", path: "/repos/other/app/pulls/12" },
      toolContext("assay-finder", "call-wrong-repo"),
    );
    expect(wrongRepo.isError).toBe(true);
    expect(wrongRepo.content).toContain("denied by policy");
    expect(fetch).toHaveBeenCalledOnce();
    expect(audits[1]).toMatchObject({
      tool: "github_api",
      policy: "deny",
      error: "policy denied",
    });

    const search = await tool!.execute!(
      { method: "GET", path: "/search/code", query: { q: "needle" } },
      toolContext("assay-finder"),
    );
    expect(search.isError).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();

    const verify = await tool!.execute!(
      { method: "GET", path: "/repos/other/app/pulls/12" },
      toolContext("assay-verifier", "call-verify"),
    );
    expect(verify.isError).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);

    const suggest = await tool!.execute!(
      { method: "GET", path: "/repos/acme/app" },
      toolContext("assay-suggester", "call-suggest"),
    );
    expect(suggest.isError).toBe(true);
    expect(suggest.content).toContain("denied by policy");

    const write = await tool!.execute!(
      { method: "POST", path: "/repos/acme/app/issues/1/comments", body: { body: "x" } },
      toolContext("assay-finder", "call-write"),
    );
    expect(write.isError).toBe(true);
    expect(write.content).toContain("disabled");
    expect(JSON.stringify(audits)).not.toContain(TOKEN);
  });

  it("fails clearly when a brokered GitHub token is missing", async () => {
    await expect(
      createConfiguredBrokeredPlugins(
        brokeredConfig({ brokeredTools: { github: { stages: { find: {} } } } }),
        {},
        new ReviewTelemetry(),
        { factories: { github } },
      ),
    ).rejects.toMatchObject({
      code: "REVIEW_FAILED",
      message: expect.stringContaining("GITHUB_TOKEN"),
    });
  });

  it("rejects a non-GitHub token value for the brokered GitHub tool", async () => {
    await expect(
      createConfiguredBrokeredPlugins(
        brokeredConfig({ brokeredTools: { github: { stages: { find: {} } } } }),
        { GITHUB_TOKEN: "sk-provider-secret-value" },
        new ReviewTelemetry(),
        { factories: { github } },
      ),
    ).rejects.toMatchObject({
      code: "REVIEW_FAILED",
      message: expect.stringContaining("does not contain a GitHub token"),
    });
  });

  it("wires http_get with per-stage host policy, redirect refusal and audit", async () => {
    const config = brokeredConfig({
      brokeredTools: {
        httpGet: {
          stages: {
            find: { hosts: ["docs.example.com"] },
            verify: { hosts: ["api.example.com"] },
          },
        },
      },
    });
    const telemetry = new ReviewTelemetry();
    const audits = collectAudits(telemetry);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("docs body", { status: 200, headers: { "content-type": "text/plain" } }),
      )
      .mockResolvedValueOnce(
        new Response("api body", { status: 200, headers: { "content-type": "text/plain" } }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://docs.example.com/redirected" },
        }),
      );
    const lookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
    const plugins = await createConfiguredBrokeredPlugins(
      config,
      {},
      telemetry,
      {
        factories: { httpGet },
        httpGetDependencies: {
          fetch: fetch as unknown as typeof globalThis.fetch,
          lookup,
        },
      },
    );
    const plugin = plugins.find((entry) => entry.id === "atypica.http-get");
    expect(plugin?.brokeredTools?.[0]?.name).toBe("http_get");
    expect(plugin?.brokeredTools?.[0]?.sidecar).toBeUndefined();
    expect(plugin?.brokeredTools?.[0]?.egress?.hosts).toEqual([
      "api.example.com",
      "docs.example.com",
    ]);
    const tool = plugin!.brokeredTools![0]!;

    const allowed = await tool.execute!(
      { url: "https://docs.example.com/guide?token=sensitive-query" },
      toolContext("assay-finder", "call-doc"),
    );
    expect(allowed).toEqual({ content: "docs body" });
    expect(lookup).toHaveBeenCalledWith("docs.example.com");
    expect(audits[0]).toMatchObject({
      tool: "http_get",
      agentID: "assay-finder",
      callID: "call-doc",
      host: "docs.example.com",
      url: "https://docs.example.com/guide",
      status: 200,
      authorized: true,
      responseBytes: Buffer.byteLength("docs body"),
    });
    expect(JSON.stringify(audits)).not.toContain("docs body");
    expect(JSON.stringify(audits)).not.toContain("sensitive-query");

    const wrongHost = await tool.execute!(
      { url: "https://api.example.com/guide" },

      toolContext("assay-finder", "call-wrong-host"),
    );
    expect(wrongHost.isError).toBe(true);
    expect(wrongHost.content).toContain("denied by policy");
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(audits[1]).toMatchObject({
      tool: "http_get",
      authorized: false,
      error: "policy denied",
    });
    expect(audits[1]).not.toHaveProperty("policy");

    const verified = await tool.execute!(
      { url: "https://api.example.com/guide" },
      toolContext("assay-verifier"),
    );
    expect(verified).toEqual({ content: "api body" });
    expect(fetch).toHaveBeenCalledTimes(2);

    const redirected = await tool.execute!(
      { url: "https://docs.example.com/start" },
      toolContext("assay-finder", "call-redirect"),
    );
    expect(redirected.isError).toBe(true);
    expect(redirected.content).toContain("exceeded 0 redirects");
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(audits.at(-1)).toMatchObject({
      tool: "http_get",
      host: "docs.example.com",
      authorized: true,
      error: "too many redirects",
    });
  });

  it("selects Foundry host broker compatibility mode only when brokered tools are configured", () => {
    const isolatedWithTools = resolveReviewProfile(brokeredConfig()).config;
    expect(
      buildFoundryConfig(isolatedWithTools, [], { workspace: "/repo" }).runtime,
    ).toEqual({
      mode: "isolated",
      workspace: { path: "/repo", readOnly: true },
      broker: { mode: "host" },
    });

    const isolatedWithoutTools = resolveReviewProfile(
      assayConfigSchema.parse({
        version: 1,
        model: { provider: "test", model: "test-model" },
        runtime: { mode: "isolated" },
      }),
    ).config;
    expect(
      buildFoundryConfig(isolatedWithoutTools, [], { workspace: "/repo" }).runtime,
    ).toEqual({
      mode: "isolated",
      workspace: { path: "/repo", readOnly: true },
    });

    const custom = emptyPlugin("custom.plugin");
    expect(
      buildFoundryConfig(isolatedWithoutTools, [custom], { workspace: "/repo" }).runtime,
    ).toEqual({
      mode: "isolated",
      workspace: { path: "/repo", readOnly: true },
    });

    expect(() =>
      brokeredConfig({ runtime: { mode: "embedded" } }),
    ).toThrow(/brokeredTools require runtime.mode to be isolated/i);
  });

  it("rejects colliding plugin ids before Foundry starts", () => {
    const one = emptyPlugin("dup.plugin");
    const two = emptyPlugin("dup.plugin");
    expect(() => assertUniquePluginIds([one, two])).toThrow(
      /Duplicate Foundry plugin id "dup\.plugin"/,
    );
    expect(() => assertUniquePluginIds([one])).not.toThrow();
  });
});

describe("brokered tool wiring with agents and prompts", () => {
  it("adds brokered tool names to stage agents and isolated capabilities", () => {
    const resolved = resolveReviewProfile(brokeredConfig()).config;
    const agents = buildAgents(resolved);
    const byId = new Map(agents.map((entry) => [entry.id, entry]));
    expect(byId.get("assay-finder")?.tools).toEqual([
      "read",
      "glob",
      "grep",
      "github_api",
      "http_get",
    ]);
    expect(byId.get("assay-verifier")?.tools).toEqual([
      "read",
      "glob",
      "grep",
      "github_api",
      "http_get",
    ]);
    expect(byId.get("assay-suggester")?.tools).toEqual(["read", "glob", "grep"]);
    expect(byId.get("assay-summarizer")?.tools).toEqual([]);
    expect(byId.get("assay-finder")?.permissions).toEqual(
      expect.arrayContaining([
        { action: "github_api", resource: "*", effect: "allow" },
        { action: "http_get", resource: "*", effect: "allow" },
      ]),
    );

    const find = buildFindWorkflow(resolved, "/repo");
    const finders = find.steps[0]!;
    if (finders.type !== "parallel") throw new Error("expected parallel finders");
    const finderCaps = finders.steps[0]!.capabilities;
    const resolvedFinder =
      typeof finderCaps === "function" ? finderCaps({ input: { prompt: "", directory: "/repo" }, artifacts: {} }) : finderCaps;
    expect(resolvedFinder).toEqual({
      tools: ["read", "glob", "grep", "github_api", "http_get"],
      paths: ["/repo"],
      allowShell: false,
    });
    const verification = find.steps[1]!;
    if (verification.type !== "forEach") throw new Error("expected verify loop");
    const verifierStep = verification.steps[0]!;
    expect("capabilities" in verifierStep).toBe(true);
    expect("capabilities" in verifierStep ? verifierStep.capabilities : undefined).toEqual({
      tools: ["read", "glob", "grep", "github_api", "http_get"],
      paths: ["/repo"],
      allowShell: false,
    });
    const suggestion = buildSuggestionWorkflow(resolved).steps[0]!;
    if (suggestion.type !== "forEach") throw new Error("expected suggestion loop");
    const suggestionStep = suggestion.steps[0]!;
    expect("capabilities" in suggestionStep).toBe(true);
    const suggestionCaps =
      "capabilities" in suggestionStep ? suggestionStep.capabilities : undefined;
    const resolvedSuggestion =
      typeof suggestionCaps === "function"
        ? suggestionCaps({ input: { prompt: "", directory: "/repo" }, artifacts: {} })
        : suggestionCaps;
    expect(resolvedSuggestion).toEqual({
      tools: ["read", "glob", "grep"],
      paths: ["/repo"],
      allowShell: false,
    });
  });

  it("includes allowed brokered tool guidance in stage prompts only when enabled", async () => {
    const { finderPrompt, verifierPrompt, suggestionPrompt, contextForPrompt } = await import(
      "../src/review/foundry/prompts.js"
    );
    const resolved = resolveReviewProfile(brokeredConfig()).config;
    const promptContext = contextForPrompt(context);
    const finder = finderPrompt(promptContext, resolved, 1, 1);
    expect(finder).toContain("github_api");
    expect(finder).toContain("http_get");
    expect(finder).toContain("GET /repos/{owner}/{repo}/pulls/{number}");
    expect(finder).toContain("only repositories in the allowed list");
    expect(finder).not.toContain("/search/code");
    expect(finder).toContain("docs.example.com");
    expect(finder).toContain("acme/app");

    const verifier = verifierPrompt(
      {
        criterion: "correctness",
        severity: "major",
        title: "t",
        body: "b",
        confidence: 0.8,
        anchor: null,
        evidence: [],
        suggestion: null,
      },
      "verify",
      resolved,
    );
    expect(verifier).toContain("github_api");
    expect(verifier).toContain("api.example.com");

    const suggestion = suggestionPrompt({
      finding: {
        id: "f1",
        criterion: "correctness",
        severity: "major",
        title: "t",
        body: "b",
        confidence: 0.8,
        anchor: null,
        evidence: [],
        suggestion: null,
      },
      candidate: null,
      diffExcerpt: "",
      styleContext: "",
      config: resolved,
    });
    expect(suggestion).not.toContain("github_api");
    expect(suggestion).not.toContain("http_get");

    const disabled = assayConfigSchema.parse({
      version: 1,
      model: { provider: "test", model: "test-model" },
    });
    expect(finderPrompt(promptContext, disabled, 1, 1)).not.toContain("github_api");
    expect(verifierPrompt(
      {
        criterion: "correctness",
        severity: "major",
        title: "t",
        body: "b",
        confidence: 0.8,
        anchor: null,
        evidence: [],
        suggestion: null,
      },
      "verify",
      disabled,
    )).not.toContain("github_api");
  });

  it("composes configured plugins and user plugins into the Foundry config", async () => {
    const seen: FoundryConfig[] = [];
    const custom = emptyPlugin("custom.plugin");
    const engine = createFoundryReviewEngine({
      skipProviderChecks: true,
      plugins: [custom],
      create: async (_config, foundryConfig) => {
        seen.push(foundryConfig);
        throw new Error("stop after config");
      },
    });
    await expect(
      engine.review(context, brokeredConfig(), {
        workspace: repoRoot,
        env: { GITHUB_TOKEN: TOKEN },
        telemetry: new ReviewTelemetry(),
      }),
    ).rejects.toMatchObject({ code: "REVIEW_FAILED" });
    expect(seen[0]?.runtime).toMatchObject({ broker: { mode: "host" } });
    expect(seen[0]?.plugins?.map((plugin) => plugin.id)).toEqual([
      TELEMETRY_PLUGIN_ID,
      "custom.plugin",
      "atypica.github",
      "atypica.http-get",
    ]);
    const agents = seen[0]?.agents;
    expect(Array.isArray(agents)).toBe(true);
    const finder = (agents as Array<{ id: string; tools?: string[] }>).find(
      (agent) => agent.id === "assay-finder",
    );
    expect(finder?.tools).toEqual(["read", "glob", "grep", "github_api", "http_get"]);
  });

  it("rejects a user plugin id that collides with the telemetry plugin", async () => {
    const custom = emptyPlugin(TELEMETRY_PLUGIN_ID);
    let created = false;
    const engine = createFoundryReviewEngine({
      plugins: [custom],
      create: async () => {
        created = true;
        throw new Error("must not create");
      },
    });
    const config = assayConfigSchema.parse({
      version: 1,
      model: { provider: "test", model: "test-model" },
    });
    await expect(
      engine.review(context, config, {
        workspace: repoRoot,
        env: {},
        telemetry: new ReviewTelemetry(),
      }),
    ).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      message: expect.stringContaining(`Duplicate Foundry plugin id "${TELEMETRY_PLUGIN_ID}"`),
    });
    expect(created).toBe(false);
    expect(createTelemetryPlugin(new ReviewTelemetry()).id).toBe(TELEMETRY_PLUGIN_ID);
  });
});
