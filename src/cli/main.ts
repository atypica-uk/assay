import { defaultIO, runCli, type CliIO } from "./run.js";
import { bindAbortSignals, type SignalSource } from "./signals.js";

export interface CliMainOptions {
  /** Signal source used for review commands; injectable for tests. */
  signals?: SignalSource;
}

/**
 * Runs the CLI entrypoint. Only `review` consumes an abort controller, so
 * other commands (notably long-running live evals) keep Node's default signal
 * termination behavior.
 */
export async function runMain(
  argv: readonly string[],
  io: CliIO = defaultIO(),
  options: CliMainOptions = {},
): Promise<number> {
  if (argv[0] !== "review") return runCli(argv, io);
  const controller = new AbortController();
  bindAbortSignals(controller, options.signals ?? process);
  return runCli(argv, { ...io, signal: controller.signal });
}
