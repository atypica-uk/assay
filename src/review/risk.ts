import path from "node:path";
import { z } from "zod";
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

/** Whether the change touches test files or repository rules expect tests. */
export type ChangeRiskTestState =
  | "touched"
  | "not-touched"
  | "not-expected"
  | "not-applicable"
  | "unknown";

/** The bounded context fields needed for a change-risk assessment. */
export interface ChangeRiskInput {
  files: readonly ChangedFile[];
  filesSkipped?: number;
  truncations?: readonly string[];
  degraded?: readonly string[];
}

/** One ordered repository-specific path rule for change-risk evaluation. */
export interface ChangeRiskRule {
  paths: string[];
  kind?: ChangeRiskKind;
  blastRadius?: "low" | "medium" | "high";
  testExpectation?: "expected" | "not-expected";
  reason?: string;
}

/** Repository-specific change-risk rules accepted by the evaluation assessor. */
export interface ChangeRiskRules {
  version: 1;
  rules: ChangeRiskRule[];
  thresholds?: {
    largeLines?: number;
    largeFiles?: number;
    untestedApplicationLines?: number;
    untestedApplicationFiles?: number;
  };
}

/** Validates repository-specific change-risk rules for evaluation. */
export const changeRiskRulesSchema: z.ZodType<ChangeRiskRules> = z.strictObject({
  version: z.literal(1),
  rules: z
    .array(
      z.strictObject({
        paths: z.array(z.string().min(1).max(1024)).min(1).max(50),
        kind: z.enum(changeRiskKinds).optional(),
        blastRadius: z.enum(["low", "medium", "high"]).optional(),
        testExpectation: z.enum(["expected", "not-expected"]).optional(),
        reason: z.string().min(1).max(200).optional(),
      }),
    )
    .max(200)
    .default([]),
  thresholds: z
    .strictObject({
      largeLines: z.number().int().min(1).max(1_000_000).optional(),
      largeFiles: z.number().int().min(1).max(100_000).optional(),
      untestedApplicationLines: z.number().int().min(1).max(1_000_000).optional(),
      untestedApplicationFiles: z.number().int().min(1).max(100_000).optional(),
    })
    .optional(),
});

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

const DEFAULT_LARGE_CHANGED_LINES = 800;
const DEFAULT_LARGE_FILES = 40;
const DEFAULT_UNTESTED_APP_CHANGED_LINES = 100;
const DEFAULT_UNTESTED_APP_FILES = 5;
const MAX_REASONS = 5;

type BlastRadius = "low" | "medium" | "high";

const BLAST_RANK: Record<BlastRadius, number> = { low: 0, medium: 1, high: 2 };

function countLabel(count: number, singular: string): string {
  return `${count} ${count === 1 ? singular : `${singular}s`}`;
}

function matchesAny(filePath: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => path.matchesGlob(filePath, pattern));
}

function normalizePath(filePath: string): string {
  return filePath.replace(/^\.\//, "");
}

function classifyPath(filePath: string): ChangeRiskKind {
  const normalized = normalizePath(filePath);
  if (isAutomationPath(normalized)) return "automation";
  if (matchesAny(normalized, INFRASTRUCTURE_PATTERNS)) return "infrastructure";
  if (matchesAny(normalized, TEST_PATTERNS)) return "tests";
  if (matchesAny(normalized, DOCUMENTATION_PATTERNS)) return "docs";
  if (matchesAny(normalized, DEPENDENCY_PATTERNS)) return "dependencies";
  if (matchesAny(normalized, CONFIGURATION_PATTERNS)) return "configuration";
  return "application";
}

function maxBlast(values: readonly BlastRadius[]): BlastRadius {
  let result: BlastRadius = "low";
  for (const value of values) {
    if (BLAST_RANK[value] > BLAST_RANK[result]) result = value;
  }
  return result;
}

function assessPath(filePath: string, rules: ChangeRiskRules | undefined): {
  kind: ChangeRiskKind;
  blastRadius?: BlastRadius;
  testExpectation?: "expected" | "not-expected";
} {
  const normalized = normalizePath(filePath);
  let kind: ChangeRiskKind | undefined;
  let blastRadius: BlastRadius | undefined;
  let testExpectation: "expected" | "not-expected" | undefined;
  for (const rule of rules?.rules ?? []) {
    if (!matchesAny(normalized, rule.paths)) continue;
    if (kind === undefined && rule.kind !== undefined) kind = rule.kind;
    if (blastRadius === undefined && rule.blastRadius !== undefined) {
      blastRadius = rule.blastRadius;
    }
    if (testExpectation === undefined && rule.testExpectation !== undefined) {
      testExpectation = rule.testExpectation;
    }
  }
  return {
    kind: kind ?? classifyPath(filePath),
    ...(blastRadius === undefined ? {} : { blastRadius }),
    ...(testExpectation === undefined ? {} : { testExpectation }),
  };
}

interface FileRisk {
  kinds: Set<ChangeRiskKind>;
  blastRadius: BlastRadius;
  testExpectation: "expected" | "not-expected";
}

function assessFile(file: ChangedFile, rules: ChangeRiskRules | undefined): FileRisk {
  const candidates = [file.path, ...(file.previousPath === undefined ? [] : [file.previousPath])];
  const paths = candidates.map((candidate) => assessPath(candidate, rules));
  const kinds = new Set(paths.map((entry) => entry.kind));
  const sensitive = detectSensitiveFiles([file]).length > 0;
  const builtInBlast: BlastRadius =
    sensitive || kinds.has("automation") || kinds.has("infrastructure")
      ? "high"
      : kinds.has("application") || kinds.has("configuration") || kinds.has("dependencies")
        ? "medium"
        : "low";
  const ruleBlasts = paths
    .map((entry) => entry.blastRadius)
    .filter((entry): entry is BlastRadius => entry !== undefined);
  const blastRadius: BlastRadius = sensitive
    ? "high"
    : ruleBlasts.length > 0
      ? maxBlast(ruleBlasts)
      : builtInBlast;
  const testExpectation =
    paths.find((entry) => entry.testExpectation !== undefined)?.testExpectation ?? "expected";
  return { kinds, blastRadius, testExpectation };
}

function matchingRuleReasons(
  files: readonly ChangedFile[],
  rules: ChangeRiskRules | undefined,
): string[] {
  if (rules === undefined) return [];
  const reasons: string[] = [];
  for (const rule of rules.rules) {
    if (rule.reason === undefined || reasons.includes(rule.reason)) continue;
    const matched = files.some((file) =>
      [file.path, ...(file.previousPath === undefined ? [] : [file.previousPath])].some(
        (candidate) =>
          matchesAny(normalizePath(candidate), rule.paths),
      ),
    );
    if (matched) reasons.push(rule.reason);
  }
  return reasons;
}

/** Returns a deterministic change-risk assessment without config, model or network input. */
export function assessChangeRisk(
  input: ChangeRiskInput,
  rules?: ChangeRiskRules,
): ChangeRiskAssessment {
  const parsedRules = rules === undefined ? undefined : changeRiskRulesSchema.parse(rules);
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

  const risks = files.map((file) => assessFile(file, parsedRules));
  const kinds = new Set<ChangeRiskKind>();
  for (const risk of risks) {
    for (const kind of risk.kinds) kinds.add(kind);
  }
  const change = CHANGE_KIND_ORDER.filter((kind) => kinds.has(kind));
  const hasBehavior = change.some((kind) => BEHAVIOR_KINDS.has(kind));
  const hasTests = kinds.has("tests");
  const behaviorExpectations = risks
    .filter((risk) => [...risk.kinds].some((kind) => BEHAVIOR_KINDS.has(kind)))
    .map((risk) => risk.testExpectation);
  const tests: ChangeRiskTestState = incomplete
    ? "unknown"
    : files.length === 0 || !hasBehavior
      ? "not-applicable"
      : hasTests
        ? "touched"
        : behaviorExpectations.every((expectation) => expectation === "not-expected")
          ? "not-expected"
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
  const thresholds = parsedRules?.thresholds ?? {};
  const largeLines = thresholds.largeLines ?? DEFAULT_LARGE_CHANGED_LINES;
  const largeFiles = thresholds.largeFiles ?? DEFAULT_LARGE_FILES;
  const untestedLines =
    thresholds.untestedApplicationLines ?? DEFAULT_UNTESTED_APP_CHANGED_LINES;
  const untestedFiles =
    thresholds.untestedApplicationFiles ?? DEFAULT_UNTESTED_APP_FILES;
  const large = hasBehavior && (changedLines >= largeLines || fileCount >= largeFiles);
  const untestedApplication =
    hasApplication &&
    tests === "not-touched" &&
    (changedLines >= untestedLines || fileCount >= untestedFiles);
  const blastRadius: ChangeRiskAssessment["dimensions"]["blastRadius"] = incomplete
    ? "unknown"
    : large
      ? "high"
      : maxBlast(risks.map((risk) => risk.blastRadius));

  let level: ChangeRiskLevel;
  if (incomplete) level = "unknown";
  else if (files.length === 0) level = "low";
  else if (blastRadius === "high") level = "high";
  else if (
    tests === "not-touched" &&
    (hasConfiguration || hasDependencies || untestedApplication)
  ) {
    level = "high";
  } else if (blastRadius === "medium") {
    level = "medium";
  } else level = "low";

  const reasons: string[] = [];
  const addReason = (reason: string): void => {
    if (reasons.length < MAX_REASONS && !reasons.includes(reason)) reasons.push(reason);
  };
  if (filesSkipped > 0) addReason("review context incomplete: files skipped");
  if (truncations.length > 0) addReason("review context incomplete: truncated context");
  if (degraded.length > 0) addReason("review context incomplete: degraded prefetch");
  if (files.length === 0 && !incomplete) addReason("no changed files reported");
  for (const reason of matchingRuleReasons(files, parsedRules)) addReason(reason);
  const sensitiveReasons = Array.from(
    new Set(
      sensitive
        .map((entry) => ({
          path: normalizePath(entry.path),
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
