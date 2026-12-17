import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
let tempRoot: string | undefined;

afterEach(() => {
  if (tempRoot !== undefined) rmSync(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

function temp(): string {
  tempRoot = mkdtempSync(path.join(tmpdir(), "assay-release-"));
  return tempRoot;
}

describe("release packaging", () => {
  it("keeps package, source, changelog and release check versions aligned", () => {
    const packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    expect(packageJson.private).not.toBe(true);
    expect(packageJson.files).toContain("dist");
    expect(packageJson.exports["."].import).toBe("./dist/index.js");

    const pass = spawnSync(process.execPath, ["scripts/check-release.mjs"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(pass.status).toBe(0);
    expect(pass.stdout).toContain("Release check passed");

    const tagPass = spawnSync(
      process.execPath,
      ["scripts/check-release.mjs", `v${packageJson.version}`],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(tagPass.status).toBe(0);

    const mismatch = spawnSync(process.execPath, ["scripts/check-release.mjs", "v9.9.9"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(mismatch.status).toBe(1);
    expect(mismatch.stderr).toContain("does not match package version");
  });

  it("accepts a Release Please generated changelog heading", () => {
    const tempDir = temp();
    const root = path.join(tempDir, "repo");
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "@atypica/assay", version: "0.4.0", files: ["dist"] }),
    );
    writeFileSync(
      path.join(root, "src", "version.ts"),
      'export const VERSION = "0.4.0"; // x-release-please-version\n',
    );
    writeFileSync(
      path.join(root, "CHANGELOG.md"),
      "# Changelog\n\n## [0.4.0](https://github.com/atypica-uk/assay/compare/v0.3.1...v0.4.0) (2026-12-17)\n\n### Features\n\n* add model presets ([#90](https://github.com/atypica-uk/assay/pull/90))\n\n## [0.3.1] - 2026-12-16\n",
    );
    writeFileSync(
      path.join(root, "scripts", "check-release.mjs"),
      readFileSync(path.join(repoRoot, "scripts", "check-release.mjs"), "utf8"),
    );
    const result = spawnSync(
      process.execPath,
      [path.join(root, "scripts", "check-release.mjs"), "v0.4.0"],
      { cwd: root, encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Release check passed for v0.4.0");
  });

  it("finds the top versioned changelog section under an Unreleased heading", () => {
    const tempDir = temp();
    const script = path.join(repoRoot, "scripts", "check-release.mjs");
    const root = path.join(tempDir, "repo");
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "@atypica/assay", version: "1.2.3", files: ["dist"] }),
    );
    writeFileSync(path.join(root, "src", "version.ts"), 'export const VERSION = "1.2.3";\n');
    writeFileSync(
      path.join(root, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- next\n\n## [1.2.3] - 2026-01-01\n",
    );
    writeFileSync(path.join(root, "scripts", "check-release.mjs"), readFileSync(script, "utf8"));
    const result = spawnSync(process.execPath, [path.join(root, "scripts", "check-release.mjs")], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Release check passed");
  });

  it("uses a local build when present and otherwise installs the pinned package", () => {
    const root = temp();
    const local = path.join(root, "local");
    mkdirSync(path.join(local, "dist"), { recursive: true });
    mkdirSync(path.join(local, "node_modules", "@atypica"), { recursive: true });
    writeFileSync(path.join(local, "dist", "cli.js"), "");
    const localRun = spawnSync(
      "bash",
      [path.join(repoRoot, "scripts", "action-install.sh"), local],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(localRun.status).toBe(0);
    expect(localRun.stdout.trim()).toBe(path.join(local, "dist", "cli.js"));

    const tagged = path.join(root, "tagged");
    mkdirSync(tagged);
    writeFileSync(
      path.join(tagged, "package.json"),
      JSON.stringify({ name: "@atypica/assay", version: "1.2.3" }),
    );
    const binDir = path.join(root, "bin");
    const runnerTemp = path.join(root, "runner");
    mkdirSync(binDir);
    const log = path.join(root, "npm.log");
    const fakeNpm = path.join(binDir, "npm");
    writeFileSync(
      fakeNpm,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\nexit 0\n`,
    );
    chmodSync(fakeNpm, 0o755);
    const taggedRun = spawnSync(
      "bash",
      [path.join(repoRoot, "scripts", "action-install.sh"), tagged],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}`, RUNNER_TEMP: runnerTemp },
      },
    );
    expect(taggedRun.status).toBe(0);
    const prefix = path.join(runnerTemp, "assay-action-1.2.3");
    expect(taggedRun.stdout.trim()).toBe(
      path.join(prefix, "node_modules", "@atypica", "assay", "dist", "cli.js"),
    );
    const args = readFileSync(log, "utf8");
    expect(args).toContain("--ignore-scripts");
    expect(args).toContain("--prefix");
    expect(args).toContain(prefix);
    expect(args).toContain("@atypica/assay@1.2.3");
  });

  it("configures release-please for node releases from conventional commits", () => {
    const config = JSON.parse(
      readFileSync(path.join(repoRoot, "release-please-config.json"), "utf8"),
    ) as {
      "release-type": string;
      "bump-minor-pre-major": boolean;
      "bump-patch-for-minor-pre-major": boolean;
      "include-component-in-tag": boolean;
      "group-pull-request-title-pattern": string;
      packages: Record<
        string,
        { "changelog-path": string; "extra-files": Array<{ type: string; path: string }> }
      >;
    };
    expect(config["release-type"]).toBe("node");
    expect(config["bump-minor-pre-major"]).toBe(true);
    expect(config["bump-patch-for-minor-pre-major"]).toBe(false);
    expect(config["include-component-in-tag"]).toBe(false);
    expect(config["group-pull-request-title-pattern"]).toBe("chore: release v${version}");
    expect(config.packages["."]?.["changelog-path"]).toBe("CHANGELOG.md");
    expect(config.packages["."]?.["extra-files"]).toEqual([
      { type: "generic", path: "src/version.ts" },
    ]);
    expect(readFileSync(path.join(repoRoot, "src", "version.ts"), "utf8")).toContain(
      "x-release-please-version",
    );

    const packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    const manifest = JSON.parse(
      readFileSync(path.join(repoRoot, ".release-please-manifest.json"), "utf8"),
    ) as Record<string, string>;
    expect(manifest["."]).toBe(packageJson.version);
  });

  it("keeps the release workflow least-privilege, pinned and provenance-enabled", () => {
    const workflowPath = path.join(repoRoot, ".github", "workflows", "release.yml");
    const parsed = parse(readFileSync(workflowPath, "utf8")) as {
      on: Record<string, unknown>;
      permissions: Record<string, string>;
      jobs: {
        "release-please": {
          if: string;
          permissions: Record<string, string>;
          outputs: Record<string, string>;
          steps: Array<{
            uses?: string;
            run?: string;
            if?: string;
            env?: Record<string, string>;
            with?: Record<string, unknown>;
          }>;
        };
        publish: {
          if: string;
          needs: string;
          permissions: Record<string, string>;
          environment: string;
          steps: Array<{
            uses?: string;
            run?: string;
            if?: string;
            env?: Record<string, string>;
            with?: Record<string, unknown>;
          }>;
        };
      };
    };
    expect(Object.keys(parsed.on)).toEqual(expect.arrayContaining(["push", "workflow_dispatch"]));
    expect(parsed.permissions).toEqual({ contents: "read" });
    expect(parsed.jobs["release-please"].permissions).toEqual({
      contents: "write",
      issues: "write",
      "pull-requests": "write",
    });
    expect(parsed.jobs["release-please"].if).toContain("github.event_name == 'push'");
    expect(parsed.jobs["release-please"].outputs.release_created).toContain(
      "steps.release.outputs.release_created",
    );
    expect(parsed.jobs["release-please"].outputs.tag_name).toContain(
      "steps.release.outputs.tag_name",
    );
    expect(parsed.jobs.publish.permissions).toEqual({
      contents: "write",
      "id-token": "write",
    });
    expect(parsed.jobs.publish.needs).toBe("release-please");
    expect(parsed.jobs.publish.if).toContain("needs.release-please.outputs.release_created");
    expect(parsed.jobs.publish.if).toContain("workflow_dispatch");
    expect(parsed.jobs.publish.environment).toBe("release");

    const releaseSteps = parsed.jobs["release-please"].steps;
    const publishSteps = parsed.jobs.publish.steps;
    for (const step of [...releaseSteps, ...publishSteps]) {
      if (step.uses !== undefined) {
        expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
      }
    }
    expect(releaseSteps.some((step) => step.uses?.startsWith("googleapis/release-please-action@"))).toBe(
      true,
    );
    expect(
      releaseSteps.find((step) => step.uses?.startsWith("googleapis/release-please-action@"))
        ?.with?.["config-file"],
    ).toBe("release-please-config.json");
    expect(
      releaseSteps.find((step) => step.uses?.startsWith("googleapis/release-please-action@"))
        ?.with?.["manifest-file"],
    ).toBe(".release-please-manifest.json");
    const releaseRuns = releaseSteps.map((step) => step.run ?? "").join("\n");
    expect(releaseRuns).toContain("RELEASE_APP_ID");
    expect(releaseRuns).toContain("RELEASE_APP_PRIVATE_KEY");
    expect(releaseRuns).toContain("autorelease: pending");
    expect(releaseRuns).toContain("gh release create");
    expect(releaseRuns).toContain('gh label create "autorelease: tagged"');
    expect(releaseRuns).toContain('if [ "$created" = true ]');
    expect(
      releaseSteps.find((step) => step.uses?.startsWith("googleapis/release-please-action@"))
        ?.with?.token,
    ).toBe("${{ steps.app-token.outputs.token }}");
    const fallbackStep = releaseSteps.find((step) =>
      (step.run ?? "").includes("autorelease: pending"),
    );
    expect(fallbackStep?.if).toContain("steps.release.outputs.release_created");
    expect(
      releaseSteps.some((step) => step.uses?.startsWith("actions/create-github-app-token@")),
    ).toBe(true);

    const checkoutSteps = publishSteps.filter((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkoutSteps.length).toBeGreaterThan(0);
    for (const step of checkoutSteps) {
      expect(step.with?.["persist-credentials"]).toBe(false);
      expect(step.with?.ref).toBe("${{ env.TAG }}");
    }

    const publishRuns = publishSteps.map((step) => step.run ?? "").join("\n");
    expect(publishRuns).toContain("npm ci");
    expect(publishRuns).toContain("npm run check");
    expect(publishRuns).toContain("scripts/check-release.mjs");
    expect(publishRuns).toContain("npm run smoke:pack");
    expect(publishRuns).toContain("sha256sum ./*.tgz > SHA256SUMS");
    expect(publishRuns).toContain("sha256sum -c SHA256SUMS");
    expect(publishRuns).toContain("npm publish");
    expect(publishRuns).toContain('tarballs=("$PWD"/release/atypica-assay-*.tgz)');
    expect(publishRuns).not.toMatch(/tarballs=\(release\//);
    expect(publishRuns).toContain("--provenance");
    expect(publishRuns).toContain("gh release upload");
    expect(publishRuns).toContain("refs/tags/$major");
    expect(publishRuns).toContain("git rev-parse");
    expect(publishRuns).toContain("$tag_sha");
    expect(publishRuns).not.toContain("$GITHUB_SHA");
    expect(publishRuns).toMatch(/v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+/);
    expect(publishRuns).toContain("Release tag does not exist");
    expect(publishRuns).not.toContain("NPM_TOKEN");
    expect(publishRuns).not.toContain("NODE_AUTH_TOKEN");
  });

  it("documents the release artifact, trusted publishing and upgrade policy", () => {
    const release = readFileSync(path.join(repoRoot, "docs", "release.md"), "utf8");
    expect(release).toContain("trusted publishing");
    expect(release).toContain("provenance");
    expect(release).toContain("Upgrade and deprecation policy");
    expect(release).toContain("vX.Y.Z");
  });
});
