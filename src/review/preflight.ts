import { readdirSync } from "node:fs";
import path from "node:path";
import { AssayError } from "../errors.js";

/**
 * Name-based credential preflight for isolated mode.
 *
 * Isolated mode mounts the workspace read-only into the agent container, so
 * any credential file inside the workspace becomes readable by the agent.
 * The preflight refuses a workspace containing known credential shapes before
 * Foundry starts. It is deliberately name-based and bounded, not a full
 * secret scanner: it catches the shapes the issue calls out (environment
 * files, persisted git auth and Google credential files) and documents its
 * limits. Contents are never read, logged or included in errors.
 */

/** Dependency and cache directories the walk skips; credentials do not live there. */
const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  ".venv",
  "venv",
  "vendor",
  "__pycache__",
  ".gradle",
  ".m2",
  ".cargo",
  "target",
  ".next",
  ".cache",
]);

/** Conventional placeholder environment files that are safe by convention. */
const ENV_PLACEHOLDER = /^\.env\.(example|sample|template|dist|defaults)$/i;

/** High-confidence credential basenames; the first matching rule wins. */
const CREDENTIAL_BASENAMES: ReadonlyArray<[RegExp, string]> = [
  [/^\.env$/i, "environment file"],
  [/^\.env\..+/i, "environment file"],
  [/^(\.git-credentials|_netrc|\.netrc)$/i, "persisted git auth"],
  [/^application_default_credentials\.json$/i, "Google application-default credentials"],
  [/^client_secret[^/]*\.json$/i, "Google OAuth client secret"],
  [/^google[-_]credentials[^/]*\.json$/i, "Google credential file"],
  [/service-account[^/]*\.json$/i, "Google service-account key"],
];

/** Bound on walked entries so a pathological workspace cannot hang the run. */
const MAX_SCAN_ENTRIES = 50_000;

/** One refused workspace file: its workspace-relative path and why. */
export interface CredentialFinding {
  path: string;
  reason: string;
}

function classify(basename: string): string | undefined {
  if (ENV_PLACEHOLDER.test(basename)) return undefined;
  for (const [pattern, reason] of CREDENTIAL_BASENAMES) {
    if (pattern.test(basename)) return reason;
  }
  return undefined;
}

/**
 * Walks a workspace and returns credential-shaped files by name. Symlinks are
 * never followed, dependency directories are skipped and the walk is bounded;
 * an unbounded or unreadable workspace fails closed with `CONFIG_INVALID`.
 */
export function findCredentialFiles(workspace: string): CredentialFinding[] {
  const findings: CredentialFinding[] = [];
  let scanned = 0;
  const stack: string[] = [workspace];
  while (stack.length > 0) {
    const directory = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      throw new AssayError({
        code: "CONFIG_INVALID",
        message: `Credential preflight could not read the workspace directory: ${directory}`,
        cause: error,
      });
    }
    for (const entry of entries) {
      scanned += 1;
      if (scanned > MAX_SCAN_ENTRIES) {
        throw new AssayError({
          code: "CONFIG_INVALID",
          message: `Credential preflight scanned more than ${MAX_SCAN_ENTRIES} workspace entries without completing; the workspace is too large or contains a cycle`,
        });
      }
      if (entry.isSymbolicLink()) continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) stack.push(full);
        continue;
      }
      const reason = classify(entry.name);
      if (reason !== undefined) {
        findings.push({ path: path.relative(workspace, full), reason });
      }
    }
  }
  findings.sort((left, right) => left.path.localeCompare(right.path));
  return findings;
}

/**
 * Refuses a workspace containing credential files before the agent starts.
 * The error lists workspace-relative paths only, never file contents.
 */
export function assertCleanWorkspace(workspace: string): void {
  const findings = findCredentialFiles(workspace);
  if (findings.length === 0) return;
  const listed = findings
    .slice(0, 20)
    .map((finding) => `  ${finding.path} (${finding.reason})`)
    .join("\n");
  const remainder = findings.length > 20 ? `\n  …and ${findings.length - 20} more` : "";
  throw new AssayError({
    code: "CONFIG_INVALID",
    message:
      `Isolated mode refuses a workspace containing credential files; they would be ` +
      `mounted read-only into the agent container. Move these files outside the ` +
      `workspace or use runtime.mode "embedded" on a trusted host:\n${listed}${remainder}`,
  });
}

/**
 * Enforces the isolated-mode host requirement: Foundry's isolated executor
 * needs a Linux host with a Docker or Podman daemon. macOS/Windows cannot
 * provide the container-created Unix-socket topology, so fail early with the
 * documented fallback instead of a confusing container error.
 */
export function assertIsolatedHost(platform: NodeJS.Platform = process.platform): void {
  if (platform === "linux") return;
  throw new AssayError({
    code: "CONFIG_INVALID",
    message:
      `runtime.mode "isolated" requires a Linux host with a Docker or Podman daemon; ` +
      `this host is "${platform}". Use runtime.mode "embedded" as the documented ` +
      `fallback and see docs/troubleshooting.md for the host requirements.`,
  });
}
