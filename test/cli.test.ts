import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runMain } from "../src/cli/main.js";
import { defaultIO, runCli, type CliIO } from "../src/cli/run.js";
import {
  SIGINT_EXIT_CODE,
  SIGTERM_EXIT_CODE,
  abortExitCode,
  bindAbortSignals,
} from "../src/cli/signals.js";
import { parseReviewPayload } from "../src/contracts/review.js";
import { VERSION } from "../src/version.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
let root: string | undefined;

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function capture(
  env: NodeJS.ProcessEnv = {},
  cwd: string = repoRoot,
): {
  io: CliIO;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      cwd,
      env,
    },
    stdout: () => out,
    stderr: () => err,
  };
}

describe("cli", () => {
  it("prints help and version", async () => {
    const help = capture();
    expect(await runCli([], help.io)).toBe(0);
    expect(help.stdout()).toContain("assay review");
    expect(help.stdout()).toContain("--dry-run");
    expect(help.stdout()).toContain("--workspace <path>");
    expect(help.stdout()).toContain("--allow-workspace-mismatch");

    const version = capture();
    expect(await runCli(["version"], version.io)).toBe(0);
    expect(version.stdout()).toContain(VERSION);

    expect(defaultIO().cwd).toBe(process.cwd());
  });

  it("validates the example configuration", async () => {
    const run = capture();
    expect(await runCli(["validate-config", "--config", "assay.example.json"], run.io)).toBe(0);
    expect(run.stdout()).toContain("Configuration valid:");
    expect(run.stdout()).toContain("anthropic/claude-sonnet-5-5");
    expect(run.stderr()).toBe("");
  });

  it("applies --workspace overrides for review and validate-config", async () => {
    root = mkdtempSync(path.join(tmpdir(), "assay-cli-workspace-"));
    const configDir = path.join(root, "configs");
    const cwd = path.join(root, "work");
    const checkout = path.join(cwd, "checkout");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(checkout, { recursive: true });
    const configFile = path.join(configDir, "assay.json");
    writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        model: { provider: "test", model: "test-model" },
        paths: { workspace: "missing-workspace" },
      }),
    );

    const validated = capture({}, cwd);
    expect(
      await runCli(
        ["validate-config", "--config", configFile, "--workspace", "checkout"],
        validated.io,
      ),
    ).toBe(0);
    expect(validated.stdout()).toContain(`Workspace: ${checkout}`);

    const reviewed = capture({}, cwd);
    expect(
      await runCli(
        [
          "review",
          "--config",
          configFile,
          "--workspace=checkout",
          "--fixture",
          path.join(repoRoot, "fixtures/pr-basic"),
          "--engine",
          "noop",
          "--dry-run",
        ],
        reviewed.io,
      ),
    ).toBe(10);

    const missing = capture({}, cwd);
    expect(
      await runCli(
        ["validate-config", "--config", configFile, "--workspace", "missing-override"],
        missing.io,
      ),
    ).toBe(1);
    expect(missing.stderr()).toContain("[CONFIG_INVALID]");
    expect(missing.stderr()).toContain("Workspace does not exist");
    expect(missing.stderr()).toContain(path.join(cwd, "missing-override"));

    const duplicate = capture({}, cwd);
    expect(
      await runCli(
        [
          "validate-config",
          "--config",
          configFile,
          "--workspace",
          "checkout",
          "--workspace",
          "checkout",
        ],
        duplicate.io,
      ),
    ).toBe(2);
    expect(duplicate.stderr()).toContain("provided more than once");

    const blank = capture({}, cwd);
    expect(
      await runCli(
        ["review", "--config", configFile, "--workspace", "", "--dry-run"],
        blank.io,
      ),
    ).toBe(2);
    expect(blank.stderr()).toContain("--workspace requires a value");
  });

  it("validates model variants during validate-config", async () => {
    root = mkdtempSync(path.join(tmpdir(), "assay-cli-variant-"));
    const configFile = path.join(root, "assay.json");
    writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        model: { provider: "google-vertex", model: "claude-sonnet-5-5", variant: "bogus" },
      }),
    );
    const run = capture();
    expect(await runCli(["validate-config", "--config", configFile], run.io)).toBe(1);
    expect(run.stderr()).toContain("[CONFIG_INVALID]");
    expect(run.stderr()).toContain('Variant "bogus"');

    writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        model: { provider: "test", model: "base" },
        modelMetadata: { test: [{ id: "other", variants: ["high"] }] },
        review: {
          level: "standard",
          levels: { deep: { models: { find: [{ provider: "test", model: "other", variant: "bogus" }] } } },
        },
      }),
    );
    const levelRun = capture();
    expect(await runCli(["validate-config", "--config", configFile], levelRun.io)).toBe(1);
    expect(levelRun.stderr()).toContain('Unknown variant "bogus"');
  });

  it("prints resolved stage model chains for presets and overrides", async () => {
    root = mkdtempSync(path.join(tmpdir(), "assay-cli-preset-"));
    const configFile = path.join(root, "assay.json");
    writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        modelPreset: "anthropic/economy",
        review: { modelChains: { verify: [{ provider: "anthropic", model: "claude-opus-5-5" }] } },
      }),
    );
    const run = capture();
    expect(await runCli(["validate-config", "--config", configFile], run.io)).toBe(0);
    expect(run.stdout()).toContain("find: anthropic/claude-sonnet-5-5");
    expect(run.stdout()).toContain("verify: anthropic/claude-opus-5-5");
    expect(run.stdout()).toContain("summarize: anthropic/claude-haiku-5-5");

    writeFileSync(configFile, JSON.stringify({ version: 1, modelPreset: "anthropic/balanced" }));
    const presetOnly = capture();
    expect(await runCli(["validate-config", "--config", configFile], presetOnly.io)).toBe(0);
    expect(presetOnly.stdout()).toContain("find: anthropic/claude-opus-5-5");
    expect(presetOnly.stdout()).toContain("verify: anthropic/claude-sonnet-5-5");
    expect(presetOnly.stdout()).toContain("summarize: anthropic/claude-haiku-5-5");

    writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        modelPreset: "anthropic/balanced",
        review: {
          level: "auto",
          levels: { quick: { models: { find: [{ provider: "deep", model: "quick-finder" }] } } },
        },
      }),
    );
    const autoRun = capture();
    expect(await runCli(["validate-config", "--config", configFile], autoRun.io)).toBe(0);
    expect(autoRun.stdout()).toContain("standard level");
    expect(autoRun.stdout()).toContain("quick find: deep/quick-finder");
  });

  it("validates isolated Vertex plugin options during validate-config", async () => {
    root = mkdtempSync(path.join(tmpdir(), "assay-cli-vertex-"));
    const configFile = path.join(root, "assay.json");
    writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        model: { provider: "vertex", model: "claude-sonnet-5-5" },
        runtime: { mode: "isolated", vertex: {} },
      }),
    );
    const previousProject = process.env.GOOGLE_CLOUD_PROJECT;
    const previousGcloud = process.env.GCLOUD_PROJECT;
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GCLOUD_PROJECT;
    try {
      const run = capture();
      expect(await runCli(["validate-config", "--config", configFile], run.io)).toBe(1);
      expect(run.stderr()).toContain("[CONFIG_INVALID]");
      expect(run.stderr()).toContain("vertex: project is required");
    } finally {
      if (previousProject !== undefined) process.env.GOOGLE_CLOUD_PROJECT = previousProject;
      if (previousGcloud !== undefined) process.env.GCLOUD_PROJECT = previousGcloud;
    }
  });

  it("runs a fixture review as a dry run and prints the payload", async () => {
    const run = capture();
    const code = await runCli(
      [
        "review",
        "--config",
        "assay.example.json",
        "--fixture",
        "fixtures/pr-basic",
        "--engine", "noop", "--dry-run",
      ],
      run.io,
    );

    expect(code).toBe(10);
    const payload = parseReviewPayload(JSON.parse(run.stdout()));
    expect(payload.pr.number).toBe(42);
    expect(payload.findings).toEqual([]);
    expect(payload.summary.verdict).toBe("comment");
    expect(payload.summary.coverage.filesReviewed).toBe(3);
    expect(run.stderr()).toContain("nothing submitted");
  });

  it("prints workflow annotations for the verdict without changing the payload", async () => {
    const run = capture();
    const code = await runCli(
      [
        "review",
        "--config",
        "assay.example.json",
        "--fixture",
        "fixtures/pr-basic",
        "--engine",
        "noop",
        "--annotations",
        "--dry-run",
      ],
      run.io,
    );
    expect(code).toBe(10);
    const output = run.stdout();
    expect(output).toContain("::warning title=Assay review (comment)::");
    const payloadText = output
      .split("\n")
      .filter((line) => !line.startsWith("::"))
      .join("\n");
    const payload = parseReviewPayload(JSON.parse(payloadText));
    expect(payload.summary.verdict).toBe("comment");
  });

  it("writes bounded metrics and a job summary from the final payload", async () => {
    root = mkdtempSync(path.join(tmpdir(), "assay-cli-telemetry-"));
    const metricsPath = path.join(root, "metrics.prom");
    const summaryPath = path.join(root, "summary.md");
    const run = capture({ GITHUB_STEP_SUMMARY: summaryPath });
    const code = await runCli(
      [
        "review",
        "--config",
        "assay.example.json",
        "--fixture",
        "fixtures/pr-basic",
        "--engine",
        "noop",
        "--annotations",
        "--metrics",
        metricsPath,
        "--dry-run",
      ],
      run.io,
    );
    expect(code).toBe(10);
    expect(run.stdout()).toContain("::warning title=Assay review (comment)::");
    const metrics = readFileSync(metricsPath, "utf8");
    expect(metrics).toContain('assay_review_info{verdict="comment"} 1');
    expect(metrics).toContain("assay_review_findings_total 0");
    expect(metrics).toContain('assay_review_span_duration_ms{span="prefetch"');
    expect(metrics).not.toContain("Add retry budget to fetch helper");
    const summary = readFileSync(summaryPath, "utf8");
    expect(summary).toContain("## Assay review: comment");
    expect(summary).toContain("- **Findings:** 0 (0 blocking)");
    expect(run.stderr()).toContain("assay: review comment:");
    expect(run.stderr()).toContain("nothing submitted");

    const failedMetrics = capture();
    const failedCode = await runCli(
      [
        "review",
        "--config",
        "assay.example.json",
        "--fixture",
        "fixtures/pr-basic",
        "--engine",
        "noop",
        "--metrics",
        path.join(root, "missing", "metrics.prom"),
        "--dry-run",
      ],
      failedMetrics.io,
    );
    expect(failedCode).toBe(10);
    expect(failedMetrics.stderr()).toContain("metrics could not be written");
  });

  it("shows the configured preset models per stage in the job summary", async () => {
    root = mkdtempSync(path.join(tmpdir(), "assay-cli-preset-summary-"));
    const configFile = path.join(root, "assay.json");
    const summaryPath = path.join(root, "summary.md");
    writeFileSync(configFile, JSON.stringify({ version: 1, modelPreset: "anthropic/balanced" }));
    const run = capture({ GITHUB_STEP_SUMMARY: summaryPath });
    const code = await runCli(
      [
        "review",
        "--config",
        configFile,
        "--fixture",
        path.join(repoRoot, "fixtures/pr-basic"),
        "--engine",
        "noop",
        "--dry-run",
      ],
      run.io,
    );
    expect(code).toBe(10);
    const summary = readFileSync(summaryPath, "utf8");
    expect(summary).toContain(
      "- **Models:** find=anthropic/claude-opus-5-5, verify=anthropic/claude-sonnet-5-5, summarize=anthropic/claude-haiku-5-5",
    );
  });

  it("uses the auto-selected level chains for the job summary fallback", async () => {
    root = mkdtempSync(path.join(tmpdir(), "assay-cli-auto-summary-"));
    const configFile = path.join(root, "assay.json");
    const summaryPath = path.join(root, "summary.md");
    writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        modelPreset: "anthropic/balanced",
        review: {
          level: "auto",
          levels: { quick: { models: { find: [{ provider: "deep", model: "quick-finder" }] } } },
        },
      }),
    );
    const run = capture({ GITHUB_STEP_SUMMARY: summaryPath });
    const code = await runCli(
      [
        "review",
        "--config",
        configFile,
        "--fixture",
        path.join(repoRoot, "fixtures/pr-basic"),
        "--engine",
        "noop",
        "--dry-run",
      ],
      run.io,
    );
    expect(code).toBe(10);
    const summary = readFileSync(summaryPath, "utf8");
    expect(summary).toContain(
      "- **Models:** find=deep/quick-finder, verify=anthropic/claude-sonnet-5-5, summarize=anthropic/claude-haiku-5-5",
    );
  });

  it("writes the payload to an output file", async () => {
    root = mkdtempSync(path.join(tmpdir(), "assay-cli-"));
    const output = path.join(root, "review.json");
    const run = capture();
    const code = await runCli(
      [
        "review",
        "--config",
        "assay.example.json",
        "--fixture",
        "fixtures/pr-basic",
        "--engine", "noop", "--dry-run",
        "--output",
        output,
      ],
      run.io,
    );

    expect(code).toBe(10);
    expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(JSON.parse(run.stdout()));
  });

  it("enforces the access policy before prefetch and model calls", async () => {
    root = mkdtempSync(path.join(tmpdir(), "assay-cli-access-"));
    const configFile = path.join(root, "assay.json");
    writeFileSync(
      configFile,
      JSON.stringify({ version: 1, model: { provider: "test", model: "test-model" } }),
    );
    const eventFile = path.join(root, "event.json");
    const makeEvent = (association: string) => ({
      action: "opened",
      repository: { full_name: "o/r", private: false },
      pull_request: {
        number: 7,
        title: "Improve fetch",
        user: { login: "mallory" },
        author_association: association,
        head: { sha: "b".repeat(40), ref: "feature", repo: { full_name: "o/r" } },
        base: { sha: "a".repeat(40), ref: "main", repo: { full_name: "o/r" } },
      },
    });
    writeFileSync(eventFile, JSON.stringify(makeEvent("NONE")));

    const args = [
      "review",
      "--config",
      configFile,
      "--github",
      "--event",
      eventFile,
      "--repo",
      "o/r",
      "--pr",
      "7",
      "--engine",
      "noop",
      "--dry-run",
    ];
    const denied = capture();
    expect(await runCli(args, denied.io)).toBe(1);
    expect(denied.stderr()).toContain("ACCESS_DENIED");
    expect(denied.stderr()).not.toContain("GITHUB_TOKEN");

    writeFileSync(eventFile, JSON.stringify(makeEvent("MEMBER")));
    const allowed = capture();
    expect(await runCli(args, allowed.io)).toBe(1);
    expect(allowed.stderr()).toContain("CONTEXT_INVALID");
    expect(allowed.stderr()).toContain("GITHUB_TOKEN");
  });

  it("allows configured label triggers and denies other labels through the CLI", async () => {
    root = mkdtempSync(path.join(tmpdir(), "assay-cli-label-"));
    const configFile = path.join(root, "assay.json");
    writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        model: { provider: "test", model: "test-model" },
        access: { triggerLabels: ["review:assay"] },
      }),
    );
    const eventFile = path.join(root, "event.json");
    const makeLabeledEvent = (label: string) => ({
      action: "labeled",
      label: { name: label },
      repository: { full_name: "o/r", private: false },
      pull_request: {
        number: 7,
        title: "Improve fetch",
        user: { login: "alice" },
        author_association: "MEMBER",
        head: { sha: "b".repeat(40), ref: "feature", repo: { full_name: "o/r" } },
        base: { sha: "a".repeat(40), ref: "main", repo: { full_name: "o/r" } },
      },
    });
    const args = [
      "review",
      "--config",
      configFile,
      "--github",
      "--event",
      eventFile,
      "--repo",
      "o/r",
      "--pr",
      "7",
      "--engine",
      "noop",
      "--dry-run",
    ];
    writeFileSync(eventFile, JSON.stringify(makeLabeledEvent("review:assay")));
    const allowed = capture();
    expect(await runCli(args, allowed.io)).toBe(1);
    expect(allowed.stderr()).toContain("CONTEXT_INVALID");
    expect(allowed.stderr()).not.toContain("ACCESS_DENIED");

    writeFileSync(eventFile, JSON.stringify(makeLabeledEvent("bug")));
    const denied = capture();
    expect(await runCli(args, denied.io)).toBe(1);
    expect(denied.stderr()).toContain("ACCESS_DENIED");
    expect(denied.stderr()).toContain('"bug"');
    expect(denied.stderr()).toContain("triggerLabels");
  });

  it("requires a token before GitHub prefetch", async () => {
    const run = capture();
    const code = await runCli(
      [
        "review",
        "--config",
        "assay.example.json",
        "--github",
        "--repo",
        "o/r",
        "--pr",
        "7",
        "--engine",
        "noop",
        "--dry-run",
      ],
      run.io,
    );
    expect(code).toBe(1);
    expect(run.stderr()).toContain("CONTEXT_INVALID");
    expect(run.stderr()).toContain("GITHUB_TOKEN");
  });

  it("validates GitHub-only options", async () => {
    const repo = capture();
    expect(
      await runCli(
        ["review", "--config", "assay.example.json", "--repo", "o/r", "--dry-run"],
        repo.io,
      ),
    ).toBe(2);
    expect(repo.stderr()).toContain("require --github");

    const both = capture();
    expect(
      await runCli(
        [
          "review",
          "--config",
          "assay.example.json",
          "--github",
          "--fixture",
          "fixtures/pr-basic",
          "--dry-run",
        ],
        both.io,
      ),
    ).toBe(2);
    expect(both.stderr()).toContain("cannot be combined");

    const pr = capture();
    expect(
      await runCli(
        ["review", "--config", "assay.example.json", "--github", "--pr", "0", "--dry-run"],
        pr.io,
      ),
    ).toBe(2);
    expect(pr.stderr()).toContain("positive integer");

    const result = capture();
    expect(
      await runCli(
        [
          "review",
          "--config",
          "assay.example.json",
          "--fixture",
          "fixtures/pr-basic",
          "--engine",
          "noop",
          "--dry-run",
          "--result",
          "out.json",
        ],
        result.io,
      ),
    ).toBe(2);
    expect(result.stderr()).toContain("--result requires real submission");

    const model = capture();
    expect(
      await runCli(
        ["review", "--config", "assay.example.json", "--fixture", "fixtures/pr-basic", "--model", "missing-slash", "--dry-run"],
        model.io,
      ),
    ).toBe(2);
    expect(model.stderr()).toContain("--model must be provider/model");
  });

  it("accepts a per-run model override", async () => {
    const run = capture();
    expect(
      await runCli(
        [
          "review",
          "--config",
          "assay.example.json",
          "--fixture",
          "fixtures/pr-basic",
          "--engine",
          "noop",
          "--model",
          "local/dev-model@high",
          "--dry-run",
        ],
        run.io,
      ),
    ).toBe(10);
  });

  it("reports a missing provider credential for the foundry engine", async () => {
    const run = capture({});
    const code = await runCli(
      [
        "review",
        "--config",
        "assay.example.json",
        "--fixture",
        "fixtures/pr-basic",
        "--dry-run",
      ],
      run.io,
    );
    expect(code).toBe(1);
    expect(run.stderr()).toContain("REVIEW_FAILED");
    expect(run.stderr()).toContain("ANTHROPIC_API_KEY");
  });

  it("binds SIGINT/SIGTERM to an abort controller, first signal wins", () => {
    const emitter = new EventEmitter();
    const controller = new AbortController();
    bindAbortSignals(controller, emitter);
    emitter.emit("SIGINT");
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBe("SIGINT");
    emitter.emit("SIGTERM");
    expect(controller.signal.reason).toBe("SIGINT");

    const termEmitter = new EventEmitter();
    const term = new AbortController();
    bindAbortSignals(term, termEmitter);
    termEmitter.emit("SIGTERM");
    expect(term.signal.reason).toBe("SIGTERM");
  });

  it("maps aborted CLI reviews to 128 + signal exit codes", async () => {
    for (const [reason, expected] of [
      ["SIGINT", SIGINT_EXIT_CODE],
      ["SIGTERM", SIGTERM_EXIT_CODE],
      [undefined, SIGINT_EXIT_CODE],
    ] as const) {
      const controller = new AbortController();
      controller.abort(reason);
      const run = capture();
      const code = await runCli(
        [
          "review",
          "--config",
          "assay.example.json",
          "--fixture",
          "fixtures/pr-basic",
          "--dry-run",
        ],
        { ...run.io, signal: controller.signal },
      );
      expect(code).toBe(expected);
      expect(run.stderr()).toContain("[REVIEW_ABORTED]");
      expect(run.stdout()).toBe("");
    }

    const notAborted = new AbortController();
    const internal = capture();
    expect(
      await runCli(
        ["review", "--config", "assay.example.json", "--fixture", "fixtures/pr-basic", "--dry-run"],
        { ...internal.io, signal: notAborted.signal },
      ),
    ).toBe(1);
    expect(internal.stderr()).toContain("ANTHROPIC_API_KEY");
    expect(abortExitCode(notAborted.signal)).toBe(1);
    expect(abortExitCode(undefined)).toBe(1);
  });

  it("wires signals only to review commands and aborts mid-review", async () => {
    const versionEmitter = new EventEmitter();
    const version = capture();
    expect(await runMain(["version"], version.io, { signals: versionEmitter })).toBe(0);
    expect(versionEmitter.listenerCount("SIGINT")).toBe(0);
    expect(versionEmitter.listenerCount("SIGTERM")).toBe(0);

    const emitter = new EventEmitter();
    const run = capture();
    const pending = runMain(
      [
        "review",
        "--config",
        "assay.example.json",
        "--fixture",
        "fixtures/pr-basic",
        "--engine",
        "noop",
        "--dry-run",
      ],
      run.io,
      { signals: emitter },
    );
    expect(emitter.listenerCount("SIGINT")).toBe(1);
    emitter.emit("SIGINT");
    expect(await pending).toBe(SIGINT_EXIT_CODE);
    expect(run.stderr()).toContain("[REVIEW_ABORTED]");
    expect(run.stdout()).toBe("");

    const postEngine = new AbortController();
    queueMicrotask(() => postEngine.abort("SIGINT"));
    const guarded = capture();
    expect(
      await runCli(
        [
          "review",
          "--config",
          "assay.example.json",
          "--fixture",
          "fixtures/pr-basic",
          "--engine",
          "noop",
          "--dry-run",
        ],
        { ...guarded.io, signal: postEngine.signal },
      ),
    ).toBe(SIGINT_EXIT_CODE);
    expect(guarded.stdout()).toBe("");
    expect(guarded.stderr()).toContain("[REVIEW_ABORTED]");
  });

  it("rejects an unknown engine", async () => {
    const run = capture();
    expect(
      await runCli(
        [
          "review",
          "--config",
          "assay.example.json",
          "--fixture",
          "fixtures/pr-basic",
          "--engine",
          "other",
          "--dry-run",
        ],
        run.io,
      ),
    ).toBe(2);
    expect(run.stderr()).toContain("--engine must be");
  });

  it("refuses to submit and reports usage errors", async () => {
    const submit = capture();
    expect(
      await runCli(
        ["review", "--config", "assay.example.json", "--fixture", "fixtures/pr-basic"],
        submit.io,
      ),
    ).toBe(1);
    expect(submit.stderr()).toContain("SUBMISSION_UNSUPPORTED");

    const unknown = capture();
    expect(await runCli(["nope"], unknown.io)).toBe(2);
    expect(unknown.stderr()).toContain("Unknown command");

    const option = capture();
    expect(await runCli(["review", "--wat"], option.io)).toBe(2);
    expect(option.stderr()).toContain("Unknown option");

    const both = capture();
    expect(
      await runCli(
        [
          "review",
          "--config",
          "assay.example.json",
          "--fixture",
          "fixtures/pr-basic",
          "--event",
          "event.json",
          "--engine", "noop", "--dry-run",
        ],
        both.io,
      ),
    ).toBe(2);
    expect(both.stderr()).toContain("not both");
  });

  it("fails clearly for missing sources and configuration", async () => {
    const missingConfig = capture();
    expect(await runCli(["review", "--config", "nope.json", "--dry-run"], missingConfig.io)).toBe(1);
    expect(missingConfig.stderr()).toContain("CONFIG_MISSING");

    const missingSource = capture();
    expect(
      await runCli(
        ["review", "--config", "assay.example.json", "--dry-run"],
        missingSource.io,
      ),
    ).toBe(1);
    expect(missingSource.stderr()).toContain("CONTEXT_INVALID");

    const missingFixture = capture();
    expect(
      await runCli(
        [
          "review",
          "--config",
          "assay.example.json",
          "--fixture",
          "fixtures/nope",
          "--engine", "noop", "--dry-run",
        ],
        missingFixture.io,
      ),
    ).toBe(1);
    expect(missingFixture.stderr()).toContain("CONTEXT_INVALID");
  });
});
