#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const packageJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const versionFile = readFileSync(path.join(root, "src/version.ts"), "utf8");
const versionMatch = versionFile.match(/VERSION = "([^"]+)"/);
const changelog = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");

const problems = [];
const version = packageJson.version;
if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
  problems.push(`package.json version must be SemVer, got ${String(version)}`);
}
if (versionMatch?.[1] !== version) {
  problems.push(
    `src/version.ts VERSION (${versionMatch?.[1] ?? "missing"}) does not match package.json (${version})`,
  );
}
if (packageJson.private === true) {
  problems.push("package.json must not be private for release packaging");
}
if (!Array.isArray(packageJson.files) || !packageJson.files.includes("dist")) {
  problems.push("package.json files must include dist");
}
const topChangelogVersion = [...changelog.matchAll(/^## \[([^\]]+)\]/gm)]
  .map((match) => match[1])
  .find((heading) => /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(heading ?? ""));
if (topChangelogVersion !== version) {
  problems.push(
    `CHANGELOG.md top release section must be "## [${version}]" (found ${topChangelogVersion ?? "none"})`,
  );
}

const tag = process.argv[2]?.trim();
const expectedTag = `v${version}`;
if (tag !== undefined && tag !== "" && tag !== expectedTag) {
  problems.push(`release tag ${tag} does not match package version (${expectedTag})`);
}

if (problems.length > 0) {
  console.error(`Release check failed for ${expectedTag}:`);
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}

console.log(
  tag !== undefined && tag !== ""
    ? `Release check passed for ${tag}`
    : `Release check passed for ${expectedTag} (dry run)`,
);
