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
  });

  it("pins the Node floor it runs on", () => {
    const version = readFileSync(path.join(repoRoot, ".node-version"), "utf8").trim();
    expect(version).toMatch(/^26\.\d+/);
  });
});
