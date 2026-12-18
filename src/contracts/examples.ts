import {
  findingId,
  REVIEW_CONTRACT_VERSION,
  type FindingDraft,
  type ReviewPayload,
} from "./review.js";

const anchored = {
  criterion: "correctness",
  title: "Retry loop can exceed the configured deadline",
  anchor: { path: "src/fetch.ts", startLine: 24, endLine: 27, side: "RIGHT" as const },
};

const unanchored = {
  criterion: "tests",
  title: "No test covers cancelled retries",
  anchor: null,
};

/** A schema-valid finding draft used by parser tests and prompt fixtures. */
export const FINDING_DRAFT_EXAMPLE = {
  criterion: "correctness",
  severity: "major",
  title: "Retry loop can exceed the configured deadline",
  body: "The loop checks the per-attempt timeout but not the overall deadline, so slow responses can run past `timeoutMs`.",
  confidence: 0.86,
  anchor: { path: "src/fetch.ts", startLine: 24, endLine: 27, side: "RIGHT" },
  evidence: [
    {
      kind: "code",
      detail: "The loop compares `attempt < retries` but never reads `deadline`.",
      path: "src/fetch.ts",
      line: 24,
    },
  ],
  suggestion: {
    path: "src/fetch.ts",
    startLine: 24,
    endLine: 27,
    replacement:
      "for (let attempt = 0; attempt < retries; attempt += 1) {\n  if (Date.now() >= deadline) break;\n  // ...\n}",
    rationale: "Check the deadline at the top of each retry.",
  },
} satisfies FindingDraft;

/** A schema-valid payload used by parser tests and prompt fixtures. */
export const REVIEW_PAYLOAD_EXAMPLE = {
  contractVersion: REVIEW_CONTRACT_VERSION,
  pr: {
    number: 42,
    title: "Add retry budget to fetch helper",
    author: "octocat",
    baseSha: "1111111111111111111111111111111111111111",
    headSha: "2222222222222222222222222222222222222222",
    url: "https://github.com/example/example/pull/42",
  },
  findings: [
    {
      id: findingId(anchored),
      criterion: "correctness",
      severity: "major",
      title: "Retry loop can exceed the configured deadline",
      body:
        "The loop checks the per-attempt timeout but not the overall deadline, so a slow sequence of responses can run past `timeoutMs`.",
      confidence: 0.86,
      anchor: { path: "src/fetch.ts", startLine: 24, endLine: 27, side: "RIGHT" },
      evidence: [
        {
          kind: "code",
          detail: "The loop compares `attempt < retries` but never reads `deadline`.",
          path: "src/fetch.ts",
          line: 24,
        },
      ],
      suggestion: {
        path: "src/fetch.ts",
        startLine: 24,
        endLine: 27,
        replacement:
          "for (let attempt = 0; attempt < retries; attempt += 1) {\n  if (Date.now() >= deadline) break;\n  // ...\n}",
        rationale: "Check the deadline at the top of each retry.",
      },
      sources: [{ finder: 1, findingId: findingId(anchored) }],
    },
    {
      id: findingId(unanchored),
      criterion: "tests",
      severity: "minor",
      title: "No test covers cancelled retries",
      body:
        "Cancellation is exercised for the first attempt only; a retry that observes the abort signal is untested.",
      confidence: 0.62,
      anchor: null,
      evidence: [
        {
          kind: "test",
          detail: "The fixture suite aborts before the first attempt starts.",
          path: "src/fetch.test.ts",
        },
      ],
      suggestion: null,
      sources: [{ finder: 2, findingId: findingId(unanchored) }],
    },
  ],
  verifications: [
    {
      findingId: findingId(anchored),
      status: "confirmed",
      reason:
        "The loop never recomputes the deadline, so retries can exceed the configured budget.",
      evidence: [
        {
          kind: "diff",
          detail: "The added loop has no deadline check.",
          path: "src/fetch.ts",
        },
      ],
      verifiedBy: "verifier-a",
    },
    {
      findingId: findingId(unanchored),
      status: "refuted",
      reason:
        "The existing cancellation test does reach a retry; the fixture name is misleading but the coverage exists.",
      evidence: [
        {
          kind: "test",
          detail: "`cancels during backoff` aborts after the first retry is scheduled.",
          path: "src/fetch.test.ts",
        },
      ],
      verifiedBy: "verifier-b",
    },
  ],
  summary: {
    verdict: "request_changes",
    overview:
      "One confirmed major finding: the retry loop can outlive the configured deadline.",
    blockingFindingIds: [findingId(anchored)],
    coverage: {
      finders: 2,
      filesReviewed: 2,
      filesSkipped: 0,
      notes: ["fixture example"],
    },
    residualRisks: ["Unanchored findings are not posted as inline comments."],
  },
} satisfies ReviewPayload;
