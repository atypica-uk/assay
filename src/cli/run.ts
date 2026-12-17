import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { abortExitCode } from "./signals.js";
import { loadConfig, type AssayModel, type LoadedConfig } from "../config/config.js";
import type { ReviewContext } from "../context/context.js";
import { AssayError } from "../errors.js";
import { assertAccess, evaluateAccess } from "../github/access.js";
import { resolveReviewActor } from "../github/actor.js";
import { readGitHubEvent } from "../github/event.js";
import { resolveGitHubTarget, prefetchGitHubContext } from "../github/prefetch.js";
import { submitReview, type SubmissionResult } from "../github/submit.js";
import { noopReviewEngine, type ReviewEngine } from "../review/engine.js";
import { buildFoundryConfig } from "../review/foundry/workflow.js";
import { resolveReviewProfile } from "../review/profile.js";
import type { ReviewPayload } from "../contracts/review.js";
import { formatAnnotations, verdictExitCode } from "../review/policy.js";
import { runReview } from "../review/run.js";
import type { ReviewTelemetry, TelemetrySnapshot } from "../telemetry/collector.js";
import { createTelemetryForConfig } from "../telemetry/config.js";
import {
  renderCompactSummary,
  renderJobSummary,
  renderPrometheus,
  type StageModelFallbacks,
} from "../telemetry/render.js";
import { VERSION } from "../version.js";

/** Streams and environment the CLI uses; injectable for tests. */
export interface CliIO {
  stdout(text: string): void;
  stderr(text: string): void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export function defaultIO(): CliIO {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    cwd: process.cwd(),
    env: process.env,
  };
}

const HELP = `Assay — agentic pull-request review

Usage:
  assay review --config <file> [--workspace <path>] [--github [--repo <owner/name>] [--pr <number>] | --fixture <dir> | --event <file>] [--dry-run] [--engine foundry|noop] [--output <file>]
  assay eval run [--corpus <dir>] [--mode replay|live] [--filter <ids>] [--config <file>] [--thresholds <file>] [--baseline <file>]
  assay eval compare [--corpus <dir>] [--mode replay|live] [--config-a <file>] [--config-b <file>]
  assay validate-config [--config <file>] [--workspace <path>]
  assay version
  assay help

Review options:
  --config <file>   Configuration file (default: assay.json)
  --workspace <path> Override paths.workspace for this run; relative paths resolve from cwd (paths.workspace resolves from the config file directory)
  --github          Prefetch bounded PR context from the GitHub REST API
  --repo <name>     Repository owner/name for --github (default: GITHUB_REPOSITORY)
  --pr <number>     Pull request number for --github (default: from the event)
  --fixture <dir>   Read PR metadata, files, diff and commits from a fixture directory
  --event <file>    Read a GitHub pull_request event (default: GITHUB_EVENT_PATH); with --github it also gates access
  --dry-run         Produce and validate the review payload without submitting it
  --allow-workspace-mismatch  Warn and continue when the --github workspace is not a clean checkout at the PR head
  --engine <name>   Review engine: foundry (default) or noop for a keyless dry run
  --model <spec>    Override all stage models for this run: provider/model[@variant]
  --output <file>   Also write the payload JSON to a file
  --result <file>   Write the submission result JSON (requires real submission)
  --annotations     Print GitHub workflow annotations for the verdict and findings
  --metrics <file>  Write bounded Prometheus metrics for this run

Exit codes: 0 approve, 10 comment, 20 request_changes, 1 error, 2 usage,
130 aborted by SIGINT, 143 aborted by SIGTERM.
Eval exit codes: 0 pass, 1 threshold regression or failed cases, 2 usage.
`;

type EngineName = "foundry" | "noop";

interface ReviewArgs {
  config: string;
  workspace?: string;
  github: boolean;
  fixture?: string;
  event?: string;
  repo?: string;
  pr?: number;
  dryRun: boolean;
  allowWorkspaceMismatch: boolean;
  engine: EngineName;
  annotations: boolean;
  metrics?: string;
  model?: AssayModel;
  output?: string;
  result?: string;
}

function usage(message: string): never {
  throw new AssayError({ code: "USAGE", message: `${message}\n\n${HELP}` });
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

function parseModelSpec(value: string): AssayModel {
  const slash = value.indexOf("/");
  const at = value.lastIndexOf("@");
  const hasVariant = at > slash && at !== -1;
  const base = hasVariant ? value.slice(0, at) : value;
  const variant = hasVariant ? value.slice(at + 1) : undefined;
  const split = base.indexOf("/");
  const provider = base.slice(0, split);
  const model = base.slice(split + 1);
  if (
    split <= 0 ||
    model.length === 0 ||
    !/^[a-z0-9][a-z0-9._-]*$/.test(provider) ||
    model.length > 200 ||
    (variant !== undefined && (variant.length === 0 || variant.length > 100))
  ) {
    usage("--model must be provider/model[@variant]");
  }
  return {
    provider,
    model,
    ...(variant === undefined ? {} : { variant }),
  };
}

function parseReviewArgs(args: readonly string[]): ReviewArgs {
  const parsed: ReviewArgs = {
    config: "assay.json",
    github: false,
    dryRun: false,
    allowWorkspaceMismatch: false,
    engine: "foundry",
    annotations: false,
  };
  const seen = new Set<string>();
  let index = 0;
  while (index < args.length) {
    const flag = args[index]!;
    const name = flag.split("=")[0]!;
    if (seen.has(name)) usage(`${name} was provided more than once`);
    seen.add(name);
    switch (name) {
      case "--config": {
        const [value, next] = takeValue(args, index, name);
        parsed.config = value;
        index = next;
        break;
      }
      case "--workspace": {
        const [value, next] = takeValue(args, index, name);
        if (value.trim() === "") usage("--workspace requires a value");
        parsed.workspace = value;
        index = next;
        break;
      }
      case "--fixture": {
        const [value, next] = takeValue(args, index, name);
        parsed.fixture = value;
        index = next;
        break;
      }
      case "--event": {
        const [value, next] = takeValue(args, index, name);
        parsed.event = value;
        index = next;
        break;
      }
      case "--github":
        if (flag.includes("=")) usage("--github does not take a value");
        parsed.github = true;
        index += 1;
        break;
      case "--repo": {
        const [value, next] = takeValue(args, index, name);
        parsed.repo = value;
        index = next;
        break;
      }
      case "--pr": {
        const [value, next] = takeValue(args, index, name);
        const number = Number(value);
        if (!Number.isSafeInteger(number) || number <= 0) {
          usage("--pr must be a positive integer");
        }
        parsed.pr = number;
        index = next;
        break;
      }
      case "--engine": {
        const [value, next] = takeValue(args, index, name);
        if (value !== "foundry" && value !== "noop") {
          usage("--engine must be foundry or noop");
        }
        parsed.engine = value;
        index = next;
        break;
      }
      case "--model": {
        const [value, next] = takeValue(args, index, name);
        parsed.model = parseModelSpec(value);
        index = next;
        break;
      }
      case "--output": {
        const [value, next] = takeValue(args, index, name);
        parsed.output = value;
        index = next;
        break;
      }
      case "--result": {
        const [value, next] = takeValue(args, index, name);
        parsed.result = value;
        index = next;
        break;
      }
      case "--dry-run":
        if (flag.includes("=")) usage("--dry-run does not take a value");
        parsed.dryRun = true;
        index += 1;
        break;
      case "--allow-workspace-mismatch":
        if (flag.includes("=")) usage("--allow-workspace-mismatch does not take a value");
        parsed.allowWorkspaceMismatch = true;
        index += 1;
        break;
      case "--annotations":
        if (flag.includes("=")) usage("--annotations does not take a value");
        parsed.annotations = true;
        index += 1;
        break;
      case "--metrics": {
        const [value, next] = takeValue(args, index, name);
        parsed.metrics = value;
        index = next;
        break;
      }
      default:
        usage(`Unknown option: ${flag}`);
    }
  }
  return parsed;
}

interface ValidateConfigArgs {
  config: string;
  workspace?: string;
}

function parseValidateConfigArgs(args: readonly string[]): ValidateConfigArgs {
  const parsed: ValidateConfigArgs = { config: "assay.json" };
  const seen = new Set<string>();
  let index = 0;
  while (index < args.length) {
    const flag = args[index]!;
    const name = flag.split("=")[0]!;
    if (name !== "--config" && name !== "--workspace") usage(`Unknown option: ${flag}`);
    if (seen.has(name)) usage(`${name} was provided more than once`);
    seen.add(name);
    const [value, next] = takeValue(args, index, name);
    if (name === "--config") {
      parsed.config = value;
    } else {
      if (value.trim() === "") usage("--workspace requires a value");
      parsed.workspace = value;
    }
    index = next;
  }
  return parsed;
}

function formatModel(model: AssayModel): string {
  return `${model.provider}/${model.model}${model.variant === undefined ? "" : `@${model.variant}`}`;
}

function stageModelFallbacks(
  config: LoadedConfig["config"],
  context: ReviewContext,
  modelOverride: AssayModel | undefined,
): StageModelFallbacks {
  try {
    const chains = resolveReviewProfile(config, context, {
      ...(modelOverride === undefined ? {} : { modelOverride }),
    }).config.review.modelChains;
    const format = (chain: readonly AssayModel[]): string[] => chain.map(formatModel);
    return {
      find: format(chains.find),
      verify: format(chains.verify),
      summarize: format(chains.summarize),
    };
  } catch {
    return {};
  }
}

function writeTelemetryOutputs(
  parsed: ReviewArgs,
  io: CliIO,
  payload: ReviewPayload,
  snapshot: TelemetrySnapshot,
  models: StageModelFallbacks = {},
): void {
  if (parsed.metrics !== undefined) {
    const output = path.resolve(io.cwd, parsed.metrics);
    try {
      writeFileSync(output, renderPrometheus(snapshot), "utf8");
    } catch {
      io.stderr(`assay: metrics could not be written: ${output}\n`);
    }
  }
  const summaryPath = io.env.GITHUB_STEP_SUMMARY;
  if (summaryPath !== undefined && summaryPath.trim() !== "") {
    try {
      appendFileSync(summaryPath, renderJobSummary(payload, snapshot, { modelsByStage: models }), "utf8");
    } catch {
      io.stderr("assay: job summary could not be written\n");
    }
  }
  io.stderr(`assay: ${renderCompactSummary(snapshot)}\n`);
}

function assertReviewActive(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new AssayError({ code: "REVIEW_ABORTED", message: "Review was aborted" });
  }
}

async function review(args: readonly string[], io: CliIO): Promise<number> {
  const parsed = parseReviewArgs(args);
  assertReviewActive(io.signal);
  if (!parsed.dryRun && !parsed.github) {
    throw new AssayError({
      code: "SUBMISSION_UNSUPPORTED",
      message: "Submitting reviews requires --github; pass --dry-run for a local payload",
    });
  }
  if (parsed.result !== undefined && parsed.dryRun) {
    usage("--result requires real submission (omit --dry-run)");
  }
  const config = loadConfig(parsed.config, io.cwd, {
    ...(parsed.workspace === undefined ? {} : { workspace: parsed.workspace }),
  });
  const telemetry: ReviewTelemetry = createTelemetryForConfig(config.config);
  if (parsed.fixture !== undefined && parsed.event !== undefined) {
    usage("Provide either --fixture or --event, not both");
  }
  if (parsed.github && parsed.fixture !== undefined) {
    usage("--github cannot be combined with --fixture");
  }
  if (!parsed.github && (parsed.repo !== undefined || parsed.pr !== undefined)) {
    usage("--repo and --pr require --github");
  }
  let prefetched;
  let actor: string | undefined;
  let target: { repository: string; number: number } | undefined;
  if (parsed.github) {
    const prefetchStarted = Date.now();
    try {
      const event = readGitHubEvent({
        ...(parsed.event === undefined ? {} : { event: parsed.event }),
        env: io.env,
        cwd: io.cwd,
      });
      if (event !== undefined) {
        const decision = await evaluateAccess({
          config: config.config,
          event,
          env: io.env,
          ...(io.signal === undefined ? {} : { signal: io.signal }),
        });
        assertAccess(decision);
      }
      target = resolveGitHubTarget({
        ...(parsed.repo === undefined ? {} : { repository: parsed.repo }),
        ...(parsed.pr === undefined ? {} : { number: parsed.pr }),
        ...(parsed.event === undefined ? {} : { event: parsed.event }),
        env: io.env,
        cwd: io.cwd,
      });
      prefetched = await prefetchGitHubContext({
        config: config.config,
        repository: target.repository,
        number: target.number,
        env: io.env,
        ...(io.signal === undefined ? {} : { signal: io.signal }),
      });
      actor = await resolveReviewActor({
        config: config.config,
        env: io.env,
        ...(io.signal === undefined ? {} : { signal: io.signal }),
      });
      telemetry.recordSpan("prefetch", prefetchStarted, "ok");
    } catch (error) {
      telemetry.recordSpan("prefetch", prefetchStarted, "error");
      if (error instanceof AssayError) telemetry.recordFailure(error.code);
      throw error;
    }
  }
  assertReviewActive(io.signal);
  const engine: ReviewEngine =
    parsed.engine === "noop"
      ? noopReviewEngine
      : (await import("../review/foundry/engine.js")).createFoundryReviewEngine();
  const run = await runReview({
    config,
    ...(prefetched === undefined ? {} : { context: prefetched }),
    ...(parsed.fixture === undefined ? {} : { fixture: parsed.fixture }),
    ...(parsed.event === undefined ? {} : { event: parsed.event }),
    env: io.env,
    cwd: io.cwd,
    ...(actor === undefined ? {} : { actor }),
    engine,
    telemetry,
    allowWorkspaceMismatch: parsed.allowWorkspaceMismatch,
    onWarning: (message) => io.stderr(`assay: ${message}\n`),
    ...(io.signal === undefined ? {} : { signal: io.signal }),
    ...(parsed.model === undefined ? {} : { modelOverride: parsed.model }),
  });
  assertReviewActive(io.signal);
  const text = `${JSON.stringify(run.payload, null, 2)}\n`;
  if (parsed.annotations) {
    for (const line of formatAnnotations(run.payload)) io.stdout(`${line}\n`);
  }
  io.stdout(text);
  if (parsed.output !== undefined) {
    const output = path.resolve(io.cwd, parsed.output);
    try {
      writeFileSync(output, text, "utf8");
    } catch (error) {
      throw new AssayError({
        code: "IO_FAILED",
        message: `Review payload could not be written: ${output}`,
        cause: error,
      });
    }
  }
  const fallbacks = stageModelFallbacks(config.config, run.context, parsed.model);
  if (parsed.dryRun || target === undefined) {
    writeTelemetryOutputs(parsed, io, run.payload, run.telemetry, fallbacks);
    io.stderr(`assay: dry run (${run.engine} engine); nothing submitted\n`);
    return verdictExitCode(run.payload.summary.verdict);
  }
  assertReviewActive(io.signal);
  const submitStarted = Date.now();
  let submission: SubmissionResult;
  try {
    submission = await submitReview({
      payload: run.payload,
      config: config.config,
      repository: target.repository,
      number: target.number,
      context: run.context,
      env: io.env,
      display: {
        costUsd: run.telemetry.metrics.usage.costUsd,
        costSource: run.telemetry.metrics.usage.costSource,
        ...(run.telemetry.metrics.usage.unpricedModels === undefined
          ? {}
          : { unpricedModels: run.telemetry.metrics.usage.unpricedModels }),
        modelsByStage: run.telemetry.metrics.modelsByStage,
        modelFallbacks: fallbacks,
      },
    });
    telemetry.recordSpan("submit", submitStarted, "ok");
  } catch (error) {
    telemetry.recordSpan("submit", submitStarted, "error");
    if (error instanceof AssayError) telemetry.recordFailure(error.code);
    throw error;
  }
  if (parsed.result !== undefined) {
    const output = path.resolve(io.cwd, parsed.result);
    try {
      writeFileSync(output, `${JSON.stringify(submission, null, 2)}\n`, "utf8");
    } catch (error) {
      throw new AssayError({
        code: "IO_FAILED",
        message: `Submission result could not be written: ${output}`,
        cause: error,
      });
    }
  }
  const snapshot = telemetry.snapshot(run.payload);
  writeTelemetryOutputs(parsed, io, run.payload, snapshot, fallbacks);
  io.stderr(
    `assay: ${submission.created ? "submitted" : "already submitted"} review ${submission.reviewId ?? "?"} (${submission.event})\n`,
  );
  return verdictExitCode(run.payload.summary.verdict);
}

function validateConfig(args: readonly string[], io: CliIO): void {
  const parsed = parseValidateConfigArgs(args);
  const loaded = loadConfig(parsed.config, io.cwd, {
    ...(parsed.workspace === undefined ? {} : { workspace: parsed.workspace }),
  });
  const resolved = resolveReviewProfile(loaded.config);
  try {
    buildFoundryConfig(resolved.config, [], { workspace: loaded.workspace });
  } catch (error) {
    if (error instanceof AssayError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new AssayError({ code: "CONFIG_INVALID", message });
  }
  const chains = resolved.config.review.modelChains;
  const formatChain = (chain: readonly AssayModel[]): string =>
    chain.map(formatModel).join(", ");
  const lines = [
    `Configuration valid: ${loaded.path}`,
    `Workspace: ${loaded.workspace}`,
    "Models:",
    `  find: ${formatChain(chains.find)}`,
    `  verify: ${formatChain(chains.verify)}`,
    `  summarize: ${formatChain(chains.summarize)}`,
  ];
  if (loaded.config.review.level === "auto") {
    lines.push(
      "  (standard level shown; review.level auto resolves quick, standard or deep per PR)",
    );
    const overrides: string[] = [];
    for (const level of ["quick", "standard", "deep"] as const) {
      const models = loaded.config.review.levels?.[level]?.models;
      if (models === undefined) continue;
      for (const stage of ["find", "verify", "summarize"] as const) {
        const chain = models[stage];
        if (chain === undefined) continue;
        overrides.push(`  ${level} ${stage}: ${formatChain(chain)}`);
      }
    }
    if (overrides.length > 0) {
      lines.push("Level model overrides:", ...overrides);
    }
  }
  lines.push("");
  io.stdout(lines.join("\n"));
}

/** Runs one CLI invocation and returns its process exit code. */
export async function runCli(argv: readonly string[], io: CliIO = defaultIO()): Promise<number> {
  try {
    if (
      (argv[0] === "--help" || argv[0] === "-h") ||
      (argv[0] !== "eval" && (argv.includes("--help") || argv.includes("-h")))
    ) {
      io.stdout(HELP);
      return 0;
    }
    const [command, ...args] = argv;
    if (command === undefined || command === "help") {
      io.stdout(HELP);
      return 0;
    }
    if (command === "version" || command === "--version" || command === "-v") {
      io.stdout(`assay ${VERSION}\n`);
      return 0;
    }
    if (command === "review") {
      return await review(args, io);
    }
    if (command === "eval") {
      const { evalCommand } = await import("./eval.js");
      return await evalCommand(args, io);
    }
    if (command === "validate-config") {
      validateConfig(args, io);
      return 0;
    }
    usage(`Unknown command: ${command}`);
  } catch (error) {
    if (error instanceof AssayError) {
      io.stderr(`assay: [${error.code}] ${error.message}\n`);
      if (error.code === "REVIEW_ABORTED") return abortExitCode(io.signal);
      return error.code === "USAGE" ? 2 : 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`assay: unexpected error: ${message}\n`);
    return 1;
  }
}
