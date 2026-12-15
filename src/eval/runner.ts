import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AssayError } from "../errors.js";
import type { LoadedConfig } from "../config/config.js";
import { loadConfig } from "../config/config.js";
import type { ReviewEngine } from "../review/engine.js";
import { createFoundryReviewEngine } from "../review/foundry/engine.js";
import { resolveReviewProfile } from "../review/profile.js";
import { buildAgents } from "../review/foundry/workflow.js";
import { runReview } from "../review/run.js";
import { loadCorpus, loadScriptedModel, type CorpusCase } from "./corpus.js";
import { createScriptedFoundry } from "./scripted.js";
import { defaultEvalConfig } from "./corpus.js";
import { scoreCase, summarize, type CaseScore, type EvalSummary } from "./score.js";

export type EvalMode = "replay" | "live";

export interface EvalCorpusRunOptions {
  /** Absolute path to the corpus root holding one directory per case. */
  corpusDir: string;
  mode: EvalMode;
  /** Working directory used to resolve fixture and config paths. */
  cwd: string;
  /** Process environment for live runs; replay runs always use an empty env. */
  env?: NodeJS.ProcessEnv;
  /** Case ids to run; defaults to every case in the corpus. */
  filter?: readonly string[];
  /** Config applied to cases that do not ship their own assay.json. */
  fallbackConfig?: string;
  /** Directory for per-case raw payload artifacts; omitted to retain none. */
  rawDir?: string;
}

export interface EvalCorpusRun {
  summary: EvalSummary;
}

function failureOf(error: unknown): { code: string; message: string } {
  if (error instanceof AssayError) {
    return { code: error.code, message: error.message.slice(0, 2_000) };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { code: "REVIEW_FAILED", message: message.slice(0, 2_000) };
}

/** Writes one case's raw payload artifact; raw output never carries secrets. */
function writeRawArtifact(
  rawDir: string,
  corpusCase: CorpusCase,
  record: { id: string; payload?: unknown; failure?: { code: string; message: string } },
): void {
  const file = path.join(rawDir, `${corpusCase.id}.json`);
  try {
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  } catch (error) {
    throw new AssayError({
      code: "IO_FAILED",
      message: `Eval raw artifact could not be written: ${file}`,
      cause: error,
    });
  }
}

/** Builds the review engine for one case run. */
function engineFor(corpusCase: CorpusCase, mode: EvalMode, loaded: LoadedConfig): ReviewEngine {
  if (mode === "live") return createFoundryReviewEngine();
  const profile = resolveReviewProfile(loaded.config);
  const agents = new Map(
    buildAgents(profile.config).map((agent) => [agent.id, agent] as const),
  );
  const scripted = createScriptedFoundry(loadScriptedModel(corpusCase, mode), agents);
  return createFoundryReviewEngine({ create: async () => scripted });
}

/** Loads the effective config for one case: case config, fallback, or defaults. */
function configFor(corpusCase: CorpusCase, fallbackConfig: string | undefined, cwd: string): LoadedConfig {
  if (corpusCase.configPath !== undefined) {
    return loadConfig(corpusCase.configPath, cwd);
  }
  if (fallbackConfig !== undefined) {
    return loadConfig(fallbackConfig, cwd);
  }
  return {
    path: "(eval defaults)",
    directory: cwd,
    workspace: cwd,
    config: defaultEvalConfig(),
  };
}

function selectCases(corpusDir: string, filter: readonly string[] | undefined): CorpusCase[] {
  const cases = loadCorpus(corpusDir);
  if (filter === undefined) return cases;
  const byId = new Map(cases.map((corpusCase) => [corpusCase.id, corpusCase] as const));
  const selected: CorpusCase[] = [];
  for (const id of filter) {
    const corpusCase = byId.get(id);
    if (corpusCase === undefined) {
      throw new AssayError({
        code: "EVAL_INVALID",
        message: `Eval filter names an unknown case: ${id}`,
      });
    }
    selected.push(corpusCase);
  }
  return selected;
}

/** Runs every selected corpus case against its ground truth and aggregates. */
export async function runEvalCorpus(options: EvalCorpusRunOptions): Promise<EvalCorpusRun> {
  const cases = selectCases(options.corpusDir, options.filter);
  const scores: CaseScore[] = [];
  for (const corpusCase of cases) {
    const started = Date.now();
    let payload;
    let telemetry;
    let failure;
    try {
      const loaded = configFor(corpusCase, options.fallbackConfig, options.cwd);
      const engine = engineFor(corpusCase, options.mode, loaded);
      const run = await runReview({
        config: loaded,
        fixture: corpusCase.directory,
        cwd: options.cwd,
        env: options.mode === "replay" ? {} : (options.env ?? process.env),
        engine,
      });
      payload = run.payload;
      telemetry = run.telemetry;
    } catch (error) {
      failure = failureOf(error);
    }
    if (options.rawDir !== undefined) {
      writeRawArtifact(options.rawDir, corpusCase, {
        id: corpusCase.id,
        ...(payload === undefined ? {} : { payload }),
        ...(failure === undefined ? {} : { failure }),
      });
    }
    scores.push(
      scoreCase({
        id: corpusCase.id,
        title: corpusCase.meta.title,
        groundTruth: corpusCase.groundTruth,
        ...(payload === undefined ? {} : { payload }),
        ...(telemetry === undefined ? {} : { telemetry }),
        ...(failure === undefined ? {} : { failure }),
        wallMs: Date.now() - started,
      }),
    );
  }
  return {
    summary: summarize({
      mode: options.mode,
      // Record the corpus relative to the working directory so recorded
      // baselines stay machine-independent and committable.
      corpus: path.relative(options.cwd, options.corpusDir) || options.corpusDir,
      totalCases: cases.length,
      scores,
    }),
  };
}