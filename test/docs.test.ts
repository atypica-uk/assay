import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { assayConfigSchema } from "../src/config/config.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8");

interface SchemaLike {
  _zod?: { def?: Record<string, unknown> };
}

const wrappers = new Set(["optional", "nullable", "default", "prefault", "readonly", "nonoptional"]);

function collectConfigPaths(schema: SchemaLike, prefix = "", paths = new Set<string>()): Set<string> {
  const def = schema._zod?.def;
  if (def === undefined) return paths;
  const type = String(def.type);
  if (wrappers.has(type)) {
    collectConfigPaths(def.innerType as SchemaLike, prefix, paths);
    return paths;
  }
  if (type === "object") {
    for (const [key, value] of Object.entries(def.shape as Record<string, SchemaLike>)) {
      collectConfigPaths(value, prefix === "" ? key : `${prefix}.${key}`, paths);
    }
    return paths;
  }
  if (type === "array") {
    collectConfigPaths(def.element as SchemaLike, `${prefix}[]`, paths);
    return paths;
  }
  if (type === "record") {
    collectConfigPaths(def.valueType as SchemaLike, `${prefix}<provider>`, paths);
    return paths;
  }
  paths.add(prefix);
  return paths;
}

function documentedPath(value: string): string {
  return value
    .replace(/^modelMetadata<provider>\[\]/, "modelMetadata.<provider>[]")
    .replace(/^review\.levels\.(quick|standard|deep)/, "review.levels.<level>")
    .replace(
      /^review\.levels\.<level>\.models\.(find|verify|summarize)\[\]/,
      "review.levels.<level>.models.<stage>[]",
    )
    .replace(/^review\.modelChains\.(find|verify|summarize)/, "review.modelChains.<stage>");
}

describe("documentation", () => {
  it("documents every configuration field from the strict schema", () => {
    const configDoc = read("docs/configuration.md");
    const paths = [
      ...new Set(
        [...collectConfigPaths(assayConfigSchema as unknown as SchemaLike)].map(documentedPath),
      ),
    ].sort();
    const missing = paths.filter((entry) => !configDoc.includes(`\`${entry}\``));
    expect(missing).toEqual([]);
  });

  it("documents every Action input with the validation default", () => {
    const action = parse(read("action.yml")) as {
      inputs: Record<string, { required?: boolean; default?: string }>;
    };
    const actionDoc = read("docs/action.md");
    for (const [name, input] of Object.entries(action.inputs)) {
      const row = actionDoc
        .split(/\r?\n/)
        .find((line) => line.startsWith(`| \`${name}\` |`));
      expect(row, `missing Action input row for ${name}`).toBeDefined();
      const cells = row!
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim());
      expect(cells).toHaveLength(4);
      expect(cells[1]).toBe(input.required === true ? "yes" : "no");
      const rawDefault = input.default ?? "";
      const expectedDefault = rawDefault === "" ? "(empty)" : rawDefault;
      expect(cells[2]).toBe(`\`${expectedDefault}\``);
    }
  });

  it("links the user guides from the README and disclosure from security docs", () => {
    const readme = read("README.md");
    for (const link of [
      "docs/quickstart.md",
      "docs/configuration.md",
      "docs/providers.md",
      "docs/action.md",
      "docs/criteria.md",
      "docs/policy.md",
      "docs/security.md",
      "docs/threat-model.md",
      "docs/troubleshooting.md",
      "docs/worked-example.md",
      "docs/observability.md",
      "docs/testing.md",
      "SECURITY.md",
    ]) {
      expect(readme).toContain(`(${link})`);
    }
    expect(read("docs/security.md")).toContain("(../SECURITY.md)");
    expect(read("SECURITY.md")).toContain("(docs/security.md)");
  });
});
