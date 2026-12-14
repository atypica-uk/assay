import { readFileSync } from "node:fs";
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
    const run = action.runs.steps.find((step) => step.run?.includes("dist/cli.js"))?.run;
    expect(run).toBeDefined();
    expect(run).toContain("review --config");
    expect(run).toContain("--dry-run");
    expect(run).toContain("--engine");
    expect(run).toContain("--github");
    expect(run).toContain("--annotations");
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

  it("pins the Node floor it runs on", () => {
    const version = readFileSync(path.join(repoRoot, ".node-version"), "utf8").trim();
    expect(version).toMatch(/^26\.\d+/);
  });
});
