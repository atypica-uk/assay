import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AssayConfig, LoadedConfig } from "../config/config.js";
import {
  assayConfigSchema,
  readConfigDocument,
  resolveConfig,
} from "../config/config.js";
import { reviewVerdicts } from "../contracts/review.js";
import { AssayError } from "../errors.js";
import type { ScriptedModel } from "./scripted.js";

const caseIdPattern = /^[a-z0-9][a-z0-9-]*$/;

const relativePosixPath = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => !value.startsWith("/"), "must be a repository-relative path")
  .refine(
    (value) => !value.split("/").includes("..") && !value.includes("\\"),
    "must not contain traversal or backslashes",
  );

export const caseMetaSchema = z.strictObject({
  version: z.literal(1),
  title: z.string().min(1).max(200),
  tags: z.array(z.string().min(1).max(50)).max(20).optional(),
  notes: z.string().max(2_000).optional(),
});
export type CaseMeta = z.infer<typeof caseMetaSchema>;

/** One ground-truth finding expectation; anchors and/or a title pattern match. */
export const groundTruthFindingSchema = z.strictObject({
  key: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-]*$/, "must be a lowercase key"),
  criterion: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-]*$/, "must be a lowercase criterion id"),
  severity: z.enum(["blocker", "major", "minor", "nit"]).optional(),
  anchor: z
    .strictObject({
      path: relativePosixPath,
      startLine: z.number().int().positive(),
      endLine: z.number().int().positive().optional(),
    })
    .refine(
      (anchor) => anchor.endLine === undefined || anchor.endLine >= anchor.startLine,
      { message: "endLine must be greater than or equal to startLine", path: ["endLine"] },
    )
    .optional(),
  titlePattern: z.string().min(1).max(200).optional(),
  lineTolerance: z.number().int().min(0).max(100).default(0),
  blocking: z.boolean().default(false),
});
export type GroundTruthFinding = z.infer<typeof groundTruthFindingSchema>;

export const groundTruthSchema = z.strictObject({
  version: z.literal(1),
  /** Expected final verdict; absent or null means the verdict is not scored. */
  verdict: z.enum(reviewVerdicts).nullable().optional(),
  findings: z.array(groundTruthFindingSchema).max(200).default([]),
});
export type GroundTruth = z.infer<typeof groundTruthSchema>;

/** One loaded corpus case. */
export interface CorpusCase {
  id: string;
  directory: string;
  meta: CaseMeta;
  groundTruth: GroundTruth;
  /** Case configuration file, when the case ships one. */
  configPath: string | undefined;
  /** Scripted model file, required for replay mode. */
  scriptedPath: string | undefined;
}

function invalid(message: string, cause?: unknown): never {
  throw new AssayError({ code: "EVAL_INVALID", message, cause });
}

function readJson(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    invalid(`Eval file could not be read: ${file}`, error);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    invalid(`Eval file is not valid JSON: ${file}`, error);
  }
}

function parseWith<T>(schema: z.ZodType<T>, input: unknown, file: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    invalid(`Eval input is invalid: ${file}`, parsed.error.issues);
  }
  return parsed.data;
}

/** The minimal configuration used for cases without their own assay.json. */
export function defaultEvalConfig(): AssayConfig {
  return assayConfigSchema.parse({
    version: 1,
    model: { provider: "test", model: "test-model" },
    review: { suggestions: { enabled: false } },
  });
}

function loadGroundTruth(caseDir: string): GroundTruth {
  const file = path.join(caseDir, "expected", "ground-truth.json");
  if (!existsSync(file)) {
    invalid(`Eval case is missing its ground truth: ${file}`);
  }
  const groundTruth = parseWith(groundTruthSchema, readJson(file), file);
  const keys = new Set<string>();
  for (const finding of groundTruth.findings) {
    if (keys.has(finding.key)) {
      invalid(`Eval case ${caseDir} has duplicate ground-truth key "${finding.key}"`);
    }
    keys.add(finding.key);
    if (finding.anchor === undefined && finding.titlePattern === undefined) {
      invalid(
        `Eval case ${path.basename(caseDir)} ground-truth finding "${finding.key}" needs an anchor or a titlePattern to be matchable`,
      );
    }
    if (finding.titlePattern !== undefined) {
      try {
        new RegExp(finding.titlePattern);
      } catch (error) {
        invalid(
          `Eval case ${path.basename(caseDir)} ground-truth finding "${finding.key}" has an invalid titlePattern`,
          error,
        );
      }
    }
  }
  return groundTruth;
}

function loadCase(directory: string): CorpusCase {
  const id = path.basename(directory);
  if (!caseIdPattern.test(id)) {
    invalid(`Eval case directory "${id}" must be a lowercase id (a-z, 0-9, -)`);
  }
  const prFile = path.join(directory, "pr.json");
  if (!existsSync(prFile)) {
    invalid(`Eval case ${id} is missing its context: ${prFile}`);
  }
  const metaFile = path.join(directory, "case.json");
  const meta = existsSync(metaFile)
    ? parseWith(caseMetaSchema, readJson(metaFile), metaFile)
    : { version: 1 as const, title: id };
  const configFile = path.join(directory, "assay.json");
  const scriptedFile = path.join(directory, "scripted-model.json");
  return {
    id,
    directory,
    meta,
    groundTruth: loadGroundTruth(directory),
    configPath: existsSync(configFile) ? configFile : undefined,
    scriptedPath: existsSync(scriptedFile) ? scriptedFile : undefined,
  };
}

/** Loads every case directory under a corpus root, failing closed on any gap. */
export function loadCorpus(root: string): CorpusCase[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    invalid(`Eval corpus could not be read: ${root}`, error);
  }
  const cases: CorpusCase[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(root, entry.name);
    cases.push(loadCase(directory));
  }
  cases.sort((left, right) => left.id.localeCompare(right.id));
  if (cases.length === 0) {
    invalid(`Eval corpus contains no cases: ${root}`);
  }
  return cases;
}

/** Loads the scripted model for a case; replay mode requires it. */
export function loadScriptedModel(corpusCase: CorpusCase, mode: "replay" | "live"): ScriptedModel {
  if (mode === "live") return {};
  if (corpusCase.scriptedPath === undefined) {
    invalid(
      `Eval case "${corpusCase.id}" has no scripted-model.json; replay mode needs one`,
    );
  }
  return parseWith(
    z.looseObject({
      finder: z.unknown().optional(),
      verifier: z.unknown().optional(),
      suggester: z.unknown().optional(),
      summarizer: z.unknown().optional(),
      usage: z.unknown().optional(),
    }),
    readJson(corpusCase.scriptedPath),
    corpusCase.scriptedPath,
  ) as ScriptedModel;
}

function isConfigRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeConfigRaw(base: unknown, override: unknown): unknown {
  if (!isConfigRecord(base) || !isConfigRecord(override)) return override;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const existing = base[key];
    const mergedValue =
      isConfigRecord(existing) && isConfigRecord(value)
        ? mergeConfigRaw(existing, value)
        : value;
    Object.defineProperty(merged, key, {
      value: mergedValue,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return merged;
}

/**
 * Loads a case configuration with an optional override config merged over it.
 * Override fields win; arrays are replaced. Without either file the neutral
 * eval defaults apply to the working directory.
 */
export function loadCaseConfig(
  corpusCase: CorpusCase,
  overrideFile?: string,
  cwd: string = process.cwd(),
): LoadedConfig {
  const caseDocument =
    corpusCase.configPath === undefined
      ? undefined
      : readConfigDocument(corpusCase.configPath, cwd);
  const overrideDocument =
    overrideFile === undefined ? undefined : readConfigDocument(overrideFile, cwd);
  if (caseDocument !== undefined && overrideDocument !== undefined) {
    const raw = mergeConfigRaw(caseDocument.raw, overrideDocument.raw);
    const overridePaths = isConfigRecord(overrideDocument.raw)
      ? overrideDocument.raw.paths
      : undefined;
    const overrideWorkspace =
      isConfigRecord(overridePaths) &&
      Object.hasOwn(overridePaths, "workspace");
    const directory = overrideWorkspace
      ? overrideDocument.directory
      : caseDocument.directory;
    return resolveConfig(
      raw,
      `${caseDocument.path} + ${overrideDocument.path}`,
      directory,
    );
  }
  if (caseDocument !== undefined) {
    return resolveConfig(caseDocument.raw, caseDocument.path, caseDocument.directory);
  }
  if (overrideDocument !== undefined) {
    return resolveConfig(
      overrideDocument.raw,
      overrideDocument.path,
      overrideDocument.directory,
    );
  }
  return {
    path: "(eval defaults)",
    directory: cwd,
    workspace: cwd,
    config: defaultEvalConfig(),
  };
}