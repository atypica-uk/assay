#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const rootPackage = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const work = mkdtempSync(path.join(tmpdir(), "assay-pack-smoke-"));

try {
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
  const tarballDir = path.join(work, "tarball");
  mkdirSync(tarballDir);
  const packed = JSON.parse(
    execFileSync("npm", ["pack", "--json", "--pack-destination", tarballDir], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
  const filename = packed?.[0]?.filename;
  if (typeof filename !== "string") throw new Error("npm pack produced no tarball");
  const tarball = path.join(tarballDir, filename);

  const project = path.join(work, "project");
  mkdirSync(project);
  writeFileSync(
    path.join(project, "package.json"),
    JSON.stringify({ name: "assay-pack-smoke", private: true, version: "1.0.0" }),
  );
  execFileSync(
    "npm",
    [
      "install",
      "--prefer-offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
      tarball,
    ],
    { cwd: project, stdio: "inherit" },
  );

  const bin = path.join(project, "node_modules", ".bin", "assay");
  const version = execFileSync(bin, ["version"], { cwd: project, encoding: "utf8" }).trim();
  if (version !== `assay ${rootPackage.version}`) {
    throw new Error(`unexpected version output: ${version}`);
  }

  writeFileSync(
    path.join(project, "assay.json"),
    JSON.stringify({
      version: 1,
      model: { provider: "anthropic", model: "claude-sonnet-5-5" },
    }),
  );
  const validated = execFileSync(
    bin,
    ["validate-config", "--config", "assay.json"],
    { cwd: project, encoding: "utf8" },
  );
  if (
    !validated.includes("Configuration valid:") ||
    !validated.includes("anthropic/claude-sonnet-5-5")
  ) {
    throw new Error(`unexpected validate-config output: ${validated}`);
  }

  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "import { loadConfig, runReview, VERSION } from '@atypica/assay'; if (typeof loadConfig !== 'function' || typeof runReview !== 'function' || VERSION !== process.argv[1]) process.exit(1);",
      rootPackage.version,
    ],
    { cwd: project, stdio: "inherit" },
  );

  console.log(`Pack smoke test passed with ${filename} (${rootPackage.version})`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
