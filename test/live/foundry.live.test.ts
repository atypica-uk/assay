import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/config.js";
import { parseReviewPayload } from "../../src/contracts/review.js";
import { loadContext } from "../../src/context/context.js";
import { createFoundryReviewEngine } from "../../src/review/foundry/engine.js";
import { resolveReviewProfile } from "../../src/review/profile.js";

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const live = process.env.ASSAY_LIVE === "1";

describe.skipIf(!live)("live foundry review", () => {
  it(
    "produces a valid payload from the fixture repository",
    async () => {
      const loaded = loadConfig("assay.example.json", repoRoot);
      const context = loadContext({
        fixture: path.join(repoRoot, "fixtures/pr-basic"),
        limits: loaded.config.limits,
        cwd: repoRoot,
      });
      const profile = resolveReviewProfile(loaded.config, context);
      const engine = createFoundryReviewEngine();
      const payload = parseReviewPayload(
        await engine.review(context, profile.config, {
          workspace: loaded.workspace,
          env: process.env,
        }),
      );
      expect(payload.pr.number).toBe(42);
      expect(payload.summary.coverage.finders).toBe(profile.config.review.finders);
    },
    300_000,
  );
});
