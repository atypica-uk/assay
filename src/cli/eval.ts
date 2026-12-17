import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AssayError } from "../errors.js";
import { runEvalCorpus, type EvalMode } from "../eval/runner.js";
import { loadCorpus } from "../eval/corpus.js";
import {
  compareSummaries,
  evaluateThresholds,
  parseThresholds,
  type ComparisonRow,
} from "../eval/thresholds.js";
import { evalSummarySchema, type EvalSummary } from "../eval/score.js";
import type { CliIO } from "./run.js";

const EVAL_HELP = `Assay eval — evaluation harness for review quality

Usage:
  assay eval run [--corpus <dir>] [--mode replay|live] [--filter <ids>] [--config <file>] [--out <file>] [--thresholds <file>] [--baseline <file>] [--record-baseline] [--baseline-tolerance <n>]
  assay eval compare [--corpus <dir>] [--mode replay|live] [--config-a <file>] [--config-b <file>] [--out-a <file>] [--out-b <file>]
  assay eval help

Run options:
  --corpus <dir>            Corpus root (default: eval/corpus)
  --mode <mode>             replay (scripted models, no credentials) or live (real engines; requires ASSAY_LIVE=1)
  --filter <ids>            Comma-separated case ids to run; defaults to every case
  --config <file>           Config fields merged over each case's assay.json (alone when absent)
  --out <file>              Write the machine-readable run summary JSON here
  --raw <dir>               Write each case's raw payload artifact here
  --thresholds <file>       Fail when metrics breach these bounds (default: eval/thresholds.json when present)
  --baseline <file>         Compare against a recorded baseline (default: eval/baseline.json when present)
  --record-baseline          Write the run summary to the baseline file after a passing run
  --baseline-tolerance <n>  Relative band around baseline metrics; 0 flags any regression

Compare options:
  --config-a <file>         Config fields merged over each case's assay.json for pass A
  --config-b <file>         Config fields merged over each case's assay.json for pass B

Exit codes: 0 pass, 1 regressions or failed cases, 2 usage.
`;

interface RunArgs {
  corpus: string;
  mode: EvalMode;
  filter?: readonly string[];
  fallbackConfig?: string;
  out?: string;
  rawDir?: string;
  thresholds?: string;
  baseline?: string;
  recordBaseline: boolean;
  baselineTolerance: number;
}

interface CompareArgs {
  corpus: string;
  mode: EvalMode;
  configA?: string;
  configB?: string;
  outA?: string;
  outB?: string;
}

function usage(message: string): never {
  throw new AssayError({ code: "USAGE", message: `${message}\n\n${EVAL_HELP}` });
}

function takeValue(args: readonly string[], index: number, flag: string): [string, number] {
  const current = args[index]!;
  const equals = current.indexOf("=");
  if (equals !== -1) {
    const value = current.slice(equals + 1);
    if (value === "") usage(`${flag} requires a value`);
    return [value, index + 1];
  }
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) usage(`${flag} requires a value`);
  return [value, index + 2];
}

function parseMode(value: string, env: NodeJS.ProcessEnv): EvalMode {
  if (value !== "replay" && value !== "live") usage("--mode must be replay or live");
  if (value === "live" && env.ASSAY_LIVE !== "1") {
    usage("live eval mode requires ASSAY_LIVE=1; replay mode needs no credentials");
  }
  return value;
}

function parseRunArgs(args: readonly string[], env: NodeJS.ProcessEnv): RunArgs {
  const parsed: RunArgs = {
    corpus: "eval/corpus",
    mode: "replay",
    recordBaseline: false,
    baselineTolerance: 0,
  };
  const seen = new Set<string>();
  let index = 0;
  while (index < args.length) {
    const flag = args[index]!;
    const name = flag.split("=")[0]!;
    if (seen.has(name)) usage(`${name} was provided more than once`);
    seen.add(name);
    switch (name) {
      case "--corpus": {
        const [value, next] = takeValue(args, index, name);
        parsed.corpus = value;
        index = next;
        break;
      }
      case "--mode": {
        const [value, next] = takeValue(args, index, name);
        parsed.mode = parseMode(value, env);
        index = next;
        break;
      }
      case "--filter": {
        const [value, next] = takeValue(args, index, name);
        const ids = value
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry !== "");
        if (ids.length === 0) usage("--filter requires at least one case id");
        parsed.filter = ids;
        index = next;
        break;
      }
      case "--config": {
        const [value, next] = takeValue(args, index, name);
        parsed.fallbackConfig = value;
        index = next;
        break;
      }
      case "--out": {
        const [value, next] = takeValue(args, index, name);
        parsed.out = value;
        index = next;
        break;
      }
      case "--raw": {
        const [value, next] = takeValue(args, index, name);
        parsed.rawDir = value;
        index = next;
        break;
      }
      case "--thresholds": {
        const [value, next] = takeValue(args, index, name);
        parsed.thresholds = value;
        index = next;
        break;
      }
      case "--baseline": {
        const [value, next] = takeValue(args, index, name);
        parsed.baseline = value;
        index = next;
        break;
      }
      case "--record-baseline":
        if (flag.includes("=")) usage("--record-baseline does not take a value");
        parsed.recordBaseline = true;
        index += 1;
        break;
      case "--baseline-tolerance": {
        const [value, next] = takeValue(args, index, name);
        const tolerance = Number(value);
        if (!Number.isFinite(tolerance) || tolerance < 0) {
          usage("--baseline-tolerance must be a finite number >= 0");
        }
        parsed.baselineTolerance = tolerance;
        index = next;
        break;
      }
      default:
        usage(`Unknown option: ${flag}`);
    }
  }
  return parsed;
}

function parseCompareArgs(args: readonly string[], env: NodeJS.ProcessEnv): CompareArgs {
  const parsed: CompareArgs = { corpus: "eval/corpus", mode: "replay" };
  const seen = new Set<string>();
  let index = 0;
  while (index < args.length) {
    const flag = args[index]!;
    const name = flag.split("=")[0]!;
    if (seen.has(name)) usage(`${name} was provided more than once`);
    seen.add(name);
    switch (name) {
      case "--corpus": {
        const [value, next] = takeValue(args, index, name);
        parsed.corpus = value;
        index = next;
        break;
      }
      case "--mode": {
        const [value, next] = takeValue(args, index, name);
        parsed.mode = parseMode(value, env);
        index = next;
        break;
      }
      case "--config-a": {
        const [value, next] = takeValue(args, index, name);
        parsed.configA = value;
        index = next;
        break;
      }
      case "--config-b": {
        const [value, next] = takeValue(args, index, name);
        parsed.configB = value;
        index = next;
        break;
      }
      case "--out-a": {
        const [value, next] = takeValue(args, index, name);
        parsed.outA = value;
        index = next;
        break;
      }
      case "--out-b": {
        const [value, next] = takeValue(args, index, name);
        parsed.outB = value;
        index = next;
        break;
      }
      default:
        usage(`Unknown option: ${flag}`);
    }
  }
  return parsed;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(4).replace(/0+$/, "");
}

function renderSummary(io: CliIO, summary: EvalSummary): void {
  const lines: string[] = [];
  lines.push(
    `assay eval: ${summary.mode} mode over ${summary.cases.total} case(s); ${summary.cases.scored} scored, ${summary.cases.failed} failed`,
  );
  for (const score of summary.perCase) {
    const verdict = score.verdict === undefined ? "-" : score.verdict.correct ? "ok" : "wrong";
    const failure = score.failure === undefined ? "" : `  FAILED [${score.failure.code}]`;
    lines.push(
      `  ${score.id}: produced=${score.produced} expected=${score.expected} detected=${score.detected} fp=${score.falsePositives} dup=${score.duplicates} verdict=${verdict}${failure}`,
    );
  }
  const quality = summary.quality;
  lines.push(
    `quality: precision=${formatNumber(quality.precision)} recall=${formatNumber(quality.recall)} fpRate=${formatNumber(quality.falsePositiveRate)} dupRate=${formatNumber(quality.duplicateRate)}`,
  );
  lines.push(
    `usage: tokens=${summary.usage.totalTokens} cost=${formatEvalCost(summary.usage)} turns=${summary.usage.turns} latency p50=${summary.latency.p50Ms}ms p95=${summary.latency.p95Ms}ms`,
  );
  for (const line of lines) io.stdout(`${line}\n`);
}

function formatEvalCost(usage: {
  costUsd: number;
  costSource?: "reported" | "estimated" | "unknown" | "none";
  unpricedModels?: string[];
}): string {
  if (usage.costSource === "unknown") {
    const models = usage.unpricedModels ?? [];
    return models.length > 0 ? `unknown (no pricing for ${models.join(", ")})` : "unknown";
  }
  return formatNumber(usage.costUsd);
}

function renderComparison(io: CliIO, rows: readonly ComparisonRow[]): void {
  for (const row of rows) {
    // Show directional changes always; show neutral metrics too when the value
    // moved (e.g. latency timing), so they are visible but never gated.
    const moved = row.delta !== null && row.delta !== 0;
    if (row.status === "unchanged" && !moved) continue;
    io.stdout(
      `  ${row.metric}: ${row.baseline === null ? "n/a" : formatNumber(row.baseline)} -> ${row.current === null ? "n/a" : formatNumber(row.current)} (${row.status})\n`,
    );
  }
}

function writeArtifact(io: CliIO, file: string, summary: EvalSummary): void {
  const output = path.resolve(io.cwd, file);
  try {
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  } catch (error) {
    throw new AssayError({
      code: "IO_FAILED",
      message: `Eval summary could not be written: ${output}`,
      cause: error,
    });
  }
}

function readBaseline(io: CliIO, file: string): EvalSummary {
  const resolved = path.resolve(io.cwd, file);
  if (!existsSync(resolved)) {
    throw new AssayError({
      code: "EVAL_INVALID",
      message: `Baseline file does not exist: ${resolved}; record one with --record-baseline`,
    });
  }
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(resolved, "utf8")) as unknown;
  } catch (error) {
    throw new AssayError({
      code: "EVAL_INVALID",
      message: `Baseline file is not valid JSON: ${resolved}`,
      cause: error,
    });
  }
  const parsed = evalSummarySchema.safeParse(input);
  if (!parsed.success) {
    throw new AssayError({
      code: "EVAL_INVALID",
      message: `Baseline file is not a valid evaluation summary: ${resolved}`,
      details: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    });
  }
  return parsed.data as EvalSummary;
}

/** `assay eval run` — execute the corpus, gate on thresholds/baseline. */
export async function evalRun(args: readonly string[], io: CliIO): Promise<number> {
  const parsed = parseRunArgs(args, io.env);
  const corpusDir = path.resolve(io.cwd, parsed.corpus);
  const { summary } = await runEvalCorpus({
    corpusDir,
    mode: parsed.mode,
    cwd: io.cwd,
    env: io.env,
    ...(parsed.filter === undefined ? {} : { filter: parsed.filter }),
    ...(parsed.fallbackConfig === undefined
      ? {}
      : { configOverride: parsed.fallbackConfig }),
    ...(parsed.rawDir === undefined ? {} : { rawDir: path.resolve(io.cwd, parsed.rawDir) }),
  });
  const recorded = { ...summary, recordedAt: new Date().toISOString() };
  renderSummary(io, recorded);
  if (parsed.out !== undefined) writeArtifact(io, parsed.out, recorded);

  let failed = recorded.cases.failed > 0;
  const thresholdFile =
    parsed.thresholds ??
    (existsSync(path.resolve(io.cwd, "eval/thresholds.json")) ? "eval/thresholds.json" : undefined);
  if (thresholdFile !== undefined) {
    const resolvedThresholds = path.resolve(io.cwd, thresholdFile);
    let thresholds;
    try {
      thresholds = parseThresholds(readFileSync(resolvedThresholds, "utf8"));
    } catch (error) {
      if (error instanceof AssayError) throw error;
      throw new AssayError({
        code: "EVAL_INVALID",
        message: `Thresholds file could not be read: ${resolvedThresholds}`,
        cause: error,
      });
    }
    const violations = evaluateThresholds(recorded, thresholds);
    for (const violation of violations) {
      const value = violation.value === null ? "n/a" : formatNumber(violation.value);
      io.stderr(
        `assay eval: threshold breached: ${violation.metric} = ${value} violates ${violation.direction} ${formatNumber(violation.bound)}\n`,
      );
    }
    if (violations.length > 0) failed = true;
  }

  if (parsed.recordBaseline) {
    if (failed) {
      io.stderr(
        "assay eval: baseline was not recorded because the run failed thresholds or cases\n",
      );
      return 1;
    }
    writeArtifact(io, parsed.baseline ?? "eval/baseline.json", recorded);
    return 0;
  }

  // Auto-compare against the recorded baseline only for full-corpus runs of the
  // same mode and corpus: a filtered subset or another mode aggregates
  // differently, so comparing it would flag meaningless "regressions".
  const baselineFile =
    parsed.baseline ??
    (parsed.filter === undefined && existsSync(path.resolve(io.cwd, "eval", "baseline.json"))
      ? "eval/baseline.json"
      : undefined);
  if (baselineFile !== undefined) {
    const baseline = readBaseline(io, baselineFile);
    const comparable =
      baseline.mode === recorded.mode && baseline.corpus === recorded.corpus;
    if (!comparable) {
      if (parsed.baseline !== undefined) {
        throw new AssayError({
          code: "EVAL_INVALID",
          message: `Baseline ${baselineFile} was recorded in ${baseline.mode} mode for corpus ${baseline.corpus}; this run is ${recorded.mode} mode for corpus ${recorded.corpus}`,
        });
      }
    } else {
      const rows = compareSummaries(baseline, recorded, parsed.baselineTolerance);
      renderComparison(io, rows);
      if (rows.some((row) => row.status === "regressed")) failed = true;
    }
  }

  return failed ? 1 : 0;
}

/** `assay eval compare` — run the corpus under two configs and diff metrics. */
export async function evalCompare(args: readonly string[], io: CliIO): Promise<number> {
  const parsed = parseCompareArgs(args, io.env);
  const corpusDir = path.resolve(io.cwd, parsed.corpus);
  loadCorpus(corpusDir); // fail fast on an invalid corpus before spending a full pass
  const passA = await runEvalCorpus({
    corpusDir,
    mode: parsed.mode,
    cwd: io.cwd,
    env: io.env,
    ...(parsed.configA === undefined ? {} : { configOverride: parsed.configA }),
  });
  const passB = await runEvalCorpus({
    corpusDir,
    mode: parsed.mode,
    cwd: io.cwd,
    env: io.env,
    ...(parsed.configB === undefined ? {} : { configOverride: parsed.configB }),
  });
  if (parsed.outA !== undefined) writeArtifact(io, parsed.outA, passA.summary);
  if (parsed.outB !== undefined) writeArtifact(io, parsed.outB, passB.summary);

  const rows = compareSummaries(passA.summary, passB.summary, 0);
  io.stdout(`assay eval compare: ${passA.summary.cases.total} case(s); A -> B metric changes:\n`);
  renderComparison(io, rows);
  const changed = rows.filter((row) => row.status !== "unchanged").length;
  io.stdout(`  ${changed} metric(s) changed; ${rows.length - changed} unchanged\n`);
  return 0;
}

/** `assay eval help` */
export function evalHelp(io: CliIO): number {
  io.stdout(EVAL_HELP);
  return 0;
}

/** Dispatches `assay eval <subcommand>`. */
export async function evalCommand(args: readonly string[], io: CliIO): Promise<number> {
  const [subcommand, ...rest] = args;
  if (
    args.includes("--help") ||
    args.includes("-h") ||
    subcommand === undefined ||
    subcommand === "help" ||
    subcommand === "--help"
  ) {
    return evalHelp(io);
  }
  if (subcommand === "run") return await evalRun(rest, io);
  if (subcommand === "compare") return await evalCompare(rest, io);
  usage(`Unknown eval subcommand: ${subcommand}`);
}