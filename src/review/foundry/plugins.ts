import type { FoundryPlugin } from "@atypica/foundry";
import type {
  GithubAuditEntry,
  GithubDependencies,
  GithubOptions,
  GithubPolicyRequest,
} from "@atypica/foundry-plugin-github";
import type {
  HttpGetAuditEntry,
  HttpGetDependencies,
  HttpGetOptions,
  HttpGetRequest,
} from "@atypica/foundry-plugin-http-get";
import type { AssayConfig } from "../../config/config.js";
import { AssayError } from "../../errors.js";
import type { ReviewTelemetry } from "../../telemetry/collector.js";
import {
  BROKERED_STAGES,
  GITHUB_API_TOOL,
  HTTP_GET_TOOL,
  githubStageConfig,
  httpGetStageConfig,
  stageForAgent,
} from "./stages.js";

/** Optional factories used to create first-party plugin instances. */
export interface BrokeredPluginFactories {
  github?: (options: GithubOptions, dependencies?: GithubDependencies) => FoundryPlugin;
  httpGet?: (options: HttpGetOptions, dependencies?: HttpGetDependencies) => FoundryPlugin;
}

/** Optional dependency overrides for tests or embedding hosts. */
export interface BrokeredPluginOptions {
  factories?: BrokeredPluginFactories;
  githubDependencies?: GithubDependencies;
  httpGetDependencies?: HttpGetDependencies;
}

/** Throws a clear AssayError when Foundry plugin ids collide. */
export function assertUniquePluginIds(plugins: readonly FoundryPlugin[]): void {
  const seen = new Set<string>();
  for (const plugin of plugins) {
    if (seen.has(plugin.id)) {
      throw new AssayError({
        code: "CONFIG_INVALID",
        message: `Duplicate Foundry plugin id "${plugin.id}"; plugin ids must be unique across built-in and caller plugins`,
      });
    }
    seen.add(plugin.id);
  }
}

function githubAllowed(
  config: AssayConfig,
  request: GithubPolicyRequest,
  agentID: string,
): boolean {
  if (request.method !== "GET") return false;
  const stage = stageForAgent(agentID);
  if (stage === undefined) return false;
  const stageConfig = githubStageConfig(config, stage);
  if (stageConfig === undefined) return false;
  if (stageConfig.repositories.length === 0) return true;
  if (request.owner === undefined || request.repo === undefined) return false;
  const target = `${request.owner}/${request.repo}`.toLowerCase();
  return stageConfig.repositories.some((repository) => repository.toLowerCase() === target);
}

function httpAllowed(config: AssayConfig, request: HttpGetRequest, agentID: string): boolean {
  const stage = stageForAgent(agentID);
  if (stage === undefined) return false;
  const stageConfig = httpGetStageConfig(config, stage);
  if (stageConfig === undefined) return false;
  return stageConfig.hosts.includes(request.host);
}

function recordGithubAudit(
  telemetry: ReviewTelemetry | undefined,
  entry: GithubAuditEntry,
): void {
  telemetry?.recordToolAudit({
    tool: GITHUB_API_TOOL,
    runID: entry.runID,
    sessionID: entry.sessionID,
    agentID: entry.agentID,
    callID: entry.callID,
    method: entry.method,
    path: entry.path,
    durationMs: entry.durationMs,
    ...(entry.status === undefined ? {} : { status: entry.status }),
    ...(entry.requestBytes === undefined ? {} : { requestBytes: entry.requestBytes }),
    ...(entry.responseBytes === undefined ? {} : { responseBytes: entry.responseBytes }),
    ...(entry.operation === undefined ? {} : { operation: entry.operation }),
    ...(entry.authorized === undefined ? {} : { authorized: entry.authorized }),
    ...(entry.policy === undefined ? {} : { policy: entry.policy }),
    ...(entry.error === undefined ? {} : { error: entry.error }),
  });
}

function auditUrl(value: string): string {
  try {
    const url = new URL(value);
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return value.slice(0, 2_048);
  }
}

function recordHttpGetAudit(
  telemetry: ReviewTelemetry | undefined,
  entry: HttpGetAuditEntry,
): void {
  telemetry?.recordToolAudit({
    tool: HTTP_GET_TOOL,
    runID: entry.runID,
    sessionID: entry.sessionID,
    agentID: entry.agentID,
    callID: entry.callID,
    method: entry.method,
    url: auditUrl(entry.url),
    host: entry.host,
    durationMs: entry.durationMs,
    ...(entry.status === undefined ? {} : { status: entry.status }),
    ...(entry.responseBytes === undefined ? {} : { responseBytes: entry.responseBytes }),
    ...(entry.redirects === undefined ? {} : { redirects: entry.redirects }),
    ...(entry.authorized === undefined ? {} : { authorized: entry.authorized }),
    ...(entry.error === undefined ? {} : { error: entry.error }),
  });
}

async function loadGithubFactory(
  options: BrokeredPluginOptions,
): Promise<(options: GithubOptions, dependencies?: GithubDependencies) => FoundryPlugin> {
  if (options.factories?.github !== undefined) return options.factories.github;
  try {
    const module = await import("@atypica/foundry-plugin-github");
    return module.github;
  } catch (error) {
    throw new AssayError({
      code: "CONFIG_INVALID",
      message:
        "Brokered GitHub tools require the @atypica/foundry-plugin-github package to be installed",
      cause: error,
    });
  }
}

async function loadHttpGetFactory(
  options: BrokeredPluginOptions,
): Promise<(options: HttpGetOptions, dependencies?: HttpGetDependencies) => FoundryPlugin> {
  if (options.factories?.httpGet !== undefined) return options.factories.httpGet;
  try {
    const module = await import("@atypica/foundry-plugin-http-get");
    return module.httpGet;
  } catch (error) {
    throw new AssayError({
      code: "CONFIG_INVALID",
      message:
        "Brokered HTTP tools require the @atypica/foundry-plugin-http-get package to be installed",
      cause: error,
    });
  }
}

/**
 * Builds the optional first-party brokered tool plugins configured for a run.
 * Packages are imported lazily only when a stage enables the tool.
 */
export async function createConfiguredBrokeredPlugins(
  config: AssayConfig,
  env: NodeJS.ProcessEnv,
  telemetry: ReviewTelemetry | undefined,
  options: BrokeredPluginOptions = {},
): Promise<FoundryPlugin[]> {
  const githubConfigured = BROKERED_STAGES.some(
    (stage) => githubStageConfig(config, stage) !== undefined,
  );
  const httpConfigured = BROKERED_STAGES.some(
    (stage) => httpGetStageConfig(config, stage) !== undefined,
  );
  if (!githubConfigured && !httpConfigured) return [];
  if (config.runtime.mode !== "isolated") {
    throw new AssayError({
      code: "CONFIG_INVALID",
      message: "Brokered tools require runtime.mode to be isolated",
    });
  }

  const plugins: FoundryPlugin[] = [];
  if (githubConfigured) {
    const token = env[config.github.tokenEnv];
    if (token === undefined || token.trim() === "") {
      throw new AssayError({
        code: "REVIEW_FAILED",
        message: `Missing GitHub token for brokered tools: set ${config.github.tokenEnv}`,
      });
    }
    if (!/^(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)$/.test(token)) {
      throw new AssayError({
        code: "REVIEW_FAILED",
        message: `Environment variable ${config.github.tokenEnv} does not contain a GitHub token for brokered tools`,
      });
    }
    const factory = await loadGithubFactory(options);
    plugins.push(
      factory(
        {
          token,
          policy: (request, context) => githubAllowed(config, request, context.agentID),
          audit: (entry) => recordGithubAudit(telemetry, entry),
        },
        options.githubDependencies,
      ),
    );
  }
  if (httpConfigured) {
    const hosts = [
      ...new Set(
        BROKERED_STAGES.flatMap((stage) => httpGetStageConfig(config, stage)?.hosts ?? []),
      ),
    ].sort();
    const factory = await loadHttpGetFactory(options);
    plugins.push(
      factory(
        {
          hosts,
          maxRedirects: 0,
          authorize: (request, context) => httpAllowed(config, request, context.agentID),
          audit: (entry) => recordHttpGetAudit(telemetry, entry),
        },
        options.httpGetDependencies,
      ),
    );
  }
  return plugins;
}
