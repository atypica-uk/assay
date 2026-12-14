import { describe, expect, it } from "vitest";
import { assayConfigSchema } from "../../src/config/config.js";
import { prefetchGitHubContext } from "../../src/github/prefetch.js";

const live = process.env.ASSAY_LIVE_GITHUB === "1";
const repository = process.env.ASSAY_LIVE_REPO;
const number = Number(process.env.ASSAY_LIVE_PR);

describe.skipIf(!live)("live GitHub prefetch", () => {
  it("reads a real pull request with a static read-only token", async () => {
    if (repository === undefined || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
      throw new Error("Set ASSAY_LIVE_REPO=owner/name to run the live GitHub check");
    }
    if (!Number.isSafeInteger(number) || number <= 0) {
      throw new Error("Set ASSAY_LIVE_PR to a positive pull request number");
    }
    const tokenEnv = "GITHUB_TOKEN";
    const token = process.env[tokenEnv];
    if (token === undefined || token.trim() === "") {
      throw new Error(`Set ${tokenEnv} to a read-only GitHub token`);
    }
    const config = assayConfigSchema.parse({
      version: 1,
      model: { provider: "test", model: "test-model" },
      github: { tokenEnv },
    });
    const context = await prefetchGitHubContext({
      config,
      repository,
      number,
      env: process.env,
    });
    expect(context.source).toBe("github");
    expect(context.pr.number).toBe(number);
    expect(context.files.length).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(context)).not.toContain(token);
  }, 120_000);
});
