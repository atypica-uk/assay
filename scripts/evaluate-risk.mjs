#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";

const HELP = `Assay change-risk evaluation prototype

Usage:
  node scripts/evaluate-risk.mjs [options] <owner/repo#number|PR URL>...

Options:
  --token-env <name>   Environment variable containing a read-only GitHub token
                       (default: GITHUB_TOKEN)
  --api-url <url>      GitHub REST API origin (default: https://api.github.com)
  --rules <file>       JSON/YAML repository-specific risk rules applied to all
                       refs in this invocation (optional)
  --input <file>       Read PR refs from a file, one per line
  --help, -h           Show this help

Fetches bounded PR context (metadata, changed-file stats, diff and commits;
optional linked issues, template and prior-review reads are disabled), runs the
deterministic assessChangeRisk prototype, and prints a JSON array with one
result per PR. No checkout, model calls, review engine or GitHub writes occur.
Inputs and diffs are not printed; only assessments and bounded errors are
output.

Requires a prior build: npm run build (so dist/index.js is available).
`;

function parseRef(value) {
  const trimmed = value.trim();
  const url = /^https?:\/\/[^/]+\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:\/.*)?$/.exec(
    trimmed,
  );
  const shorthand = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*)$/.exec(trimmed);
  const match = url ?? shorthand;
  if (match === null) {
    throw new Error(
      `Invalid PR reference "${trimmed}"; use owner/repo#number or a /pull/<number> URL`,
    );
  }
  const repository = match[1];
  const number = Number(match[2]);
  return { repository, number, label: `${repository}#${number}` };
}

async function parseArgs(argv) {
  const options = {
    tokenEnv: "GITHUB_TOKEN",
    apiUrl: undefined,
    rulesFile: undefined,
    inputFiles: [],
    refs: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (
      arg === "--token-env" ||
      arg === "--api-url" ||
      arg === "--rules" ||
      arg === "--input"
    ) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${arg} requires a value`);
      }
      index += 1;
      if (arg === "--token-env") options.tokenEnv = value;
      else if (arg === "--api-url") options.apiUrl = value;
      else if (arg === "--rules") options.rulesFile = value;
      else options.inputFiles.push(value);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      options.refs.push(arg);
    }
  }
  for (const file of options.inputFiles) {
    const text = await readFile(file, "utf8");
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      options.refs.push(trimmed);
    }
  }
  return options;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(HELP);
    return 0;
  }
  const options = await parseArgs(argv);
  if (options.refs.length === 0) {
    throw new Error("Provide at least one PR reference (or --help for usage)");
  }
  const refs = options.refs.map(parseRef);
  const token = process.env[options.tokenEnv];
  if (token === undefined || token.trim() === "") {
    throw new Error(`Missing GitHub token: set ${options.tokenEnv}`);
  }

  let rawRules;
  if (options.rulesFile !== undefined) {
    let rulesText;
    try {
      rulesText = await readFile(options.rulesFile, "utf8");
    } catch {
      throw new Error(`Rules file could not be read: ${options.rulesFile}`);
    }
    try {
      rawRules = parseYaml(rulesText);
    } catch {
      throw new Error(`Rules file is not valid JSON/YAML: ${options.rulesFile}`);
    }
  }

  let assay;
  try {
    assay = await import(new URL("../dist/index.js", import.meta.url).href);
  } catch {
    throw new Error("Could not import dist/index.js; run `npm run build` first");
  }
  const config = assay.assayConfigSchema.parse({
    version: 1,
    model: { provider: "evaluation", model: "risk-evaluation" },
    github: {
      ...(options.apiUrl === undefined ? {} : { apiUrl: options.apiUrl }),
      tokenEnv: options.tokenEnv,
      prefetch: { template: false, linkedIssues: false, priorThreads: false },
    },
  });
  let rules;
  if (rawRules !== undefined) {
    const parsedRules = assay.changeRiskRulesSchema.safeParse(rawRules);
    if (!parsedRules.success) {
      const issue = parsedRules.error.issues[0];
      throw new Error(
        `Rules file is invalid: ${(issue?.path ?? []).join(".") || "rules"}: ${issue?.message ?? "invalid schema"}`,
      );
    }
    rules = parsedRules.data;
  }

  const results = [];
  let failed = 0;
  for (const [index, ref] of refs.entries()) {
    try {
      const context = await assay.prefetchGitHubContext({
        config,
        repository: ref.repository,
        number: ref.number,
        env: process.env,
      });
      const assessment = assay.assessChangeRisk(context, rules);
      results.push({ pr: ref.label, ...assessment });
      process.stderr.write(
        `[${index + 1}/${refs.length}] ${ref.label}: ${assessment.level} (${assessment.dimensions.change.join("+") || "none"}; tests ${assessment.dimensions.tests})\n`,
      );
    } catch (error) {
      failed += 1;
      const code =
        typeof error === "object" && error !== null && typeof error.code === "string"
          ? error.code
          : "ERROR";
      const message = error instanceof Error ? error.message : String(error);
      const bounded = message.slice(0, 500);
      results.push({ pr: ref.label, error: { code, message: bounded } });
      process.stderr.write(`[${index + 1}/${refs.length}] ${ref.label}: ${code}: ${message.slice(0, 200)}\n`);
    }
  }
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  process.stderr.write(
    `assay-risk-eval: evaluated ${refs.length} PR(s); ${failed} failed\n`,
  );
  return failed > 0 ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  process.stderr.write(
    `assay-risk-eval: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 2;
}
