export interface FlushableStream {
  destroyed?: boolean;
  writableEnded?: boolean;
  write(chunk: string, callback?: (error?: Error | null) => void): unknown;
}

export interface ExitIO {
  stdout: FlushableStream;
  stderr: FlushableStream;
  exit(code: number): never;
}

/** Waits for queued writes on a stream to drain before process exit. */
export async function flushStream(stream: FlushableStream): Promise<void> {
  if (stream.destroyed === true || stream.writableEnded === true) return;
  await new Promise<void>((resolve) => {
    try {
      stream.write("", () => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * Flushes CLI output streams and exits explicitly. Embedded Foundry hosts can
 * leave watcher handles alive after close; waiting on the event loop would hang
 * the CLI after it has already produced its payload and telemetry.
 */
export async function exitCli(
  code: number,
  io: ExitIO = { stdout: process.stdout, stderr: process.stderr, exit: process.exit },
): Promise<never> {
  process.exitCode = code;
  await Promise.all([flushStream(io.stdout), flushStream(io.stderr)]);
  return io.exit(code);
}
