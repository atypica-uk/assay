import {
  FoundryError,
  type AgentDescriptor,
  type Foundry,
  type FoundryEvent,
  type RunInput,
  type RunUsage,
} from "@atypica/foundry";

export interface ScriptedModel {
  /** Finder draft output; an empty array models a clean change. */
  finder?: unknown;
  /** One verifier verdict applied to every verifier step. */
  verifier?: unknown;
  /** One suggester decision applied to every suggester step. */
  suggester?: unknown;
  /** One summarizer draft for the summary workflow. */
  summarizer?: unknown;
  usage?: RunUsage;
}

/**
 * Scripted Foundry runtime for deterministic fixture, golden and eval replay.
 * Each agent role returns the scripted output; a missing script fails the run
 * with RUN_FAILED so gaps are visible instead of silently empty.
 */
export function createScriptedFoundry(
  script: ScriptedModel,
  agents: Map<string, AgentDescriptor>,
): Foundry {
  const respond = (agent: string): unknown => {
    switch (agent) {
      case "assay-finder":
        return script.finder;
      case "assay-verifier":
        return script.verifier;
      case "assay-suggester":
        return script.suggester;
      case "assay-summarizer":
        return script.summarizer;
      default:
        return new Error(`unexpected agent ${agent}`);
    }
  };
  return {
    mode: "embedded",
    instanceID: undefined,
    agents,
    run: async () => {
      throw new Error("not used");
    },
    runCommand: async () => {
      throw new Error("not used");
    },
    subscribeExecutor: () => () => {},
    stream: (agent: AgentDescriptor | string, _input: RunInput) =>
      (async function* (): AsyncGenerator<FoundryEvent> {
        const output = respond(String(agent));
        if (output instanceof Error) {
          yield {
            type: "run.failed",
            error: new FoundryError({ code: "RUN_FAILED", message: output.message }),
          };
          return;
        }
        if (output === undefined) {
          yield {
            type: "run.failed",
            error: new FoundryError({
              code: "RUN_FAILED",
              message: `scripted model has no output for agent ${String(agent)}`,
            }),
          };
          return;
        }
        yield {
          type: "run.completed",
          result: {
            runID: "scripted-run",
            sessionID: "scripted-session",
            output: JSON.stringify(output),
            status: "completed",
            ...(script.usage === undefined ? {} : { usage: script.usage }),
          },
        };
      })(),
    close: async () => {},
  };
}