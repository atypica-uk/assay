import type { AssayConfig } from "../../config/config.js";

export const FINDER_AGENT = "assay-finder";
export const VERIFIER_AGENT = "assay-verifier";
export const SUMMARIZER_AGENT = "assay-summarizer";
export const SUGGESTION_AGENT = "assay-suggester";

export const BROKERED_STAGES = ["find", "verify", "suggest"] as const;
export type BrokeredStage = (typeof BROKERED_STAGES)[number];

export const GITHUB_API_TOOL = "github_api";
export const HTTP_GET_TOOL = "http_get";

/** Maps a review stage to the agent descriptor id that executes it. */
export const STAGE_AGENTS: Record<BrokeredStage, string> = {
  find: FINDER_AGENT,
  verify: VERIFIER_AGENT,
  suggest: SUGGESTION_AGENT,
};

/** Returns the review stage for an agent id, or undefined for non-review agents. */
export function stageForAgent(agentID: string): BrokeredStage | undefined {
  for (const stage of BROKERED_STAGES) {
    if (STAGE_AGENTS[stage] === agentID) return stage;
  }
  return undefined;
}

/** Returns the configured GitHub stage scope, or undefined when disabled. */
export function githubStageConfig(
  config: AssayConfig,
  stage: BrokeredStage,
): { repositories: readonly string[] } | undefined {
  return config.brokeredTools.github.stages[stage];
}

/** Returns the configured HTTP GET stage scope, or undefined when disabled. */
export function httpGetStageConfig(
  config: AssayConfig,
  stage: BrokeredStage,
): { hosts: readonly string[] } | undefined {
  return config.brokeredTools.httpGet.stages[stage];
}

/** Brokered tool names enabled for one review stage. */
export function brokeredToolNamesForStage(
  config: AssayConfig,
  stage: BrokeredStage,
): string[] {
  const tools: string[] = [];
  if (githubStageConfig(config, stage) !== undefined) tools.push(GITHUB_API_TOOL);
  if (httpGetStageConfig(config, stage) !== undefined) tools.push(HTTP_GET_TOOL);
  return tools;
}

/** True when at least one brokered tool stage is configured. */
export function hasBrokeredTools(config: AssayConfig): boolean {
  return BROKERED_STAGES.some((stage) => brokeredToolNamesForStage(config, stage).length > 0);
}
