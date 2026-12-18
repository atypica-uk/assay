import { execFileSync } from "node:child_process";

/** Global options that disable auto maintenance for throwaway test repositories. */
const TEST_GIT_MAINTENANCE_ARGS = [
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
] as const;

/** Runs Git in a test repository with background auto-maintenance disabled. */
export function runGit(
  cwd: string,
  env: NodeJS.ProcessEnv,
  ...args: string[]
): string {
  return execFileSync("git", ["-C", cwd, ...TEST_GIT_MAINTENANCE_ARGS, ...args], {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
