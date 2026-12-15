import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFoundry, removeIsolatedResources, type Foundry } from "@atypica/foundry";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/config.js";
import { parseReviewPayload } from "../../src/contracts/review.js";
import { loadContext } from "../../src/context/context.js";
import { createFoundryReviewEngine } from "../../src/review/foundry/engine.js";
import { buildFoundryConfig } from "../../src/review/foundry/workflow.js";
import { resolveReviewProfile } from "../../src/review/profile.js";

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const live = process.env.ASSAY_LIVE === "1";
// Foundry's isolated executor needs a Linux host with a Docker/Podman daemon;
// macOS Docker Desktop and Podman VMs cannot provide the socket topology.
const supported = live && process.platform === "linux";

/** Stable digest of a directory tree: sorted relative paths plus file bytes. */
function treeDigest(root: string): string {
  const hash = createHash("sha256");
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        hash.update(`d/${path.relative(root, full)}\n`);
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      hash.update(`f/${path.relative(root, full)}\n`);
      hash.update(readFileSync(full));
    }
  };
  walk(root);
  return hash.digest("hex");
}

describe.skipIf(!supported)("live isolated review", () => {
  it(
    "completes a fixture review with an unchanged read-only workspace",
    async () => {
      const loaded = loadConfig("assay.example.json", repoRoot);
      const workspace = path.join(repoRoot, "fixtures/pr-basic");
      const isolated = {
        ...loaded.config,
        runtime: { ...loaded.config.runtime, mode: "isolated" as const },
      };
      const context = loadContext({
        fixture: workspace,
        limits: isolated.limits,
        cwd: repoRoot,
      });
      const profile = resolveReviewProfile(isolated, context);
      const before = treeDigest(workspace);

      let foundry: Foundry | undefined;
      const engine = createFoundryReviewEngine({
        create: async (config) => {
          foundry = await createFoundry(
            buildFoundryConfig(config, [], { workspace }),
          );
          return foundry;
        },
      });
      const payload = parseReviewPayload(
        await engine.review(context, profile.config, {
          workspace,
          env: process.env,
        }),
      );
      expect(payload.pr.number).toBe(42);
      expect(payload.summary.coverage.finders).toBe(profile.config.review.finders);
      // The read-only mount must leave the checkout byte-identical.
      expect(treeDigest(workspace)).toBe(before);

      // Cleanup: after the engine closes Foundry, no orphaned executor
      // resources may remain for this instance.
      const instanceID = foundry?.instanceID;
      expect(instanceID).toBeTypeOf("string");
      const removed = await removeIsolatedResources({ instanceID: instanceID! });
      expect(removed.containers).toEqual([]);
      expect(removed.networks).toEqual([]);
      expect(removed.ipcDirs).toEqual([]);
    },
    300_000,
  );
});
