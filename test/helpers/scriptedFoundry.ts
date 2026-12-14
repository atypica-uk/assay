import {
  FoundryError,
  type AgentDescriptor,
  type Foundry,
  type FoundryEvent,
  type RunInput,
  type RunUsage,
} from "@atypica/foundry";

export interface ScriptedModel {
  finder: unknown;
  verifier: unknown;
  suggester: unknown;
  summarizer: unknown;
  usage?: RunUsage;
}

/** Scripted Foundry runtime for deterministic fixture and failure tests. */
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
