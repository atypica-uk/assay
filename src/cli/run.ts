import { writeFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../config/config.js";
import { AssayError } from "../errors.js";
import { noopReviewEngine, type ReviewEngine } from "../review/engine.js";
import { runReview } from "../review/run.js";
import { VERSION } from "../version.js";

/** Streams and environment the CLI uses; injectable for tests. */
export interface CliIO {
  stdout(text: string): void;
  stderr(text: string): void;
  cwd: string;
  env: NodeJS.ProcessEnv;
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
  assay review --config <file> [--fixture <dir> | --event <file>] [--dry-run] [--engine foundry|noop] [--output <file>]
  assay validate-config [--config <file>]
  assay version
  assay help

Review options:
  --config <file>   Configuration file (default: assay.json)
  --fixture <dir>   Read PR metadata, files, diff and commits from a fixture directory
  --event <file>    Read a GitHub pull_request event (default: GITHUB_EVENT_PATH)
  --dry-run         Produce and validate the review payload without submitting it
  --engine <name>   Review engine: foundry (default) or noop for a keyless dry run
  --output <file>   Also write the payload JSON to a file

Submission is not implemented yet; review runs require --dry-run.
`;

type EngineName = "foundry" | "noop";

interface ReviewArgs {
  config: string;
  fixture?: string;
  event?: string;
  dryRun: boolean;
  engine: EngineName;
  output?: string;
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

function parseReviewArgs(args: readonly string[]): ReviewArgs {
  const parsed: ReviewArgs = { config: "assay.json", dryRun: false, engine: "foundry" };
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
      case "--engine": {
        const [value, next] = takeValue(args, index, name);
        if (value !== "foundry" && value !== "noop") {
          usage("--engine must be foundry or noop");
        }
        parsed.engine = value;
        index = next;
        break;
      }
      case "--output": {
        const [value, next] = takeValue(args, index, name);
        parsed.output = value;
        index = next;
        break;
      }
      case "--dry-run":
        if (flag.includes("=")) usage("--dry-run does not take a value");
        parsed.dryRun = true;
        index += 1;
        break;
      default:
        usage(`Unknown option: ${flag}`);
    }
  }
  return parsed;
}

function parseConfigArg(args: readonly string[]): string {
  let config = "assay.json";
  const seen = new Set<string>();
  let index = 0;
  while (index < args.length) {
    const flag = args[index]!;
    const name = flag.split("=")[0]!;
    if (name !== "--config") usage(`Unknown option: ${flag}`);
    if (seen.has(name)) usage(`${name} was provided more than once`);
    seen.add(name);
    const [value, next] = takeValue(args, index, name);
    config = value;
    index = next;
  }
  return config;
}

async function review(args: readonly string[], io: CliIO): Promise<void> {
  const parsed = parseReviewArgs(args);
  if (!parsed.dryRun) {
    throw new AssayError({
      code: "SUBMISSION_UNSUPPORTED",
      message: "Submitting reviews is not implemented yet; pass --dry-run",
    });
  }
  const config = loadConfig(parsed.config, io.cwd);
  if (parsed.fixture !== undefined && parsed.event !== undefined) {
    usage("Provide either --fixture or --event, not both");
  }
  const engine: ReviewEngine =
    parsed.engine === "noop"
      ? noopReviewEngine
      : (await import("../review/foundry/engine.js")).createFoundryReviewEngine();
  const run = await runReview({
    config,
    ...(parsed.fixture === undefined ? {} : { fixture: parsed.fixture }),
    ...(parsed.event === undefined ? {} : { event: parsed.event }),
    env: io.env,
    cwd: io.cwd,
    engine,
  });
  const text = `${JSON.stringify(run.payload, null, 2)}\n`;
  io.stdout(text);
  if (parsed.output !== undefined) {
    const target = path.resolve(io.cwd, parsed.output);
    try {
      writeFileSync(target, text, "utf8");
    } catch (error) {
      throw new AssayError({
        code: "IO_FAILED",
        message: `Review payload could not be written: ${target}`,
        cause: error,
      });
    }
  }
  io.stderr(`assay: dry run (${run.engine} engine); nothing submitted\n`);
}

function validateConfig(args: readonly string[], io: CliIO): void {
  const loaded = loadConfig(parseConfigArg(args), io.cwd);
  io.stdout(
    [
      `Configuration valid: ${loaded.path}`,
      `Workspace: ${loaded.workspace}`,
      `Model: ${loaded.config.model.provider}/${loaded.config.model.model}`,
      "",
    ].join("\n"),
  );
}

/** Runs one CLI invocation and returns its process exit code. */
export async function runCli(argv: readonly string[], io: CliIO = defaultIO()): Promise<number> {
  try {
    if (argv.includes("--help") || argv.includes("-h")) {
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
      await review(args, io);
      return 0;
    }
    if (command === "validate-config") {
      validateConfig(args, io);
      return 0;
    }
    usage(`Unknown command: ${command}`);
  } catch (error) {
    if (error instanceof AssayError) {
      io.stderr(`assay: [${error.code}] ${error.message}\n`);
      return error.code === "USAGE" ? 2 : 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`assay: unexpected error: ${message}\n`);
    return 1;
  }
}
