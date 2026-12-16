import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFoundry, removeIsolatedResources, type Foundry } from "@atypica/foundry";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/config.js";
import { parseReviewPayload } from "../../src/contracts/review.js";
import { loadContext } from "../../src/context/context.js";
import { createFoundryReviewEngine } from "../../src/review/foundry/engine.js";
import { resolveReviewProfile } from "../../src/review/profile.js";

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const live = process.env.ASSAY_LIVE === "1";
// Foundry's isolated executor needs a Linux host with a Docker/Podman daemon;
// macOS Docker Desktop and Podman VMs cannot provide the socket topology.
const supported = live && process.platform === "linux";
const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Assay Live",
      GIT_AUTHOR_EMAIL: "assay@example.test",
      GIT_COMMITTER_NAME: "Assay Live",
      GIT_COMMITTER_EMAIL: "assay@example.test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function ipcRoots(): string[] {
  return [
    process.env.XDG_RUNTIME_DIR,
    process.env.TMPDIR,
    "/var/tmp",
    "/tmp",
  ].filter((root): root is string => root !== undefined && root.trim() !== "");
}

/** Container names, network and IPC directories the executor would leave for an instance. */
function isolatedResourceNames(instanceID: string): string[] {
  const names: string[] = [];
  const lines = (output: string): string[] => output.split("\n").filter((line) => line !== "");
  const containers = lines(
    execFileSync("docker", ["ps", "-a", "--format", "{{.Names}}"], { encoding: "utf8" }),
  ).filter(
    (name) => name === `foundry-${instanceID}-agent` || name === `foundry-${instanceID}-proxy`,
  );
  names.push(...containers);
  const networks = lines(
    execFileSync("docker", ["network", "ls", "--format", "{{.Name}}"], { encoding: "utf8" }),
  ).filter((name) => name === `foundry-${instanceID}`);
  names.push(...networks);
  for (const root of new Set(ipcRoots())) {
    try {
      for (const entry of readdirSync(root)) {
        if (entry.startsWith(`foundry-ipc-${instanceID}-`)) names.push(path.join(root, entry));
      }
    } catch {
      // Missing root directories are fine.
    }
  }
  return names;
}

function isolatedIpcDir(instanceID: string): string | undefined {
  for (const root of new Set(ipcRoots())) {
    try {
      const entry = readdirSync(root).find((name) =>
        name.startsWith(`foundry-ipc-${instanceID}-`),
      );
      if (entry !== undefined) return path.join(root, entry);
    } catch {
      // Missing root directories are fine.
    }
  }
  return undefined;
}

function dockerInspect(container: string, format: string): string {
  return execFileSync("docker", ["inspect", "--format", format, container], {
    encoding: "utf8",
  }).trim();
}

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
    "completes a fixture review with hidden credential files and an unchanged read-only workspace",
    async () => {
      const loaded = loadConfig("assay.example.json", repoRoot);
      const tempRoot = mkdtempSync(path.join(tmpdir(), "assay-live-isolated-"));
      tempRoots.push(tempRoot);
      const workspace = path.join(tempRoot, "workspace");
      cpSync(path.join(repoRoot, "fixtures/pr-basic"), workspace, { recursive: true });
      const hiddenSecret = "live-hidden-secret-value";
      writeFileSync(
        path.join(workspace, ".env.development"),
        `ASSAY_HIDDEN_SECRET=${hiddenSecret}\n`,
      );
      writeFileSync(
        path.join(workspace, ".env.local"),
        `ASSAY_HIDDEN_SECRET=${hiddenSecret}\n`,
      );
      symlinkSync(".env.development", path.join(workspace, "alias-env"));
      linkSync(
        path.join(workspace, ".env.development"),
        path.join(workspace, "hardlink-env"),
      );
      git(workspace, "init", "-q");
      git(workspace, "add", ".env.development");
      git(workspace, "commit", "-qm", "track fixture env file");
      const headSha = git(workspace, "rev-parse", "HEAD");
      const isolated = {
        ...loaded.config,
        runtime: { ...loaded.config.runtime, mode: "isolated" as const },
      };
      const fixtureContext = loadContext({
        fixture: workspace,
        limits: isolated.limits,
        cwd: repoRoot,
      });
      const context = {
        ...fixtureContext,
        source: "github" as const,
        pr: { ...fixtureContext.pr, headSha },
      };
      const profile = resolveReviewProfile(isolated, context);
      const before = treeDigest(workspace);

      let foundry: Foundry | undefined;
      let guardError: unknown;
      const warnings: string[] = [];
      let guardSnapshot:
        | {
            manifest: {
              agents: Record<
                string,
                {
                  tools: { allow: string[] };
                  permissions: Array<{ action: string; resource: string; effect: string }>;
                }
              >;
            };
            opencode: {
              agents: Record<string, { permissions: Array<{ action: string; effect: string }> }>;
            };
            workspaceMount: { Destination?: string; Source?: string; RW?: boolean } | undefined;
            mountedHiddenAbsent: boolean;
            mountedNormalPresent: boolean;
            containerProbe: string;
            readonlyRootfs: string;
            networkMode: string;
            capDrop: string[];
          }
        | undefined;
      const engine = createFoundryReviewEngine({
        create: async (_config, foundryConfig) => {
          foundry = await createFoundry(foundryConfig);
          return foundry;
        },
      });
      const payload = parseReviewPayload(
        await engine.review(context, profile.config, {
          workspace,
          env: process.env,
          onWarning: (message) => warnings.push(message),
          onEvent: (event) => {
            const step = event as {
              type?: string;
              stepID?: string;
              event?: { type?: string };
            };
            if (
              step.type !== "step.event" ||
              step.stepID !== "finder-1" ||
              step.event?.type !== "run.started"
            ) {
              return;
            }
            if (guardSnapshot !== undefined || guardError !== undefined) return;
            try {
              const instanceID = foundry?.instanceID;
              if (instanceID === undefined) throw new Error("missing isolated instance id");
              const ipcDir = isolatedIpcDir(instanceID);
              if (ipcDir === undefined) throw new Error("missing isolated IPC directory");
              const manifest = JSON.parse(
                readFileSync(path.join(ipcDir, "manifest.json"), "utf8"),
              );
              const opencode = JSON.parse(
                readFileSync(path.join(ipcDir, "opencode.json"), "utf8"),
              );
              const agent = `foundry-${instanceID}-agent`;
              const mounts = JSON.parse(dockerInspect(agent, "{{json .Mounts}}")) as Array<{
                Destination?: string;
                Source?: string;
                RW?: boolean;
              }>;
              const workspaceMount = mounts.find((mount) => mount.Destination === "/workspace");
              const source = workspaceMount?.Source;
              if (source === undefined) throw new Error("missing workspace mount source");
              const probe = execFileSync(
                "docker",
                [
                  "exec",
                  agent,
                  "sh",
                  "-c",
                  `if cat /workspace/.env.development >/dev/null 2>&1; then echo READ_LEAK; else echo READ_HIDDEN; fi; ` +
                    `if cat /workspace/alias-env >/dev/null 2>&1; then echo LINK_LEAK; else echo LINK_HIDDEN; fi; ` +
                    `if cat /workspace/hardlink-env >/dev/null 2>&1; then echo HARDLINK_LEAK; else echo HARDLINK_HIDDEN; fi; ` +
                    `if grep -R -q ${hiddenSecret} /workspace 2>/dev/null; then echo GREP_LEAK; else echo GREP_HIDDEN; fi`,
                ],
                { encoding: "utf8" },
              ).trim();
              guardSnapshot = {
                manifest,
                opencode,
                workspaceMount,
                mountedHiddenAbsent:
                  !existsSync(path.join(source, ".env.development")) &&
                  !existsSync(path.join(source, ".env.local")) &&
                  !existsSync(path.join(source, "alias-env")) &&
                  !existsSync(path.join(source, "hardlink-env")),
                mountedNormalPresent: existsSync(path.join(source, "pr.json")),
                containerProbe: probe,
                readonlyRootfs: dockerInspect(agent, "{{.HostConfig.ReadonlyRootfs}}"),
                networkMode: dockerInspect(agent, "{{.HostConfig.NetworkMode}}"),
                capDrop: JSON.parse(dockerInspect(agent, "{{json .HostConfig.CapDrop}}")) as string[],
              };
            } catch (error) {
              guardError = error;
            }
          },
        }),
      );
      expect(payload.pr.number).toBe(42);
      expect(payload.summary.coverage.finders).toBe(profile.config.review.finders);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(".env.development");
      expect(warnings[0]).toContain(".env.local");
      expect(warnings[0]).not.toContain(hiddenSecret);
      // Guard allowlists, per-stage capability policy and container hardening
      // are active while the isolated review is running.
      expect(guardError).toBeUndefined();
      expect(guardSnapshot).toBeDefined();
      expect(guardSnapshot!.workspaceMount?.Source).not.toBe(workspace);
      expect(guardSnapshot!.mountedHiddenAbsent).toBe(true);
      expect(guardSnapshot!.mountedNormalPresent).toBe(true);
      expect(guardSnapshot!.containerProbe).toContain("READ_HIDDEN");
      expect(guardSnapshot!.containerProbe).toContain("LINK_HIDDEN");
      expect(guardSnapshot!.containerProbe).toContain("HARDLINK_HIDDEN");
      expect(guardSnapshot!.containerProbe).toContain("GREP_HIDDEN");
      expect(guardSnapshot!.containerProbe).not.toContain("LEAK");
      const denyAll = { action: "*", resource: "*", effect: "deny" };
      const readAllow = ["read", "glob", "grep"].map((action) => ({
        action,
        resource: "*",
        effect: "allow",
      }));
      for (const id of ["assay-finder", "assay-verifier", "assay-suggester"]) {
        expect(guardSnapshot!.manifest.agents[id]?.tools.allow).toEqual([
          "read",
          "glob",
          "grep",
        ]);
        expect(guardSnapshot!.manifest.agents[id]?.permissions).toEqual([
          denyAll,
          ...readAllow,
        ]);
        expect(guardSnapshot!.opencode.agents[id]?.permissions).toEqual([
          denyAll,
          ...readAllow,
        ]);
      }
      expect(guardSnapshot!.manifest.agents["assay-summarizer"]?.tools.allow).toEqual([]);
      expect(guardSnapshot!.manifest.agents["assay-summarizer"]?.permissions).toEqual([denyAll]);
      expect(guardSnapshot!.workspaceMount?.RW).toBe(false);
      expect(guardSnapshot!.readonlyRootfs).toBe("true");
      expect(guardSnapshot!.networkMode).toBe("none");
      expect(guardSnapshot!.capDrop).toContain("ALL");
      // The read-only mount must leave the checkout byte-identical.
      expect(treeDigest(workspace)).toBe(before);
      expect(existsSync(path.join(workspace, ".env.development"))).toBe(true);
      expect(existsSync(path.join(workspace, ".env.local"))).toBe(true);
      expect(existsSync(path.join(workspace, "alias-env"))).toBe(true);
      expect(existsSync(path.join(workspace, "hardlink-env"))).toBe(true);
      expect(readlinkSync(path.join(workspace, "alias-env"))).toBe(".env.development");
      expect(git(workspace, "status", "--porcelain", "--untracked-files=no")).toBe("");
      expect(guardSnapshot!.workspaceMount?.Source).toBeDefined();
      expect(existsSync(guardSnapshot!.workspaceMount!.Source!)).toBe(false);

      // Cleanup: after the engine closes Foundry, no orphaned executor
      // resources may remain for this instance.
      const instanceID = foundry?.instanceID;
      expect(instanceID).toBeTypeOf("string");
      // `removeIsolatedResources` reports the `docker rm -f` calls that exited
      // 0. Docker 29 returns 0 for a missing container, so its `containers`
      // list is not a presence check; assert absence directly instead.
      expect(await isolatedResourceNames(instanceID!)).toEqual([]);
      const removed = await removeIsolatedResources({ instanceID: instanceID! });
      expect(removed.networks).toEqual([]);
      expect(removed.ipcDirs).toEqual([]);
      expect(await isolatedResourceNames(instanceID!)).toEqual([]);
    },
    300_000,
  );

  it(
    "cleans up executor resources after an abort signal",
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
      const controller = new AbortController();
      let foundry: Foundry | undefined;
      let aborted = false;
      const engine = createFoundryReviewEngine({
        create: async (_config, foundryConfig) => {
          foundry = await createFoundry(foundryConfig);
          return foundry;
        },
      });
      await expect(
        engine.review(context, profile.config, {
          workspace,
          env: process.env,
          signal: controller.signal,
          onEvent: (event) => {
            const step = event as { type?: string; stepID?: string };
            if (!aborted && step.type === "step.started" && step.stepID === "finder-1") {
              aborted = true;
              controller.abort();
            }
          },
        }),
      ).rejects.toMatchObject({ code: "REVIEW_ABORTED" });
      expect(aborted).toBe(true);
      expect(controller.signal.aborted).toBe(true);
      expect(treeDigest(workspace)).toBe(before);
      const instanceID = foundry?.instanceID;
      expect(instanceID).toBeTypeOf("string");
      expect(await isolatedResourceNames(instanceID!)).toEqual([]);
      const removed = await removeIsolatedResources({ instanceID: instanceID! });
      expect(removed.networks).toEqual([]);
      expect(removed.ipcDirs).toEqual([]);
      expect(await isolatedResourceNames(instanceID!)).toEqual([]);
    },
    300_000,
  );
});
