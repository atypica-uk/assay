import { describe, expect, it } from "vitest";
import type { ChangedFile } from "../src/context/context.js";
import { assessChangeRisk } from "../src/review/risk.js";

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
      reasons: ["untested application change (1 files, 120 changed lines)"],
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
      reasons: expect.arrayContaining(["changed sensitive or secret-bearing path"]),
    });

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
    ).toMatchObject({
      status: "partial",
      level: "unknown",
      dimensions: {
        change: ["docs"],
        blastRadius: "low",
        tests: "not-applicable",
      },
      reasons: expect.arrayContaining(["review context incomplete: files skipped"]),
    });

    expect(
      assessChangeRisk({ files: [file("src/app.ts")], truncations: ["diff"] }),
    ).toMatchObject({
      status: "partial",
      level: "unknown",
      reasons: expect.arrayContaining(["review context incomplete: truncated context"]),
    });

    expect(
      assessChangeRisk({ files: [file("src/app.ts")], degraded: ["template"] }),
    ).toMatchObject({
      status: "partial",
      level: "unknown",
      reasons: expect.arrayContaining(["review context incomplete: degraded prefetch"]),
    });

    expect(
      assessChangeRisk({ files: [], filesSkipped: 3 }),
    ).toEqual({
      status: "unknown",
      level: "unknown",
      dimensions: {
        change: [],
        blastRadius: "low",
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
