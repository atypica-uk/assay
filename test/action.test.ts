import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

describe("action metadata", () => {
  const action = parse(readFileSync(path.join(repoRoot, "action.yml"), "utf8")) as {
    inputs: Record<string, { default?: string }>;
    runs: { using: string; steps: Array<{ run?: string }> };
  };

  it("documents the config, dry-run and output inputs", () => {
    expect(Object.keys(action.inputs).sort()).toEqual([
      "config",
      "dry-run",
      "engine",
      "output",
    ]);
    expect(action.inputs.config?.default).toBe("assay.json");
    expect(action.inputs["dry-run"]?.default).toBe("true");
    expect(action.inputs.engine?.default).toBe("foundry");
  });

  it("runs the packaged CLI entrypoint with the same review command", () => {
    expect(action.runs.using).toBe("composite");
    const run = action.runs.steps.find((step) => step.run?.includes("review --config"))?.run;
    expect(run).toBeDefined();
    expect(run).toContain("review --config");
    expect(run).toContain("--dry-run");
    expect(run).toContain("--engine");
    expect(run).toContain("--github");
    expect(run).toContain("--annotations");
    expect(run).toContain('case "$code" in');
    expect(run).toContain("0|10|20) exit 0");
  });

  it("fails the step for aborts and runtime errors but not verdict codes", () => {
    const action = parse(readFileSync(path.join(repoRoot, "action.yml"), "utf8")) as {
      runs: { steps: Array<{ run?: string }> };
    };
    const script = action.runs.steps.find((step) => step.run?.includes("review --config"))?.run;
    expect(script).toBeDefined();
    const executable = script!.replaceAll("${{ github.action_path }}", repoRoot);
    for (const [cliCode, expected] of [
      [0, 0],
      [10, 0],
      [20, 0],
      [1, 1],
      [2, 2],
      [130, 130],
      [143, 143],
    ] as const) {
      const bin = mkdtempSync(path.join(tmpdir(), "assay-action-"));
      try {
        const fakeNode = path.join(bin, "node");
        writeFileSync(fakeNode, `#!/usr/bin/env bash\nexit ${cliCode}\n`);
        chmodSync(fakeNode, 0o755);
        const result = spawnSync("bash", ["-c", executable], {
          cwd: repoRoot,
          env: {
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            ASSAY_CONFIG: "assay.json",
            ASSAY_DRY_RUN: "true",
            ASSAY_ENGINE: "noop",
            ASSAY_OUTPUT: "",
          },
          encoding: "utf8",
        });
        expect(result.status, `exit code ${cliCode}`).toBe(expected);
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    }
  });

  it("action installer captures only the CLI path when npm logs to stdout", () => {
    const root = mkdtempSync(path.join(tmpdir(), "assay-action-install-"));
    try {
      const actionDir = path.join(root, "action");
      const binDir = path.join(root, "bin");
      const runnerTemp = path.join(root, "runner");
      mkdirSync(actionDir);
      mkdirSync(binDir);
      mkdirSync(runnerTemp);
      writeFileSync(
        path.join(actionDir, "package.json"),
        JSON.stringify({ name: "@atypica/assay", version: "9.9.9" }),
      );
      const fakeNpm = path.join(binDir, "npm");
      writeFileSync(fakeNpm, '#!/usr/bin/env bash\necho "added 1 package"\n');
      chmodSync(fakeNpm, 0o755);
      const result = spawnSync(
        "bash",
        [path.join(repoRoot, "scripts/action-install.sh"), actionDir],
        {
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            RUNNER_TEMP: runnerTemp,
          },
          encoding: "utf8",
        },
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("added 1 package");
      expect(result.stdout).toBe(
        `${runnerTemp}/assay-action-9.9.9/node_modules/@atypica/assay/dist/cli.js\n`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ships a least-privilege, credential-free, concurrent reference workflow", () => {
    const workflow = parse(
      readFileSync(path.join(repoRoot, "examples/workflows/assay-review.yml"), "utf8"),
    ) as {
      permissions: Record<string, string>;
      concurrency: { group: string; "cancel-in-progress": boolean };
      jobs: {
        review: {
          env: Record<string, string>;
          steps: Array<{
            uses?: string;
            with?: Record<string, unknown>;
          }>;
        };
      };
    };
    expect(workflow.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
      issues: "read",
    });
    expect(workflow.concurrency.group).toContain(
      "github.event.pull_request.number",
    );
    expect(workflow.concurrency["cancel-in-progress"]).toBe(true);
    const steps = workflow.jobs.review.steps;
    const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    expect(checkout?.with?.ref).toContain("github.event.pull_request.head.sha");
    const assay = steps.find((step) => step.uses?.startsWith("atypica-uk/assay@"));
    expect(assay).toBeDefined();
    expect(workflow.jobs.review.env).toEqual({
      ANTHROPIC_API_KEY: "${{ secrets.ANTHROPIC_API_KEY }}",
      GITHUB_TOKEN: "${{ github.token }}",
    });
  });

  it("ships a label-triggered example workflow keyed by label and PR", () => {
    const workflow = parse(
      readFileSync(path.join(repoRoot, "examples/workflows/assay-review-label.yml"), "utf8"),
    ) as {
      on: { pull_request: { types: string[] } };
      permissions: Record<string, string>;
      concurrency: { group: string; "cancel-in-progress": boolean };
      jobs: {
        review: {
          if: string;
          env: Record<string, string>;
          steps: Array<{ uses?: string; with?: Record<string, unknown> }>;
        };
      };
    };
    expect(workflow.on.pull_request.types).toEqual(["labeled"]);
    expect(workflow.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
      issues: "read",
    });
    expect(workflow.concurrency.group).toContain("github.event.label.name");
    expect(workflow.concurrency.group).toContain("github.event.pull_request.number");
    expect(workflow.concurrency["cancel-in-progress"]).toBe(true);
    expect(workflow.jobs.review.if).toContain("github.event.label.name");
    expect(workflow.jobs.review.if).toContain("review:assay");
    const steps = workflow.jobs.review.steps;
    const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    expect(checkout?.with?.ref).toContain("github.event.pull_request.head.sha");
    expect(steps.some((step) => step.uses?.startsWith("atypica-uk/assay@"))).toBe(true);
    expect(workflow.jobs.review.env).toEqual({
      ANTHROPIC_API_KEY: "${{ secrets.ANTHROPIC_API_KEY }}",
      GITHUB_TOKEN: "${{ github.token }}",
    });
  });

  it("pins the Node floor it runs on", () => {
    const version = readFileSync(path.join(repoRoot, ".node-version"), "utf8").trim();
    expect(version).toMatch(/^26\.\d+/);
  });

  it("sets up Node from the action's .node-version via a resolved node-version input", () => {
    const parsed = parse(readFileSync(path.join(repoRoot, "action.yml"), "utf8")) as {
      runs: {
        steps: Array<{
          id?: string;
          uses?: string;
          shell?: string;
          run?: string;
          with?: Record<string, string>;
        }>;
      };
    };
    const setup = parsed.runs.steps.find((step) => step.uses?.startsWith("actions/setup-node@"));
    expect(setup).toBeDefined();
    // setup-node joins node-version-file onto GITHUB_WORKSPACE, which breaks
    // absolute paths such as github.action_path; pass a resolved node-version.
    expect(setup?.with?.["node-version-file"]).toBeUndefined();
    expect(setup?.with?.["node-version"]).toMatch(/^\$\{\{\s*steps\.[a-zA-Z0-9_-]+\.outputs\.version\s*\}\}$/);
    const readerId = /steps\.([a-zA-Z0-9_-]+)\.outputs\.version/.exec(
      setup?.with?.["node-version"] ?? "",
    )?.[1];
    const reader = parsed.runs.steps.find((step) => step.id === readerId);
    expect(reader?.shell).toBe("bash");
    expect(reader?.run).toBeDefined();
    expect(parsed.runs.steps.indexOf(reader!)).toBeLessThan(parsed.runs.steps.indexOf(setup!));
    expect(reader?.run).not.toContain("${{ github.action_path }}");
    expect(reader?.run).toContain('$GITHUB_ACTION_PATH/.node-version');

    const dir = mkdtempSync(path.join(tmpdir(), "assay-action-node-"));
    const outputFile = path.join(dir, "github_output");
    try {
      writeFileSync(outputFile, "");
      const result = spawnSync("bash", ["-c", reader!.run!], {
        env: {
          ...process.env,
          GITHUB_ACTION_PATH: repoRoot,
          GITHUB_OUTPUT: outputFile,
        },
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(readFileSync(outputFile, "utf8").trim()).toBe(
        `version=${readFileSync(path.join(repoRoot, ".node-version"), "utf8").trim()}`,
      );

      writeFileSync(outputFile, "");
      const missing = spawnSync("bash", ["-c", reader!.run!], {
        env: {
          ...process.env,
          GITHUB_ACTION_PATH: path.join(dir, "missing-action"),
          GITHUB_OUTPUT: outputFile,
        },
        encoding: "utf8",
      });
      expect(missing.status).not.toBe(0);
      expect(readFileSync(outputFile, "utf8")).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
