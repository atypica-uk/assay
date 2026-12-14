import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assayConfigSchema, limitsSchema } from "../src/config/config.js";
import { FINDING_DRAFT_EXAMPLE } from "../src/contracts/examples.js";
import { findingDraftSchema } from "../src/contracts/review.js";
import { loadContext } from "../src/context/context.js";
import { AssayError } from "../src/errors.js";
import { CRITERIA_V1, CRITERIA_VERSION, resolveCriteria } from "../src/review/criteria/index.js";
import { compileFindings } from "../src/review/foundry/compile.js";
import { createFoundryReviewEngine } from "../src/review/foundry/engine.js";
import { contextForPrompt, finderPrompt } from "../src/review/foundry/prompts.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const context = loadContext({
  fixture: path.join(repoRoot, "fixtures/pr-basic"),
  limits: limitsSchema.parse({}),
});

const REQUIRED_IDS = [
  "accessibility",
  "cognitive-load",
  "comment-quality",
  "complexity",
  "consistency",
  "correctness",
  "directory-conventions",
  "error-handling",
  "house-style",
  "justification",
  "residual-risk",
  "reuse-duplication",
  "scope",
  "security",
  "test-coverage",
  "user-experience",
];

function config(review: Record<string, unknown> = {}) {
  return assayConfigSchema.parse({
    version: 1,
    model: { provider: "test", model: "test-model" },
    review,
  });
}

function customCriterion(id = "naming") {
  return {
    id,
    name: "Naming",
    summary: "Names should describe intent.",
    prompt: "Check names against the surrounding domain vocabulary.",
    severityGuidance: "minor for misleading public names; nit for abbreviations.",
    exampleFinding: {
      ...FINDING_DRAFT_EXAMPLE,
      criterion: id,
      title: "Public helper name hides its side effect",
      severity: "minor" as const,
    },
  };
}

describe("criteria library", () => {
  it("ships a complete versioned set of valid criterion assets", () => {
    expect(CRITERIA_VERSION).toBe("v1");
    expect(CRITERIA_V1.map((asset) => asset.id).sort()).toEqual(REQUIRED_IDS);
    const ids = new Set<string>();
    for (const asset of CRITERIA_V1) {
      expect(ids.has(asset.id)).toBe(false);
      ids.add(asset.id);
      expect(asset.name.length).toBeGreaterThan(2);
      expect(asset.summary.length).toBeGreaterThan(10);
      expect(asset.prompt.length).toBeGreaterThan(20);
      expect(asset.severityGuidance.length).toBeGreaterThan(10);
      const parsed = findingDraftSchema.safeParse(asset.exampleFinding);
      expect(parsed.success).toBe(true);
      expect(asset.exampleFinding?.criterion).toBe(asset.id);
    }
    expect(findingDraftSchema.safeParse(FINDING_DRAFT_EXAMPLE).success).toBe(true);
  });

  it("selects built-in criteria and rejects unknown or duplicate selections", () => {
    const all = resolveCriteria(config());
    expect(all.version).toBe("v1");
    expect(all.criteria).toHaveLength(16);

    const selected = resolveCriteria(config({ criteria: ["security", "correctness"] }));
    expect(selected.criteria.map((asset) => asset.id)).toEqual(["security", "correctness"]);

    for (const criteria of [["missing"], ["security", "security"]]) {
      try {
        resolveCriteria(config({ criteria }));
        throw new Error("expected rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(AssayError);
        expect((error as AssayError).code).toBe("CONFIG_INVALID");
      }
    }
  });

  it("lets a repository override a built-in criterion or add one", () => {
    const override = {
      ...customCriterion("correctness"),
      prompt: "Repository-specific correctness instructions.",
    };
    const overridden = resolveCriteria(
      config({ criteria: ["correctness"], customCriteria: [override] }),
    );
    expect(overridden.criteria).toHaveLength(1);
    expect(overridden.criteria[0]!.prompt).toBe("Repository-specific correctness instructions.");

    const added = resolveCriteria(
      config({ criteria: ["naming", "security"], customCriteria: [customCriterion()] }),
    );
    expect(added.criteria.map((asset) => asset.id)).toEqual(["naming", "security"]);

    expect(() =>
      resolveCriteria(config({ customCriteria: [customCriterion(), customCriterion()] })),
    ).toThrow(AssayError);
    expect(() =>
      resolveCriteria(
        config({
          customCriteria: [
            { ...customCriterion(), exampleFinding: { ...FINDING_DRAFT_EXAMPLE, criterion: "scope" } },
          ],
        }),
      ),
    ).toThrow(/example finding/);
  });

  it("rejects unknown criteria before creating the runtime", async () => {
    const engine = createFoundryReviewEngine({
      create: async () => {
        throw new Error("must not create Foundry");
      },
    });
    await expect(
      engine.review(context, config({ criteria: ["does-not-exist"] }), {
        workspace: repoRoot,
        env: {},
      }),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });

  it("renders selected criteria and the finding example into the finder prompt", () => {
    const prompt = finderPrompt(
      contextForPrompt(context),
      config({
        criteria: ["security", "scope"],
        customCriteria: [customCriterion()],
      }),
      1,
      2,
    );
    expect(prompt).toContain("Criteria (v1; apply only these)");
    expect(prompt).toContain("Security (security)");
    expect(prompt).toContain("Scope (scope)");
    expect(prompt).not.toContain("Accessibility (accessibility)");
    expect(prompt).toContain("If context a criterion needs is missing");
    expect(prompt).toContain(FINDING_DRAFT_EXAMPLE.title);
  });

  it("compiles a finding for every criterion and approves a clean fixture", () => {
    const settings = config();
    for (const asset of CRITERIA_V1) {
      const draft = asset.exampleFinding!;
      const compiled = compileFindings(
        context,
        settings,
        [{ id: "finder-1", drafts: [draft] }],
        {
          verifications: new Map([
            ["finder-1:0", { status: "confirmed", reason: "confirmed", evidence: [], confidence: 0.9 }],
          ]),
        },
      );
      expect(compiled.findings).toHaveLength(1);
      expect(compiled.findings[0]!.criterion).toBe(asset.id);
    }

    const clean = compileFindings(
      context,
      settings,
      [{ id: "finder-1", drafts: [] }],
      { verifications: new Map() },
    );
    expect(clean.findings).toEqual([]);
    expect(clean.verdict).toBe("approve");
  });
});
