import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const script = path.join(repoRoot, "scripts", "evaluate-risk.mjs");
let tempRoot: string | undefined;

afterEach(() => {
  if (tempRoot !== undefined) rmSync(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

function run(...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, GITHUB_TOKEN: "" },
  });
}

describe("risk evaluation script", () => {
  it("prints usage without requiring a build or token", () => {
    const result = run("--help");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Assay change-risk evaluation prototype");
    expect(result.stdout).toContain("node scripts/evaluate-risk.mjs");
  });

  it("rejects missing refs, malformed refs and missing tokens", () => {
    expect(run().status).toBe(2);

    const invalid = run("not-a-pr-ref");
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain("Invalid PR reference");

    const missingToken = run("owner/repo#123");
    expect(missingToken.status).toBe(2);
    expect(missingToken.stderr).toContain("Missing GitHub token");
  });

  it("reads refs from an input file after skipping comments and blanks", () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "assay-risk-eval-"));
    const input = path.join(tempRoot, "prs.txt");
    writeFileSync(
      input,
      "# sample\n\nhttps://github.com/owner/repo/pull/7\n",
      "utf8",
    );
    const missingToken = run("--input", input);
    expect(missingToken.status).toBe(2);
    expect(missingToken.stderr).toContain("Missing GitHub token");
  });
});
