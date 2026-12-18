import { describe, expect, it } from "vitest";
import { REVIEW_PAYLOAD_EXAMPLE } from "../src/contracts/examples.js";
import {
  findingDraftSchema,
  findingId,
  parseReviewPayload,
  partitionFindings,
  reviewPayloadSchema,
  summaryDraftSchema,
  type ReviewPayload,
} from "../src/contracts/review.js";
import { AssayError } from "../src/errors.js";

function payload(): ReviewPayload {
  return structuredClone(REVIEW_PAYLOAD_EXAMPLE) as ReviewPayload;
}

function invalid(input: unknown, pattern?: RegExp): AssayError {
  try {
    parseReviewPayload(input);
  } catch (error) {
    expect(error).toBeInstanceOf(AssayError);
    expect((error as AssayError).code).toBe("CONTRACT_INVALID");
    if (pattern) expect((error as AssayError).message).toMatch(pattern);
    return error as AssayError;
  }
  throw new Error("expected the payload to be rejected");
}

describe("review contract", () => {
  it("accepts the exported example", () => {
    const parsed = parseReviewPayload(structuredClone(REVIEW_PAYLOAD_EXAMPLE));
    expect(parsed.contractVersion).toBe(1);
    expect(parsed.findings).toHaveLength(2);
    expect(reviewPayloadSchema.safeParse(parsed).success).toBe(true);
  });

  it("accepts optional finder sources and rejects malformed attribution", () => {
    const source = payload();
    source.findings[0]!.sources = [
      { finder: 1, findingId: source.findings[0]!.id },
      { finder: 2, findingId: "F-000000000000" },
    ];
    expect(parseReviewPayload(source).findings[0]!.sources).toHaveLength(2);

    const empty = payload();
    empty.findings[0]!.sources = [];
    invalid(empty);

    const badFinder = payload();
    badFinder.findings[0]!.sources = [{ finder: 0, findingId: badFinder.findings[0]!.id }];
    invalid(badFinder);

    const badId = payload();
    badId.findings[0]!.sources = [{ finder: 1, findingId: "not-an-id" }];
    invalid(badId);

    const highFinder = payload();
    highFinder.findings[0]!.sources = [
      { finder: 33, findingId: highFinder.findings[0]!.id },
    ];
    invalid(highFinder);

    const extraKey = payload();
    (extraKey.findings[0]!.sources as unknown as Array<Record<string, unknown>>) = [
      { finder: 1, findingId: extraKey.findings[0]!.id, extra: true },
    ];
    invalid(extraKey);

    const tooMany = payload();
    tooMany.findings[0]!.sources = Array.from({ length: 801 }, () => ({
      finder: 1,
      findingId: tooMany.findings[0]!.id,
    }));
    expect(tooMany.findings[0]!.sources).toHaveLength(801);
    invalid(tooMany);
  });

  it("rejects unknown fields anywhere", () => {
    invalid({ ...payload(), extra: true });
    const withExtraFinding = payload();
    (withExtraFinding.findings[0] as unknown as Record<string, unknown>).extra = true;
    invalid(withExtraFinding);
  });

  it("requires a unique verification for every finding", () => {
    const missing = payload();
    missing.verifications.pop();
    invalid(missing, /no verification verdict/);

    const duplicate = payload();
    duplicate.findings[1]!.id = duplicate.findings[0]!.id;
    duplicate.verifications[1]!.findingId = duplicate.verifications[0]!.findingId;
    invalid(duplicate, /unique/);

    const unknown = payload();
    unknown.verifications[0]!.findingId = "F-000000000000";
    invalid(unknown, /unknown finding/);
  });

  it("only allows confirmed findings to block and keeps verdicts consistent", () => {
    const refutedBlock = payload();
    refutedBlock.summary.blockingFindingIds = [refutedBlock.findings[1]!.id];
    invalid(refutedBlock, /must be confirmed/);

    const approve = payload();
    approve.summary.verdict = "approve";
    invalid(approve, /cannot carry blocking/);

    const noBlock = payload();
    noBlock.summary.verdict = "request_changes";
    noBlock.summary.blockingFindingIds = [];
    invalid(noBlock, /requires at least one blocking/);

    const unknownBlock = payload();
    unknownBlock.verifications[0]!.status = "unknown";
    invalid(unknownBlock, /must be confirmed/);
  });

  it("rejects bad anchors, suggestions and enum values", () => {
    const traversal = payload();
    traversal.findings[0]!.anchor!.path = "../etc/passwd";
    invalid(traversal, /relative path|traversal/);

    const suggestion = payload();
    suggestion.findings[0]!.suggestion!.path = "src/other.ts";
    invalid(suggestion, /suggestion path/);

    const status = payload();
    (status.verifications[0] as unknown as Record<string, unknown>).status = "maybe";
    invalid(status);

    const sha = payload();
    sha.pr.headSha = "abc";
    invalid(sha, /40-character/);

    const badSuggestion = payload();
    badSuggestion.findings[0]!.suggestion = {
      path: "src/fetch.ts",
      startLine: 24,
      endLine: 20,
      replacement: "x",
      rationale: "bad range",
    };
    invalid(badSuggestion, /endLine/);
  });

  it("accepts a policy outcome only when it changes the verdict", () => {
    const valid = payload();
    valid.summary.verdict = "comment";
    valid.summary.blockingFindingIds = [];
    valid.summary.policy = {
      verdict: "comment",
      rule: "comment",
      ungatedVerdict: "approve",
      hostVerdict: "approve",
    };
    expect(parseReviewPayload(valid).summary.policy).toEqual(valid.summary.policy);

    const clampOnly = payload();
    clampOnly.summary.verdict = "comment";
    clampOnly.summary.blockingFindingIds = [];
    clampOnly.summary.policy = {
      verdict: "comment",
      ungatedVerdict: "comment",
      hostVerdict: "approve",
    };
    expect(parseReviewPayload(clampOnly).summary.policy).toEqual(clampOnly.summary.policy);

    const mismatched = payload();
    mismatched.summary.policy = {
      verdict: "approve",
      rule: "approve",
      ungatedVerdict: "comment",
      hostVerdict: "comment",
    };
    invalid(mismatched, /summary\.policy\.verdict/);

    const unchanged = payload();
    unchanged.summary.policy = {
      verdict: "request_changes",
      rule: "request_changes",
      ungatedVerdict: "request_changes",
      hostVerdict: "request_changes",
    };
    invalid(unchanged, /hostVerdict/);

    const missingHost = payload();
    missingHost.summary.verdict = "comment";
    missingHost.summary.blockingFindingIds = [];
    (missingHost.summary as Record<string, unknown>).policy = {
      verdict: "comment",
      rule: "comment",
      ungatedVerdict: "approve",
    };
    invalid(missingHost);

    const weakenedHost = payload();
    weakenedHost.summary.verdict = "comment";
    weakenedHost.summary.blockingFindingIds = [];
    weakenedHost.summary.policy = {
      verdict: "comment",
      ungatedVerdict: "approve",
      hostVerdict: "comment",
    };
    invalid(weakenedHost, /hostVerdict|ungatedVerdict/);

    const noRuleMismatch = payload();
    noRuleMismatch.summary.verdict = "comment";
    noRuleMismatch.summary.blockingFindingIds = [];
    noRuleMismatch.summary.policy = {
      verdict: "comment",
      ungatedVerdict: "approve",
      hostVerdict: "approve",
    };
    invalid(noRuleMismatch, /ungatedVerdict/);

    const extraField = payload();
    extraField.summary.verdict = "comment";
    extraField.summary.blockingFindingIds = [];
    (extraField.summary as Record<string, unknown>).policy = {
      verdict: "comment",
      rule: "comment",
      ungatedVerdict: "approve",
      hostVerdict: "approve",
      extra: true,
    };
    invalid(extraField);
  });

  it("accepts reconciliation outcomes and rejects invalid ones", () => {
    const withOutcome = payload();
    withOutcome.reconciliation = {
      outcomes: [
        {
          threadIndex: 0,
          findingId: null,
          path: "src/fetch.ts",
          line: 24,
          status: "fixed",
          action: "reply_resolve",
          reason: "no matching finding",
          reply: "Resolved: no matching finding was reproduced in the latest review.",
        },
      ],
    };
    expect(parseReviewPayload(withOutcome).reconciliation?.outcomes).toHaveLength(1);

    const bad = payload();
    bad.reconciliation = {
      outcomes: [
        {
          threadIndex: 0,
          findingId: null,
          status: "fixed",
          action: "delete" as never,
          reason: "bad action",
        },
      ],
    };
    invalid(bad);
  });

  it("accepts low_confidence verifications but never allows them to block", () => {
    const source = payload();
    source.verifications[0]!.status = "low_confidence";
    source.summary.blockingFindingIds = [];
    source.summary.verdict = "comment";
    expect(parseReviewPayload(source).verifications[0]!.status).toBe("low_confidence");

    source.summary.blockingFindingIds = [source.findings[0]!.id];
    invalid(source, /must be confirmed/);
  });

  it("classifies unanchored findings without dropping them", () => {
    const { anchored, unanchored } = partitionFindings(payload().findings);
    expect(anchored).toHaveLength(1);
    expect(unanchored).toHaveLength(1);
    expect(unanchored[0]!.anchor).toBeNull();
  });

  it("accepts finder drafts without ids and rejects summary extras", () => {
    const draft = {
      criterion: "correctness",
      severity: "minor",
      title: "Draft",
      body: "Body",
      confidence: 0.5,
      anchor: null,
    };
    expect(findingDraftSchema.safeParse(draft).success).toBe(true);
    expect(findingDraftSchema.safeParse({ ...draft, id: "F-000000000000" }).success).toBe(
      false,
    );
    expect(summaryDraftSchema.safeParse({ overview: "ok" }).success).toBe(true);
    expect(
      summaryDraftSchema.safeParse({ overview: "ok", verdict: "approve" }).success,
    ).toBe(false);
  });

  it("derives stable finding ids from location, criterion and title", () => {
    const base = {
      criterion: "correctness",
      title: "Example",
      anchor: { path: "src/a.ts", startLine: 4, side: "RIGHT" as const },
    };
    expect(findingId(base)).toBe(findingId({ ...base }));
    expect(findingId(base)).not.toBe(
      findingId({ ...base, anchor: { ...base.anchor, startLine: 5 } }),
    );
    expect(findingId(base)).toMatch(/^F-[0-9a-f]{12}$/);
    expect(findingId({ ...base, anchor: null })).not.toBe(findingId(base));
  });
});
