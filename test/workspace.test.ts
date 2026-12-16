import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { assayConfigSchema, limitsSchema } from "../src/config/config.js";
import type { ReviewContext } from "../src/context/context.js";
import { loadContext } from "../src/context/context.js";
import { noopReviewEngine, type ReviewEngineOptions } from "../src/review/engine.js";
import { createFoundryReviewEngine } from "../src/review/foundry/engine.js";
import { runReview } from "../src/review/run.js";
import { checkWorkspaceHead } from "../src/review/workspace.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const fixture = path.join(repoRoot, "fixtures/pr-basic");
const minimal = assayConfigSchema.parse({
  version: 1,
  model: { provider: "test", model: "test-model" },
});
const githubContext: ReviewContext = {
  ...loadContext({ fixture, limits: limitsSchema.parse({}) }),
  source: "github",
};
const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    rmSync(root, { recursive: true, force: true });
  }
});

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: "Assay Test",
    GIT_AUTHOR_EMAIL: "assay@example.test",
    GIT_COMMITTER_NAME: "Assay Test",
    GIT_COMMITTER_EMAIL: "assay@example.test",
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: gitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeRepo(name = "repo"): { dir: string; sha: string } {
  const root = mkdtempSync(path.join(tmpdir(), "assay-workspace-"));
  roots.push(root);
  const dir = path.join(root, name);
  mkdirSync(dir);
  git(dir, "init", "-q");
  writeFileSync(path.join(dir, "file.txt"), "initial\n");
  git(dir, "add", "file.txt");
  git(dir, "commit", "-qm", "initial");
  return { dir, sha: git(dir, "rev-parse", "HEAD") };
}

describe("workspace PR head check", () => {
  it("accepts a matching checkout, detached HEAD and linked worktree", () => {
    const { dir, sha } = makeRepo();
    expect(checkWorkspaceHead(dir, sha)).toBeUndefined();
    git(dir, "checkout", "-q", "--detach", sha);
    expect(checkWorkspaceHead(dir, sha)).toBeUndefined();

    const linked = path.join(path.dirname(dir), "linked");
    git(dir, "worktree", "add", "-q", "--detach", linked, sha);
    expect(checkWorkspaceHead(linked, sha)).toBeUndefined();
  });

  it("rejects non-git directories, subdirectories, mismatched heads and dirty trees", () => {
    const { dir, sha } = makeRepo();
    const nonGit = path.join(path.dirname(dir), "not-git");
    mkdirSync(nonGit);
    expect(checkWorkspaceHead(nonGit, sha)).toContain("not a git checkout");
    expect(checkWorkspaceHead(nonGit, sha)).toContain(nonGit);

    const subdir = path.join(dir, "nested");
    mkdirSync(subdir);
    expect(checkWorkspaceHead(subdir, sha)).toContain("not the repository root");
    expect(checkWorkspaceHead(subdir, sha)).toContain(dir);

    const expected = "b".repeat(40);
    const mismatch = checkWorkspaceHead(dir, expected);
    expect(mismatch).toContain("does not match PR head");
    expect(mismatch).toContain(dir);
    expect(mismatch).toContain(expected);
    expect(mismatch).toContain(sha);
    expect(mismatch).toContain("--workspace");
    expect(mismatch).toContain("--allow-workspace-mismatch");

    writeFileSync(path.join(dir, "file.txt"), "modified\n");
    expect(checkWorkspaceHead(dir, sha)).toContain("uncommitted tracked changes");
    writeFileSync(path.join(dir, "file.txt"), "initial\n");
    writeFileSync(path.join(dir, "untracked.txt"), "ignored\n");
    expect(checkWorkspaceHead(dir, sha)).toBeUndefined();
  });

  it("refuses a mismatched --github workspace before starting Foundry", async () => {
    const { dir } = makeRepo();
    const expected = "b".repeat(40);
    const context: ReviewContext = {
      ...githubContext,
      pr: { ...githubContext.pr, headSha: expected },
    };
    let created = false;
    const engine = createFoundryReviewEngine({
      create: async () => {
        created = true;
        throw new Error("Foundry should not start");
      },
    });
    await expect(
      engine.review(context, minimal, { workspace: dir, env: {} }),
    ).rejects.toMatchObject({
      code: "CONTEXT_INVALID",
      message: expect.stringContaining("Workspace HEAD does not match PR head"),
    });
    expect(created).toBe(false);
  });

  it("allows an intentional mismatch with a warning and starts the engine", async () => {
    const { dir, sha } = makeRepo();
    const expected = "b".repeat(40);
    const context: ReviewContext = {
      ...githubContext,
      pr: { ...githubContext.pr, headSha: expected },
    };
    const warnings: string[] = [];
    const engine = createFoundryReviewEngine({
      create: async () => {
        throw new Error("Foundry reached");
      },
    });
    await expect(
      engine.review(context, minimal, {
        workspace: dir,
        env: {},
        allowWorkspaceMismatch: true,
        onWarning: (message) => warnings.push(message),
      }),
    ).rejects.toThrow("Foundry reached");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("--allow-workspace-mismatch");
    expect(warnings[0]).toContain(expected);
    expect(warnings[0]).toContain(sha);
  });

  it("forwards workspace override options through runReview", async () => {
    let seen: ReviewEngineOptions | undefined;
    const warning = (): void => {};
    const engine = {
      name: "spy",
      async review(
        context: ReviewContext,
        config: typeof minimal,
        options: ReviewEngineOptions,
      ) {
        seen = options;
        return noopReviewEngine.review(context, config, options);
      },
    };
    const result = await runReview({
      config: { path: "assay.json", directory: repoRoot, workspace: repoRoot, config: minimal },
      context: githubContext,
      engine,
      allowWorkspaceMismatch: true,
      onWarning: warning,
    });
    expect(seen?.allowWorkspaceMismatch).toBe(true);
    expect(seen?.onWarning).toBe(warning);
    expect(result.payload.summary.verdict).toBe("comment");
  });
});
