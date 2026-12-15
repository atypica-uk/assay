export const SIGINT_EXIT_CODE = 130;
export const SIGTERM_EXIT_CODE = 143;

/** Minimal signal source so CLI signal wiring can be unit-tested. */
export interface SignalSource {
  once(signal: NodeJS.Signals, listener: () => void): unknown;
}

/** Binds SIGINT/SIGTERM to an AbortController; the first signal wins. */
export function bindAbortSignals(
  controller: AbortController,
  source: SignalSource = process,
): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    source.once(signal, () => {
      if (!controller.signal.aborted) controller.abort(signal);
    });
  }
}

/** Conventional 128 + signal exit code for a signal-aborted review. */
export function abortExitCode(signal: AbortSignal | undefined): number {
  if (signal?.aborted !== true) return 1;
  return signal.reason === "SIGTERM" ? SIGTERM_EXIT_CODE : SIGINT_EXIT_CODE;
}
