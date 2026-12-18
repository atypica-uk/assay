import path from "node:path";
import type { ChangedFile } from "../context/context.js";
import { detectSensitiveFiles, isAutomationPath } from "../context/risk.js";

/** Change categories reported by the deterministic change-risk heuristic. */
export const changeRiskKinds = [
  "docs",
  "tests",
  "application",
  "configuration",
  "infrastructure",
  "automation",
  "dependencies",
] as const;

/** One change category produced by the change-risk heuristic. */
export type ChangeRiskKind = (typeof changeRiskKinds)[number];

/** Completeness of the context used for change-risk assessment. */
export type ChangeRiskStatus = "complete" | "partial" | "unknown";

/** Coarse change-risk level derived from the assessed dimensions. */
export type ChangeRiskLevel = "low" | "medium" | "high" | "unknown";

/** Whether the change touches test files relative to behavioral changes. */
export type ChangeRiskTestState =
  | "touched"
  | "not-touched"
  | "not-applicable"
  | "unknown";

/** The bounded context fields needed for a change-risk assessment. */
export interface ChangeRiskInput {
  files: readonly ChangedFile[];
  filesSkipped?: number;
  truncations?: readonly string[];
  degraded?: readonly string[];
}

/** Deterministic PR-level change-risk dimensions and bounded reasons. */
export interface ChangeRiskAssessment {
  status: ChangeRiskStatus;
  level: ChangeRiskLevel;
  dimensions: {
    change: ChangeRiskKind[];
    blastRadius: "low" | "medium" | "high" | "unknown";
    tests: ChangeRiskTestState;
  };
  reasons: string[];
}

const CHANGE_KIND_ORDER: readonly ChangeRiskKind[] = [
  "docs",
  "tests",
  "application",
  "configuration",
  "infrastructure",
  "automation",
  "dependencies",
];

const TEST_PATTERNS = [
  "test/**",
  "tests/**",
  "spec/**",
  "specs/**",
  "**/test/**",
  "**/tests/**",
  "**/__tests__/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/*_test.*",
] as const;

const DOCUMENTATION_PATTERNS = [
  "docs/**",
  "**/*.md",
  "**/*.mdx",
  "**/*.rst",
  "**/README*",
  "**/CHANGELOG*",
  "**/LICENSE*",
  "**/CONTRIBUTING*",
] as const;

const INFRASTRUCTURE_PATTERNS = [
  "**/*.tf",
  "**/*.tfvars",
  "**/*.hcl",
  "infra/**",
  "infrastructure/**",
  "k8s/**",
  "kubernetes/**",
  "helm/**",
  "charts/**",
  "migrations/**",
  "**/migrations/**",
  "Dockerfile",
  "**/Dockerfile",
  "Dockerfile.*",
  "**/Dockerfile.*",
  "docker-compose*.yml",
  "**/docker-compose*.yml",
  "docker-compose*.yaml",
  "**/docker-compose*.yaml",
] as const;

const DEPENDENCY_PATTERNS = [
  "package.json",
  "**/package.json",
  "package-lock.json",
  "**/package-lock.json",
  "npm-shrinkwrap.json",
  "**/npm-shrinkwrap.json",
  "yarn.lock",
  "**/yarn.lock",
  "pnpm-lock.yaml",
  "**/pnpm-lock.yaml",
  "pyproject.toml",
  "**/pyproject.toml",
  "poetry.lock",
  "**/poetry.lock",
  "requirements*.txt",
  "**/requirements*.txt",
  "Pipfile",
  "**/Pipfile",
  "Pipfile.lock",
  "**/Pipfile.lock",
  "Cargo.toml",
  "**/Cargo.toml",
  "Cargo.lock",
  "**/Cargo.lock",
  "go.mod",
  "**/go.mod",
  "go.sum",
  "**/go.sum",
  "Gemfile",
  "**/Gemfile",
  "Gemfile.lock",
  "**/Gemfile.lock",
  "composer.json",
  "**/composer.json",
  "composer.lock",
  "**/composer.lock",
] as const;

const CONFIGURATION_PATTERNS = [
  "**/*.json",
  "**/*.yaml",
  "**/*.yml",
  "**/*.toml",
  "**/*.ini",
  "**/*.cfg",
  "**/*.conf",
  "**/*.properties",
  "**/.env",
  "**/.env.*",
  "CODEOWNERS",
  "**/CODEOWNERS",
] as const;

const BEHAVIOR_KINDS: ReadonlySet<ChangeRiskKind> = new Set([
  "application",
  "configuration",
  "infrastructure",
  "automation",
  "dependencies",
]);

const LARGE_CHANGED_LINES = 800;
const LARGE_FILES = 40;
const UNTESTED_APP_CHANGED_LINES = 100;
const UNTESTED_APP_FILES = 5;
const MAX_REASONS = 5;

function countLabel(count: number, singular: string): string {
  return `${count} ${count === 1 ? singular : `${singular}s`}`;
}

function matchesAny(filePath: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => path.matchesGlob(filePath, pattern));
}

function classifyPath(filePath: string): ChangeRiskKind {
  const normalized = filePath.replace(/^\.\//, "");
  if (isAutomationPath(normalized)) return "automation";
  if (matchesAny(normalized, INFRASTRUCTURE_PATTERNS)) return "infrastructure";
  if (matchesAny(normalized, TEST_PATTERNS)) return "tests";
  if (matchesAny(normalized, DOCUMENTATION_PATTERNS)) return "docs";
  if (matchesAny(normalized, DEPENDENCY_PATTERNS)) return "dependencies";
  if (matchesAny(normalized, CONFIGURATION_PATTERNS)) return "configuration";
  return "application";
}

function fileKinds(file: ChangedFile): Set<ChangeRiskKind> {
  const kinds = new Set<ChangeRiskKind>();
  for (const candidate of [file.path, file.previousPath]) {
    if (candidate === undefined) continue;
    kinds.add(classifyPath(candidate));
  }
  return kinds;
}

/** Returns a deterministic change-risk assessment without config, model or network input. */
export function assessChangeRisk(input: ChangeRiskInput): ChangeRiskAssessment {
  const files = input.files;
  const filesSkipped = input.filesSkipped ?? 0;
  const truncations = input.truncations ?? [];
  const degraded = input.degraded ?? [];
  const incomplete = filesSkipped > 0 || truncations.length > 0 || degraded.length > 0;
  const status: ChangeRiskStatus = incomplete
    ? files.length === 0
      ? "unknown"
      : "partial"
    : "complete";

  const kinds = new Set<ChangeRiskKind>();
  for (const file of files) {
    for (const kind of fileKinds(file)) kinds.add(kind);
  }
  const change = CHANGE_KIND_ORDER.filter((kind) => kinds.has(kind));
  const hasBehavior = change.some((kind) => BEHAVIOR_KINDS.has(kind));
  const hasTests = kinds.has("tests");
  const tests: ChangeRiskTestState = incomplete
    ? "unknown"
    : files.length === 0
      ? "not-applicable"
      : !hasBehavior
        ? "not-applicable"
        : hasTests
          ? "touched"
          : "not-touched";

  const sensitive = detectSensitiveFiles(files);
  const hasSensitive = sensitive.length > 0;
  const hasInfrastructure = kinds.has("infrastructure");
  const hasAutomation = kinds.has("automation");
  const hasApplication = kinds.has("application");
  const hasConfiguration = kinds.has("configuration");
  const hasDependencies = kinds.has("dependencies");
  const changedLines = files.reduce(
    (total, file) => total + file.additions + file.deletions,
    0,
  );
  const fileCount = files.length;
  const large =
    hasBehavior && (changedLines >= LARGE_CHANGED_LINES || fileCount >= LARGE_FILES);
  const untestedApplication =
    hasApplication &&
    tests === "not-touched" &&
    (changedLines >= UNTESTED_APP_CHANGED_LINES || fileCount >= UNTESTED_APP_FILES);
  const blastRadius: ChangeRiskAssessment["dimensions"]["blastRadius"] = incomplete
    ? "unknown"
    : hasSensitive || hasInfrastructure || hasAutomation || large
      ? "high"
      : hasApplication || hasConfiguration || hasDependencies
        ? "medium"
        : "low";

  let level: ChangeRiskLevel;
  if (incomplete) level = "unknown";
  else if (files.length === 0) level = "low";
  else if (hasSensitive || hasInfrastructure || hasAutomation || large) level = "high";
  else if (hasConfiguration || hasDependencies) {
    level = tests === "touched" ? "medium" : "high";
  } else if (hasApplication) {
    level = untestedApplication ? "high" : "medium";
  } else level = "low";

  const reasons: string[] = [];
  const addReason = (reason: string): void => {
    if (reasons.length < MAX_REASONS && !reasons.includes(reason)) reasons.push(reason);
  };
  if (filesSkipped > 0) addReason("review context incomplete: files skipped");
  if (truncations.length > 0) addReason("review context incomplete: truncated context");
  if (degraded.length > 0) addReason("review context incomplete: degraded prefetch");
  if (files.length === 0 && !incomplete) addReason("no changed files reported");
  const sensitiveReasons = Array.from(
    new Set(
      sensitive
        .map((entry) => ({
          path: entry.path.replace(/^\.\//, ""),
          reason: entry.reason,
        }))
        .filter(
          (entry) => !isAutomationPath(entry.path) && entry.reason !== "container build",
        )
        .map((entry) => entry.reason),
    ),
  ).sort();
  if (sensitiveReasons.length > 0) {
    addReason(`changed sensitive path (${sensitiveReasons.join(", ")})`);
  }
  if (hasAutomation) addReason("changed automation/CI configuration");
  if (hasInfrastructure) addReason("changed infrastructure or migration files");
  if (hasDependencies) addReason("changed dependency manifests or lockfiles");
  if (hasConfiguration) addReason("changed configuration files");
  if (incomplete && hasApplication) addReason("changed application files");
  if (
    !incomplete &&
    change.length > 0 &&
    change.every((kind) => kind === "docs" || kind === "tests")
  ) {
    if (kinds.has("docs") && kinds.has("tests")) {
      addReason("documentation and test-file changes only");
    } else if (kinds.has("docs")) {
      addReason("documentation-only change");
    } else {
      addReason("test-only change");
    }
  }
  if (hasBehavior && !incomplete) {
    if (tests === "touched") addReason("test files touched in this change");
    else if (tests === "not-touched") {
      addReason(
        untestedApplication
          ? `application change without test-file changes (${countLabel(fileCount, "file")}, ${countLabel(changedLines, "changed line")})`
          : "behavioral change without test-file changes",
      );
    }
  }
  if (large && !incomplete) {
    addReason(
      `large change (${countLabel(fileCount, "file")}, ${countLabel(changedLines, "changed line")})`,
    );
  }

  return {
    status,
    level,
    dimensions: {
      change,
      blastRadius,
      tests,
    },
    reasons,
  };
}
