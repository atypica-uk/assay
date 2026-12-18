import { describe, expect, it } from "vitest";
import type { ChangedFile } from "../src/context/context.js";
import {
  assessChangeRisk,
  changeRiskKinds,
  changeRiskRulesSchema,
} from "../src/review/risk.js";

function file(path: string, overrides: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path,
    status: "modified",
    additions: 10,
    deletions: 0,
    binary: false,
    ...overrides,
  };
}

describe("change-risk assessment", () => {
  it("classifies documentation-only and test-only changes as low risk", () => {
    expect(assessChangeRisk({ files: [file("docs/guide.md"), file("README.md")] })).toEqual({
      status: "complete",
      level: "low",
      dimensions: {
        change: ["docs"],
        blastRadius: "low",
        tests: "not-applicable",
      },
      reasons: ["documentation-only change"],
    });

    expect(assessChangeRisk({ files: [file("test/risk.test.ts")] })).toEqual({
      status: "complete",
      level: "low",
      dimensions: {
        change: ["tests"],
        blastRadius: "low",
        tests: "not-applicable",
      },
      reasons: ["test-only change"],
    });

    expect(
      assessChangeRisk({ files: [file("docs/guide.md"), file("tests/guide.test.ts")] }),
    ).toMatchObject({
      level: "low",
      dimensions: {
        change: ["docs", "tests"],
        blastRadius: "low",
        tests: "not-applicable",
      },
      reasons: ["documentation and test-file changes only"],
    });
  });

  it("keeps large documentation-only changes low risk", () => {
    const docs = Array.from({ length: 80 }, (_, index) =>
      file(`docs/page-${index}.md`, { additions: 40 }),
    );
    const result = assessChangeRisk({ files: docs });
    expect(result.level).toBe("low");
    expect(result.dimensions.blastRadius).toBe("low");
    expect(result.reasons).toEqual(["documentation-only change"]);
  });

  it("distinguishes application changes with and without tests", () => {
    expect(
      assessChangeRisk({
        files: [file("src/app.ts"), file("test/app.test.ts")],
      }),
    ).toEqual({
      status: "complete",
      level: "medium",
      dimensions: {
        change: ["tests", "application"],
        blastRadius: "medium",
        tests: "touched",
      },
      reasons: ["test files touched in this change"],
    });

    expect(assessChangeRisk({ files: [file("src/app.ts")] })).toMatchObject({
      level: "medium",
      dimensions: {
        change: ["application"],
        blastRadius: "medium",
        tests: "not-touched",
      },
      reasons: ["behavioral change without test-file changes"],
    });

    expect(
      assessChangeRisk({ files: [file("src/app.ts", { additions: 120 })] }),
    ).toMatchObject({
      level: "high",
      dimensions: {
        blastRadius: "medium",
        tests: "not-touched",
      },
      reasons: [
        "application change without test-file changes (1 file, 120 changed lines)",
      ],
    });

    expect(
      assessChangeRisk({
        files: [file("src/app.ts", { additions: 900 }), file("test/app.test.ts")],
      }),
    ).toMatchObject({
      level: "high",
      dimensions: {
        blastRadius: "high",
        tests: "touched",
      },
      reasons: [
        "test files touched in this change",
        "large change (2 files, 910 changed lines)",
      ],
    });
  });

  it("elevates large configuration and dependency changes consistently", () => {
    expect(
      assessChangeRisk({
        files: [
          file("config/app.yaml", { additions: 450 }),
          file("test/app.test.ts", { additions: 450 }),
        ],
      }),
    ).toMatchObject({
      status: "complete",
      level: "high",
      dimensions: {
        change: ["tests", "configuration"],
        blastRadius: "high",
        tests: "touched",
      },
      reasons: expect.arrayContaining([
        "changed configuration files",
        "test files touched in this change",
        "large change (2 files, 900 changed lines)",
      ]),
    });

    expect(
      assessChangeRisk({
        files: [file("package-lock.json", { additions: 900 }), file("test/app.test.ts")],
      }),
    ).toMatchObject({
      status: "complete",
      level: "high",
      dimensions: {
        change: ["tests", "dependencies"],
        blastRadius: "high",
        tests: "touched",
      },
      reasons: expect.arrayContaining([
        "changed dependency manifests or lockfiles",
        "large change (2 files, 910 changed lines)",
      ]),
    });

    expect(
      assessChangeRisk({
        files: [file("config/app.yaml"), file("test/app.test.ts")],
      }),
    ).toMatchObject({
      level: "medium",
      dimensions: {
        blastRadius: "medium",
        tests: "touched",
      },
    });
  });

  it("marks automation, infrastructure, sensitive and dependency changes high risk", () => {
    expect(
      assessChangeRisk({ files: [file(".github/workflows/ci.yml", { additions: 4 })] }),
    ).toEqual({
      status: "complete",
      level: "high",
      dimensions: {
        change: ["automation"],
        blastRadius: "high",
        tests: "not-touched",
      },
      reasons: [
        "changed automation/CI configuration",
        "behavioral change without test-file changes",
      ],
    });

    expect(assessChangeRisk({ files: [file("migrations/001_init.sql")] })).toMatchObject({
      level: "high",
      dimensions: {
        change: ["infrastructure"],
        blastRadius: "high",
      },
      reasons: expect.arrayContaining(["changed infrastructure or migration files"]),
    });

    expect(assessChangeRisk({ files: [file(".env")] })).toMatchObject({
      level: "high",
      dimensions: {
        change: ["configuration"],
        blastRadius: "high",
        tests: "not-touched",
      },
      reasons: expect.arrayContaining(["changed sensitive path (environment file)"]),
    });

    expect(assessChangeRisk({ files: [file("infra/server.pem")] })).toMatchObject({
      level: "high",
      dimensions: {
        change: ["infrastructure"],
        blastRadius: "high",
      },
      reasons: expect.arrayContaining([
        "changed infrastructure or migration files",
        "changed sensitive path (key material)",
      ]),
    });

    expect(assessChangeRisk({ files: [file("./Dockerfile")] })).toMatchObject({
      level: "high",
      dimensions: {
        change: ["infrastructure"],
        blastRadius: "high",
      },
      reasons: expect.not.arrayContaining(["changed sensitive path (container build)"]),
    });
    expect(assessChangeRisk({ files: [file("./Dockerfile")] }).reasons).toEqual([
      "changed infrastructure or migration files",
      "behavioral change without test-file changes",
    ]);

    expect(
      assessChangeRisk({
        files: [file("package-lock.json"), file("test/app.test.ts")],
      }),
    ).toMatchObject({
      level: "medium",
      dimensions: {
        change: ["tests", "dependencies"],
        blastRadius: "medium",
        tests: "touched",
      },
      reasons: ["changed dependency manifests or lockfiles", "test files touched in this change"],
    });

    expect(assessChangeRisk({ files: [file("package-lock.json")] })).toMatchObject({
      level: "high",
      dimensions: {
        change: ["dependencies"],
        blastRadius: "medium",
        tests: "not-touched",
      },
    });
  });

  it("classifies renames using both current and previous paths", () => {
    expect(
      assessChangeRisk({
        files: [file("docs/guide.md", { previousPath: "infra/main.tf" })],
      }),
    ).toMatchObject({
      status: "complete",
      level: "high",
      dimensions: {
        change: ["docs", "infrastructure"],
        blastRadius: "high",
        tests: "not-touched",
      },
      reasons: expect.arrayContaining(["changed infrastructure or migration files"]),
    });
  });

  it("reports mixed application and automation changes without losing categories", () => {
    expect(
      assessChangeRisk({
        files: [file("src/app.ts"), file(".github/workflows/ci.yml")],
      }),
    ).toMatchObject({
      status: "complete",
      level: "high",
      dimensions: {
        change: ["application", "automation"],
        blastRadius: "high",
        tests: "not-touched",
      },
      reasons: expect.arrayContaining(["changed automation/CI configuration"]),
    });
  });

  it("reports partial and unknown context conservatively", () => {
    expect(
      assessChangeRisk({ files: [file("docs/guide.md")], filesSkipped: 2 }),
    ).toEqual({
      status: "partial",
      level: "unknown",
      dimensions: {
        change: ["docs"],
        blastRadius: "unknown",
        tests: "unknown",
      },
      reasons: ["review context incomplete: files skipped"],
    });

    expect(
      assessChangeRisk({ files: [file("test/guide.test.ts")], filesSkipped: 1 }),
    ).toEqual({
      status: "partial",
      level: "unknown",
      dimensions: {
        change: ["tests"],
        blastRadius: "unknown",
        tests: "unknown",
      },
      reasons: ["review context incomplete: files skipped"],
    });

    expect(
      assessChangeRisk({ files: [file("src/app.ts")], truncations: ["diff"] }),
    ).toEqual({
      status: "partial",
      level: "unknown",
      dimensions: {
        change: ["application"],
        blastRadius: "unknown",
        tests: "unknown",
      },
      reasons: [
        "review context incomplete: truncated context",
        "changed application files",
      ],
    });

    expect(
      assessChangeRisk({ files: [file("src/app.ts")], degraded: ["template"] }),
    ).toEqual({
      status: "partial",
      level: "unknown",
      dimensions: {
        change: ["application"],
        blastRadius: "unknown",
        tests: "unknown",
      },
      reasons: ["review context incomplete: degraded prefetch", "changed application files"],
    });

    expect(assessChangeRisk({ files: [], filesSkipped: 3 })).toEqual({
      status: "unknown",
      level: "unknown",
      dimensions: {
        change: [],
        blastRadius: "unknown",
        tests: "unknown",
      },
      reasons: ["review context incomplete: files skipped"],
    });

    expect(assessChangeRisk({ files: [] })).toEqual({
      status: "complete",
      level: "low",
      dimensions: {
        change: [],
        blastRadius: "low",
        tests: "not-applicable",
      },
      reasons: ["no changed files reported"],
    });
  });

  it("only emits documented change kinds", () => {
    const emitted = new Set<string>();
    for (const files of [
      [file("docs/guide.md")],
      [file("test/guide.test.ts")],
      [file("src/app.ts")],
      [file("config/app.yaml")],
      [file("migrations/001_init.sql")],
      [file(".github/workflows/ci.yml")],
      [file("package-lock.json")],
    ]) {
      for (const kind of assessChangeRisk({ files }).dimensions.change) emitted.add(kind);
    }
    expect([...emitted].sort()).toEqual([...changeRiskKinds].sort());
  });

  it("applies ordered repository rules for blast radius and test expectations", () => {
    const files = [
      file("apps/web-kiosk/init-db.tf", { additions: 1, deletions: 1 }),
      file("apps/web-kiosk/variables.tf", { additions: 6 }),
      file("apps/web-prism/README.md", { additions: 1 }),
    ];
    const terraformRules = changeRiskRulesSchema.parse({
      version: 1,
      rules: [
        {
          paths: ["**/*.md", "docs/**"],
          kind: "docs",
          blastRadius: "low",
          testExpectation: "not-expected",
          reason: "Documentation change",
        },
        {
          paths: ["**/*.tf"],
          kind: "infrastructure",
          blastRadius: "medium",
          testExpectation: "not-expected",
          reason: "Terraform change; tests not expected for IaC",
        },
      ],
    });
    expect(assessChangeRisk({ files }, terraformRules)).toMatchObject({
      status: "complete",
      level: "medium",
      dimensions: {
        change: ["docs", "infrastructure"],
        blastRadius: "medium",
        tests: "not-expected",
      },
      reasons: expect.arrayContaining([
        "Terraform change; tests not expected for IaC",
        "changed infrastructure or migration files",
      ]),
    });

    const testEnvironmentRules = changeRiskRulesSchema.parse({
      version: 1,
      rules: [
        {
          paths: ["apps/**/*.tf"],
          blastRadius: "low",
          testExpectation: "not-expected",
          reason: "Test-environment Terraform",
        },
        {
          paths: ["**/*.tf"],
          kind: "infrastructure",
          blastRadius: "medium",
          testExpectation: "not-expected",
        },
        { paths: ["**/*.md"], kind: "docs", blastRadius: "low" },
      ],
    });
    expect(assessChangeRisk({ files }, testEnvironmentRules)).toMatchObject({
      status: "complete",
      level: "low",
      dimensions: {
        change: ["docs", "infrastructure"],
        blastRadius: "low",
        tests: "not-expected",
      },
      reasons: expect.arrayContaining(["Test-environment Terraform"]),
    });

    const productionRules = changeRiskRulesSchema.parse({
      version: 1,
      rules: [
        {
          paths: ["prod/**"],
          blastRadius: "high",
          testExpectation: "not-expected",
          reason: "Production infrastructure path",
        },
        {
          paths: ["**/*.tf"],
          kind: "infrastructure",
          blastRadius: "medium",
          testExpectation: "not-expected",
        },
      ],
    });
    expect(
      assessChangeRisk({ files: [file("prod/main.tf")] }, productionRules),
    ).toMatchObject({
      level: "high",
      dimensions: {
        change: ["infrastructure"],
        blastRadius: "high",
        tests: "not-expected",
      },
      reasons: expect.arrayContaining(["Production infrastructure path"]),
    });
  });

  it("resolves renames per path without dropping unmatched defaults", () => {
    const appRules = changeRiskRulesSchema.parse({
      version: 1,
      rules: [
        {
          paths: ["apps/**/*.tf"],
          blastRadius: "low",
          testExpectation: "not-expected",
          reason: "Test-environment Terraform",
        },
      ],
    });
    expect(
      assessChangeRisk(
        {
          files: [file("apps/test/main.tf", { previousPath: "infra/main.tf" })],
        },
        appRules,
      ),
    ).toMatchObject({
      status: "complete",
      level: "high",
      dimensions: {
        change: ["infrastructure"],
        blastRadius: "high",
        tests: "not-touched",
      },
      reasons: expect.arrayContaining([
        "Test-environment Terraform",
        "changed infrastructure or migration files",
        "behavioral change without test-file changes",
      ]),
    });

    const docsRules = changeRiskRulesSchema.parse({
      version: 1,
      rules: [
        {
          paths: ["**/*.md"],
          kind: "docs",
          blastRadius: "low",
          testExpectation: "not-expected",
          reason: "Documentation change",
        },
      ],
    });
    expect(
      assessChangeRisk(
        { files: [file("docs/guide.md", { previousPath: "infra/main.tf" })] },
        docsRules,
      ),
    ).toMatchObject({
      status: "complete",
      level: "high",
      dimensions: {
        change: ["docs", "infrastructure"],
        blastRadius: "high",
        tests: "not-touched",
      },
      reasons: expect.arrayContaining([
        "changed infrastructure or migration files",
        "behavioral change without test-file changes",
      ]),
    });
  });

  it("prioritizes sensitive and core reasons over rule reasons when capped", () => {
    const rules = changeRiskRulesSchema.parse({
      version: 1,
      rules: [
        {
          paths: [".env"],
          kind: "configuration",
          blastRadius: "low",
          testExpectation: "not-expected",
          reason: "rule reason 1",
        },
        { paths: [".env"], reason: "rule reason 2" },
        { paths: [".env"], reason: "rule reason 3" },
        { paths: [".env"], reason: "rule reason 4" },
        { paths: [".env"], reason: "rule reason 5" },
      ],
    });
    const result = assessChangeRisk({ files: [file(".env")] }, rules);
    expect(result.dimensions).toMatchObject({
      change: ["configuration"],
      blastRadius: "high",
      tests: "not-expected",
    });
    expect(result.level).toBe("high");
    expect(result.reasons).toHaveLength(5);
    expect(result.reasons[0]).toBe("changed sensitive path (environment file)");
    expect(result.reasons).toContain("changed configuration files");
    expect(result.reasons).toContain("rule reason 1");
  });

  it("supports repository thresholds and validates the rules schema", () => {
    const rules = changeRiskRulesSchema.parse({
      version: 1,
      rules: [
        {
          paths: ["src/**"],
          kind: "application",
          blastRadius: "medium",
          testExpectation: "expected",
        },
      ],
      thresholds: { largeLines: 100, largeFiles: 10 },
    });
    const result = assessChangeRisk(
      {
        files: [file("src/app.ts", { additions: 120 }), file("test/app.test.ts")],
      },
      rules,
    );
    expect(result).toMatchObject({
      status: "complete",
      level: "high",
      dimensions: {
        change: ["tests", "application"],
        blastRadius: "high",
        tests: "touched",
      },
      reasons: expect.arrayContaining(["large change (2 files, 130 changed lines)"]),
    });

    expect(changeRiskRulesSchema.safeParse({ version: 2, rules: [] }).success).toBe(false);
    expect(
      changeRiskRulesSchema.safeParse({ version: 1, rules: [{ paths: [] }] }).success,
    ).toBe(false);
    expect(
      changeRiskRulesSchema.safeParse({
        version: 1,
        rules: [{ paths: ["**/*.tf"], extra: true }],
      }).success,
    ).toBe(false);
    expect(
      changeRiskRulesSchema.safeParse({
        version: 1,
        rules: [],
        thresholds: { largeLines: 0 },
      }).success,
    ).toBe(false);
  });

  it("bounds reasons to five entries", () => {
    const result = assessChangeRisk({
      files: [
        file(".env"),
        file(".github/workflows/ci.yml"),
        file("migrations/001_init.sql"),
        file("package-lock.json"),
        file("config/app.yaml"),
        file("src/app.ts", { additions: 900 }),
      ],
      filesSkipped: 1,
      truncations: ["diff"],
      degraded: ["template"],
    });
    expect(result.reasons).toHaveLength(5);
    expect(result.status).toBe("partial");
    expect(result.level).toBe("unknown");
  });
});
