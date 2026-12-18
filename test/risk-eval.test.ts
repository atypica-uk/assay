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

function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, GITHUB_TOKEN: "", ...env },
  });
}

describe("risk evaluation script", () => {
  it("prints usage without requiring a build or token", () => {
    const result = run(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Assay change-risk evaluation prototype");
    expect(result.stdout).toContain("node scripts/evaluate-risk.mjs");
    expect(run(["--help", "--input", "missing.txt"]).status).toBe(0);
    expect(run(["--help", "--input"]).status).toBe(0);
  });

  it("rejects missing refs, malformed refs and missing tokens", () => {
    expect(run([]).status).toBe(2);

    const invalid = run(["not-a-pr-ref"]);
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain("Invalid PR reference");

    const missingToken = run(["owner/repo#123"]);
    expect(missingToken.status).toBe(2);
    expect(missingToken.stderr).toContain("Missing GitHub token");

    const urlRef = run(["https://github.com/owner/repo/pull/7"]);
    expect(urlRef.status).toBe(2);
    expect(urlRef.stderr).toContain("Missing GitHub token");

    const customToken = run(["--token-env", "MY_TOKEN", "owner/repo#123"], {
      MY_TOKEN: "",
    });
    expect(customToken.status).toBe(2);
    expect(customToken.stderr).toContain("Missing GitHub token: set MY_TOKEN");
  });

  it("rejects bad options and option values", () => {
    for (const args of [
      ["--bogus"],
      ["--input"],
      ["--token-env"],
      ["--api-url"],
      ["--rules"],
    ]) {
      const result = run(args);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(args[0] === "--bogus" ? "Unknown option" : "requires a value");
    }
  });

  it("reports rule file read and parse errors before fetching", () => {
    const missing = run(
      ["--rules", "missing-risk-rules.json", "owner/repo#1"],
      { GITHUB_TOKEN: "dummy-token" },
    );
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("Rules file could not be read");
    expect(missing.stderr).not.toContain("dummy-token");

    tempRoot = mkdtempSync(path.join(tmpdir(), "assay-risk-eval-"));
    const malformed = path.join(tempRoot, "rules.yaml");
    writeFileSync(malformed, "version: 1\nrules: [unterminated\n", "utf8");
    const invalid = run(
      ["--rules", malformed, "owner/repo#1"],
      { GITHUB_TOKEN: "dummy-token" },
    );
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain("Rules file is not valid JSON/YAML");
    expect(invalid.stderr).not.toContain("dummy-token");
  });

  it("reads refs from an input file after skipping comments and blanks", () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "assay-risk-eval-"));
    const input = path.join(tempRoot, "prs.txt");
    writeFileSync(
      input,
      "# sample\n\nhttps://github.com/owner/repo/pull/7\n",
      "utf8",
    );
    const missingToken = run(["--input", input]);
    expect(missingToken.status).toBe(2);
    expect(missingToken.stderr).toContain("Missing GitHub token");
  });
});
