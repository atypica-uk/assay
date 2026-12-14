import path from "node:path";
import type { ChangedFile, SensitiveFile } from "./context.js";

const SENSITIVE_CHECKS: Array<[RegExp, string]> = [
  [/(^|\/)\.env(\..*)?$/i, "environment file"],
  [/(^|\/)(secrets?|credentials?)(\/|$)/i, "secret-bearing path"],
  [/(^|\/)(id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p12|pfx))$/i, "key material"],
  [/^\.github\/workflows\//i, "CI workflow"],
  [/(^|\/)(Dockerfile|docker-compose\.[^/]+)$/i, "container build"],
];

const AUTOMATION_PATTERNS = [
  ".github/workflows/**",
  ".github/actions/**",
  ".github/dependabot.yml",
  ".github/renovate.json",
  "renovate.json",
  ".gitlab-ci.yml",
  ".circleci/**",
  "Jenkinsfile",
  "azure-pipelines.yml",
  ".buildkite/**",
] as const;

/** Returns changed paths that merit extra security review attention. */
export function detectSensitiveFiles(
  files: readonly ChangedFile[],
): SensitiveFile[] {
  const seen = new Set<string>();
  const found: SensitiveFile[] = [];
  for (const file of files) {
    for (const candidate of [file.path, file.previousPath]) {
      if (candidate === undefined || seen.has(candidate)) continue;
      const check = SENSITIVE_CHECKS.find(([pattern]) => pattern.test(candidate));
      if (check === undefined) continue;
      seen.add(candidate);
      found.push({ path: candidate, reason: check[1] });
    }
  }
  return found.slice(0, 200);
}

/** Whether a path is CI, automation or dependency-bot configuration. */
export function isAutomationPath(filePath: string): boolean {
  const normalized = filePath.replace(/^\.\//, "");
  return AUTOMATION_PATTERNS.some((pattern) =>
    path.matchesGlob(normalized, pattern),
  );
}
