import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assayConfigSchema, limitsSchema } from "../src/config/config.js";
import { REVIEW_PAYLOAD_EXAMPLE } from "../src/contracts/examples.js";
import {
  parseReviewPayload,
  type ReviewPayload,
  type ReviewVerdict,
} from "../src/contracts/review.js";
import { loadContext, type ReviewContext } from "../src/context/context.js";
import { AssayError } from "../src/errors.js";
import { planSubmission } from "../src/github/submit.js";
import { runReview } from "../src/review/run.js";
import {
  applyPolicy,
  formatAnnotations,
  formatPolicyOutcome,
  parsePolicyFile,
  resolvePolicy,
  verdictExitCode,
} from "../src/review/policy.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const baseContext = loadContext({
  fixture: path.join(repoRoot, "fixtures/pr-basic"),
  limits: limitsSchema.parse({}),
});

function config(policyFile: string | null = ".github/assay-policy.json") {
  return assayConfigSchema.parse({
    version: 1,
    model: { provider: "test", model: "test-model" },
    review: {
      ...(policyFile === null ? {} : { policyFile }),
    },
  });
}

function payload(
  verdict: ReviewVerdict = "comment",
  overrides: Partial<ReviewPayload> = {},
): ReviewPayload {
  const base = structuredClone(REVIEW_PAYLOAD_EXAMPLE) as ReviewPayload;
  base.summary.verdict = verdict;
  base.summary.blockingFindingIds = verdict === "request_changes" ? [base.findings[0]!.id] : [];
  if (verdict === "approve") {
    base.findings = base.findings.map((finding) =>
      finding.severity === "blocker" ? { ...finding, severity: "major" as const } : finding,
    );
  }
  return { ...base, ...overrides };
}

function context(
  policyContent: string | object,
  overrides: Partial<ReviewContext> = {},
): ReviewContext {
  const content =
    typeof policyContent === "string" ? policyContent : JSON.stringify(policyContent);
  return {
    ...baseContext,
    policyFiles: [
      { path: ".github/assay-policy.json", content, truncated: false },
    ],
    ...overrides,
  };
}

function runPolicy(
  policyContent: string | object,
  options: {
    payload?: ReviewPayload;
    context?: ReviewContext;
    actor?: string;
  } = {},
) {
  const result = applyPolicy({
    payload: options.payload ?? payload(),
    context: options.context ?? context(policyContent),
    config: config(),
    ...(options.actor === undefined ? {} : { actor: options.actor }),
  });
  return { ...result, payload: parseReviewPayload(result.payload) };
}

function expectPolicyError(fn: () => unknown, pattern?: RegExp): void {
  try {
    fn();
    throw new Error("expected POLICY_INVALID");
  } catch (error) {
    expect(error).toBeInstanceOf(AssayError);
    expect((error as AssayError).code).toBe("POLICY_INVALID");
    if (pattern) expect((error as AssayError).message).toMatch(pattern);
  }
}

describe("policy file parsing", () => {
  it("parses valid JSON and YAML policy files", () => {
    const json = parsePolicyFile({
      path: ".github/assay-policy.json",
      content: JSON.stringify({
        version: 1,
        classifiers: { docs: { paths: ["docs/**", "**/*.md"] } },
        conditions: { big: { minFiles: 10 } },
        gate: {
          requestChanges: {
            any: [{ classifier: "docs" }, { condition: "big" }],
          },
        },
      }),
      truncated: false,
    });
    expect(json.classifiers.docs?.paths).toEqual(["docs/**", "**/*.md"]);
    expect(json.conditions.big).toEqual({ minFiles: 10 });
    expect(json.gate.requestChanges).toEqual({
      any: [{ classifier: "docs" }, { condition: "big" }],
    });

    const yaml = parsePolicyFile({
      path: ".github/assay-policy.yaml",
      content: [
        "version: 1",
        "gate:",
        "  comment:",
        "    automation: true",
        "",
      ].join("\n"),
      truncated: false,
    });
    expect(yaml.gate.comment).toEqual({ automation: true });
  });

  it("fails closed with actionable errors for invalid, truncated, unknown and cyclic policies", () => {
    const invalidCases: Array<[string, RegExp?]> = [
      ["{not yaml: [", /not valid JSON\/YAML/],
      [JSON.stringify({ version: 2 }), /version/],
      [JSON.stringify({ version: 1, extra: true }), /extra/],
      [
        JSON.stringify({
          version: 1,
          gate: { comment: { classifier: "missing" } },
        }),
        /unknown classifier/,
      ],
      [
        JSON.stringify({
          version: 1,
          gate: { comment: { condition: "missing" } },
        }),
        /unknown condition/,
      ],
      [
        JSON.stringify({
          version: 1,
          conditions: {
            a: { condition: "b" },
            b: { condition: "a" },
          },
          gate: { comment: { condition: "a" } },
        }),
        /cycle/,
      ],
      [
        JSON.stringify({
          version: 1,
          classifiers: { docs: { paths: ["../outside"] } },
        }),
        /traversal|relative/,
      ],
    ];
    for (const [content, pattern] of invalidCases) {
      expectPolicyError(
        () => parsePolicyFile({ path: ".github/assay-policy.json", content, truncated: false }),
        pattern,
      );
    }
    expectPolicyError(
      () =>
        parsePolicyFile({
          path: ".github/assay-policy.json",
          content: "version: 1",
          truncated: true,
        }),
      /truncated/,
    );
  });

  it("requires the configured policy on the base branch and ignores absence when unset", () => {
    expect(resolvePolicy(baseContext, config(null))).toEqual({});
    expectPolicyError(
      () =>
        resolvePolicy(
          { ...baseContext, policyFiles: [] },
          config(".github/assay-policy.json"),
        ),
      /base branch/,
    );
  });
});

describe("policy gate and classifiers", () => {
  it("evaluates named classifiers and declarative conditions", () => {
    const policy = {
      version: 1,
      classifiers: {
        docs: { paths: ["docs/**", "**/*.md"] },
        source: { paths: ["src/**"] },
      },
      conditions: {
        "automation-change": { automation: true },
        "sensitive-change": { sensitivePaths: true },
      },
      gate: {
        requestChanges: { automation: true },
        comment: {
          any: [
            { classifier: "docs" },
            { minFiles: 10 },
            { minChangedLines: 1000 },
          ],
        },
      },
    };

    const automation = {
      ...baseContext,
      files: [
        {
          path: ".github/workflows/ci.yml",
          status: "modified" as const,
          additions: 1,
          deletions: 0,
          binary: false,
        },
      ],
    };
    expect(runPolicy(policy, { context: context(policy, automation) }).payload.summary.verdict).toBe(
      "request_changes",
    );

    const docs = {
      ...baseContext,
      files: [
        {
          path: "docs/guide.md",
          status: "modified" as const,
          additions: 1,
          deletions: 0,
          binary: false,
        },
      ],
    };
    const docsResult = runPolicy(policy, {
      context: context(policy, docs),
      payload: payload("approve"),
    });
    expect(docsResult.payload.summary.verdict).toBe("comment");
    expect(docsResult.decision.matchedRule).toBe("comment");

    const onlyPolicy = {
      version: 1,
      classifiers: { docs: { paths: ["docs/**"] } },
      gate: { approve: { onlyClassifier: "docs" } },
    };
    const onlyDocs = runPolicy(onlyPolicy, {
      context: context(onlyPolicy, docs),
      payload: payload("comment"),
    });
    expect(onlyDocs.payload.summary.verdict).toBe("approve");

    const notPolicy = {
      version: 1,
      classifiers: { docs: { paths: ["docs/**"] } },
      gate: { comment: { all: [{ absentClassifier: "docs" }, { minChangedLines: 1 }] } },
    };
    const notDocs = runPolicy(notPolicy, {
      context: context(notPolicy, {
        ...baseContext,
        files: baseContext.files.filter((file) => file.path.startsWith("src/")),
      }),
      payload: payload("approve"),
    });
    expect(notDocs.payload.summary.verdict).toBe("comment");

    const sensitivePolicy = {
      version: 1,
      conditions: { "sensitive-change": { sensitivePaths: true } },
      gate: { requestChanges: { condition: "sensitive-change" } },
    };
    const sensitive = runPolicy(sensitivePolicy, {
      context: context(sensitivePolicy, {
        ...baseContext,
        sensitiveFiles: [{ path: ".env", reason: "environment file" }],
      }),
      payload: payload("approve"),
    });
    expect(sensitive.payload.summary.verdict).toBe("request_changes");
  });

  it("applies gate precedence request_changes > comment > approve", () => {
    const allMatch = {
      version: 1,
      gate: {
        approve: { always: true },
        comment: { always: true },
        requestChanges: { always: true },
      },
    };
    const result = runPolicy(allMatch, { payload: payload("approve") });
    expect(result.decision.matchedRule).toBe("request_changes");
    expect(result.payload.summary.verdict).toBe("request_changes");
    expect(result.payload.findings.at(-1)).toMatchObject({
      criterion: "policy",
      title: "Policy gate: request_changes",
      anchor: null,
    });
    expect(result.payload.verifications.at(-1)).toMatchObject({
      status: "confirmed",
      verifiedBy: "assay-policy",
    });
    expect(result.payload.summary.blockingFindingIds).toHaveLength(1);

    const commentWins = runPolicy(
      { version: 1, gate: { approve: { always: true }, comment: { always: true } } },
      { payload: payload("approve") },
    );
    expect(commentWins.payload.summary.verdict).toBe("comment");
  });

  it("allows a policy to approve when no safety clamp applies", () => {
    const result = runPolicy(
      { version: 1, gate: { approve: { always: true } } },
      { payload: payload("comment") },
    );
    expect(result.payload.summary.verdict).toBe("approve");
    expect(result.decision.clamps).toEqual([]);
  });

  it("records the host and ungated verdicts when a gate rule changes the verdict", () => {
    const result = runPolicy(
      { version: 1, gate: { comment: { always: true } } },
      { payload: payload("approve") },
    );
    expect(result.payload.summary.verdict).toBe("comment");
    expect(result.payload.summary.policy).toEqual({
      verdict: "comment",
      rule: "comment",
      ungatedVerdict: "approve",
      hostVerdict: "approve",
    });
    expect(result.decision.hostVerdict).toBe("approve");
    expect(result.decision.ungatedVerdict).toBe("approve");

    const approved = runPolicy(
      { version: 1, gate: { approve: { always: true } } },
      { payload: payload("comment") },
    );
    expect(approved.payload.summary.verdict).toBe("approve");
    expect(approved.payload.summary.policy).toEqual({
      verdict: "approve",
      rule: "approve",
      ungatedVerdict: "comment",
      hostVerdict: "comment",
    });
  });

  it("omits the policy outcome when no rule matches or the verdict is unchanged", () => {
    const noRule = runPolicy(
      { version: 1, gate: { comment: { minFiles: 100 } } },
      { payload: payload("approve") },
    );
    expect(noRule.payload.summary.verdict).toBe("approve");
    expect(noRule.payload.summary.policy).toBeUndefined();
    expect(noRule.decision.hostVerdict).toBe("approve");
    expect(noRule.decision.ungatedVerdict).toBe("approve");

    const same = runPolicy(
      { version: 1, gate: { comment: { always: true } } },
      { payload: payload("comment") },
    );
    expect(same.payload.summary.verdict).toBe("comment");
    expect(same.payload.summary.policy).toBeUndefined();

    const noPolicy = applyPolicy({
      payload: payload("approve"),
      context: baseContext,
      config: config(null),
    });
    expect(noPolicy.payload.summary.policy).toBeUndefined();
    expect(noPolicy.decision.ungatedVerdict).toBe("approve");
  });

  it("records clamp and double holds with the host verdict and clamp note", () => {
    const clamped = payload("approve");
    clamped.verifications = clamped.verifications.map((entry) => ({
      ...entry,
      status: "unknown" as const,
    }));
    const result = runPolicy(
      { version: 1, gate: { comment: { always: true } } },
      { payload: clamped },
    );
    expect(result.payload.summary.verdict).toBe("comment");
    expect(result.payload.summary.policy).toEqual({
      verdict: "comment",
      rule: "comment",
      ungatedVerdict: "comment",
      hostVerdict: "approve",
    });
    expect(
      result.payload.summary.coverage.notes.some((note) =>
        /^policy clamp: .*unverified/.test(note),
      ),
    ).toBe(true);

    const selfGate = runPolicy(
      { version: 1, gate: { comment: { always: true } } },
      { payload: payload("approve"), actor: "octocat" },
    );
    expect(selfGate.payload.summary.verdict).toBe("comment");
    expect(selfGate.payload.summary.policy).toEqual({
      verdict: "comment",
      rule: "comment",
      ungatedVerdict: "comment",
      hostVerdict: "approve",
    });
    expect(selfGate.payload.summary.coverage.notes).toEqual(
      expect.arrayContaining([
        "policy gate: comment",
        "policy clamp: self-authored review cannot approve",
      ]),
    );

    const clampOnly = runPolicy(
      { version: 1, gate: {} },
      { payload: payload("approve"), actor: "octocat" },
    );
    expect(clampOnly.payload.summary.verdict).toBe("comment");
    expect(clampOnly.payload.summary.policy).toEqual({
      verdict: "comment",
      ungatedVerdict: "comment",
      hostVerdict: "approve",
    });
    expect(clampOnly.payload.summary.coverage.notes).toContain(
      "policy clamp: self-authored review cannot approve",
    );

    const blocking = runPolicy(
      { version: 1, gate: { approve: { always: true } } },
      { payload: payload("request_changes") },
    );
    expect(blocking.payload.summary.verdict).toBe("request_changes");
    expect(blocking.payload.summary.policy).toBeUndefined();
  });

  it("formats each policy outcome label", () => {
    expect(
      formatPolicyOutcome({
        verdict: "comment",
        rule: "comment",
        ungatedVerdict: "approve",
        hostVerdict: "approve",
      }),
    ).toBe("policy gate; would have been: approve");
    expect(
      formatPolicyOutcome({
        verdict: "comment",
        ungatedVerdict: "comment",
        hostVerdict: "approve",
      }),
    ).toBe("policy clamp; would have been: approve");
    expect(
      formatPolicyOutcome({
        verdict: "comment",
        rule: "comment",
        ungatedVerdict: "comment",
        hostVerdict: "approve",
      }),
    ).toBe("policy clamp; would have been: approve");
    expect(
      formatPolicyOutcome({
        verdict: "request_changes",
        rule: "request_changes",
        ungatedVerdict: "comment",
        hostVerdict: "approve",
      }),
    ).toBe("policy gate and clamp; would have been: approve");
    expect(
      formatPolicyOutcome({
        verdict: "approve",
        rule: "approve",
        ungatedVerdict: "comment",
        hostVerdict: "comment",
      }),
    ).toBe("policy gate; would have been: comment");
  });

  it("does not compare GITHUB_ACTOR with the PR author", () => {
    const result = applyPolicy({
      payload: payload("approve"),
      context: baseContext,
      config: config(null),
      env: { GITHUB_ACTOR: baseContext.pr.author },
    });
    expect(result.payload.summary.verdict).toBe("approve");
    expect(result.decision.clamps).toEqual([]);
    expect(result.payload.summary.policy).toBeUndefined();
  });
});

describe("policy safety clamps", () => {
  const approveAll = {
    version: 1,
    gate: { approve: { always: true } },
  };

  it("cannot override confirmed blockers, unverified findings or low coverage", () => {
    const blocking = runPolicy(approveAll, { payload: payload("request_changes") });
    expect(blocking.payload.summary.verdict).toBe("request_changes");
    expect(blocking.decision.clamps.join(" ")).toContain("blocking");

    const unverified = payload("comment");
    unverified.verifications = unverified.verifications.map((entry) => ({
      ...entry,
      status: "unknown" as const,
    }));
    const unknownResult = runPolicy(approveAll, { payload: unverified });
    expect(unknownResult.payload.summary.verdict).toBe("comment");
    expect(unknownResult.decision.clamps.join(" ")).toContain("unverified");

    const lowConfidence = payload("comment");
    lowConfidence.verifications = lowConfidence.verifications.map((entry) => ({
      ...entry,
      status: "low_confidence" as const,
    }));
    const lowResult = runPolicy(approveAll, { payload: lowConfidence });
    expect(lowResult.payload.summary.verdict).toBe("comment");
    expect(lowResult.decision.clamps.join(" ")).toContain("low-confidence confirmation");

    for (const contextPatch of [
      { degraded: ["prior reviews: failed"] },
      { filesSkipped: 2 },
    ]) {
      const result = runPolicy(approveAll, {
        payload: payload("comment"),
        context: context(approveAll, contextPatch),
      });
      expect(result.payload.summary.verdict).toBe("comment");
      expect(result.decision.clamps.join(" ")).toContain("coverage");
    }

    const stageFailure = payload("comment");
    stageFailure.summary.coverage.notes = ["verification failed: finder-1:0"];
    const stageResult = runPolicy(approveAll, { payload: stageFailure });
    expect(stageResult.payload.summary.verdict).toBe("comment");
    expect(stageResult.decision.clamps.join(" ")).toContain("stage failure");
  });

  it("clamps self-authored reviews to comment unless a stricter rule applies", () => {
    const self = runPolicy(approveAll, {
      payload: payload("approve"),
      actor: "OCTOCAT",
    });
    expect(self.payload.summary.verdict).toBe("comment");
    expect(self.decision.clamps.join(" ")).toContain("self-authored");
    expect(
      self.payload.summary.coverage.notes.some((note) => note.startsWith("policy clamp:")),
    ).toBe(true);

    const other = runPolicy(approveAll, {
      payload: payload("approve"),
      actor: "review-bot",
    });
    expect(other.payload.summary.verdict).toBe("approve");
  });

  it("validates the final payload contract after a policy request_changes", () => {
    const result = runPolicy(
      { version: 1, gate: { requestChanges: { minFiles: 1 } } },
      { payload: payload("comment") },
    );
    expect(result.payload.summary.verdict).toBe("request_changes");
    expect(result.payload.summary.blockingFindingIds).toHaveLength(1);
    const finding = result.payload.findings.find(
      (entry) => entry.id === result.payload.summary.blockingFindingIds[0],
    );
    expect(finding?.criterion).toBe("policy");
    expect(result.payload.verifications.some((entry) => entry.findingId === finding?.id)).toBe(
      true,
    );
    const plan = planSubmission(result.payload, config(null));
    expect(plan.body).toContain("Policy gate: request_changes");
    expect(plan.body).toContain("repository policy gate selected request_changes");
  });
});

describe("runReview policy integration", () => {
  it("preflights policy before the engine and applies it before returning", async () => {
    let calls = 0;
    const engine = {
      name: "stub",
      async review(reviewContext: ReviewContext) {
        calls += 1;
        const base = payload("approve");
        return {
          ...base,
          pr: {
            ...base.pr,
            number: reviewContext.pr.number,
            baseSha: reviewContext.pr.baseSha,
            headSha: reviewContext.pr.headSha,
          },
        };
      },
    };
    const loaded = {
      path: path.join(repoRoot, "assay.example.json"),
      directory: repoRoot,
      workspace: repoRoot,
      config: config(),
    };

    await expect(
      runReview({
        config: loaded,
        context: context("{not valid: ["),
        engine,
        env: {},
      }),
    ).rejects.toMatchObject({ code: "POLICY_INVALID" });
    expect(calls).toBe(0);

    const result = await runReview({
      config: loaded,
      context: context({ version: 1, gate: { comment: { always: true } } }),
      engine,
      env: {},
    });
    expect(calls).toBe(1);
    expect(result.payload.summary.verdict).toBe("comment");
    expect(result.policy.matchedRule).toBe("comment");
    expect(result.policy.finalVerdict).toBe("comment");
    expect(result.payload.summary.policy).toEqual({
      verdict: "comment",
      rule: "comment",
      ungatedVerdict: "approve",
      hostVerdict: "approve",
    });
  });

  it("applies the self-authored clamp only for the explicit submitting actor", async () => {
    const engine = {
      name: "stub",
      async review(reviewContext: ReviewContext) {
        const base = payload("approve");
        return {
          ...base,
          pr: {
            ...base.pr,
            number: reviewContext.pr.number,
            baseSha: reviewContext.pr.baseSha,
            headSha: reviewContext.pr.headSha,
          },
        };
      },
    };
    const loaded = {
      path: path.join(repoRoot, "assay.example.json"),
      directory: repoRoot,
      workspace: repoRoot,
      config: config(),
    };
    const gate = context({ version: 1, gate: { comment: { always: true } } });

    const self = await runReview({
      config: loaded,
      context: gate,
      engine,
      env: { GITHUB_ACTOR: "someone-else" },
      actor: "OCTOCAT",
    });
    expect(self.payload.summary.verdict).toBe("comment");
    expect(self.payload.summary.policy).toEqual({
      verdict: "comment",
      rule: "comment",
      ungatedVerdict: "comment",
      hostVerdict: "approve",
    });
    expect(self.payload.summary.coverage.notes).toEqual(
      expect.arrayContaining([
        "policy gate: comment",
        "policy clamp: self-authored review cannot approve",
      ]),
    );

    const other = await runReview({
      config: loaded,
      context: gate,
      engine,
      env: { GITHUB_ACTOR: "octocat" },
      actor: "review-bot",
    });
    expect(other.payload.summary.verdict).toBe("comment");
    expect(other.payload.summary.policy).toEqual({
      verdict: "comment",
      rule: "comment",
      ungatedVerdict: "approve",
      hostVerdict: "approve",
    });
  });
});

describe("annotations and exit codes", () => {
  it("maps verdicts to distinct exit codes", () => {
    expect(verdictExitCode("approve")).toBe(0);
    expect(verdictExitCode("comment")).toBe(10);
    expect(verdictExitCode("request_changes")).toBe(20);
  });

  it("emits GitHub annotations for the verdict and anchored findings", () => {
    const requestChanges = payload("request_changes");
    const lines = formatAnnotations(requestChanges);
    expect(lines[0]).toMatch(/^::error title=Assay review \(request_changes\)::/);
    expect(lines.some((line) => line.startsWith("::error file=src/fetch.ts,line=24,"))).toBe(
      true,
    );

    const comment = formatAnnotations(payload("comment"));
    expect(comment[0]).toMatch(/^::warning title=Assay review \(comment\)::/);
    const approve = formatAnnotations(payload("approve"));
    expect(approve[0]).toMatch(/^::notice title=Assay review \(approve\)::/);

    for (const excludedStatus of ["refuted", "low_confidence"] as const) {
      const mixed = payload("request_changes");
      const excluded = mixed.findings[1]!;
      excluded.anchor = { path: "src/fetch.ts", startLine: 40, side: "RIGHT" };
      mixed.verifications[1]!.status = excludedStatus;
      const filtered = formatAnnotations(mixed);
      expect(filtered[0]).toContain("(1 confirmed finding(s))");
      expect(filtered.some((line) => line.includes(excluded.title))).toBe(false);
    }
  });
});
