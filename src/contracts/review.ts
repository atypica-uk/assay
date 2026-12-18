import { createHash } from "node:crypto";
import { z } from "zod";
import { AssayError } from "../errors.js";
import { formatIssues } from "../zodError.js";

/** The review payload contract version carried by every payload. */
export const REVIEW_CONTRACT_VERSION = 1 as const;

const findingIdPattern = /^F-[0-9a-f]{12}$/;
const shaPattern = /^[0-9a-f]{40}$/;

const relativePosixPath = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => !value.startsWith("/"), "must be a repository-relative path")
  .refine(
    (value) => !value.split("/").includes("..") && !value.includes("\\"),
    "must not contain traversal or backslashes",
  );

/** Finding severity values, from blocking to cosmetic. */
export const findingSeverities = ["blocker", "major", "minor", "nit"] as const;
export type FindingSeverity = (typeof findingSeverities)[number];

/** A bounded piece of evidence supporting a finding or verdict. */
export const evidenceSchema = z.strictObject({
  kind: z.enum(["code", "diff", "history", "test", "policy", "docs"]),
  detail: z.string().min(1).max(4_000),
  path: relativePosixPath.optional(),
  line: z.number().int().positive().optional(),
});

/** A repository-relative line anchor on one side of the diff. */
export const anchorSchema = z
  .strictObject({
    path: relativePosixPath,
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive().optional(),
    side: z.enum(["RIGHT", "LEFT"]).default("RIGHT"),
  })
  .refine(
    (anchor) => anchor.endLine === undefined || anchor.endLine >= anchor.startLine,
    { message: "endLine must be greater than or equal to startLine", path: ["endLine"] },
  );

/** A replacement patch with its rationale. */
export const suggestionSchema = z
  .strictObject({
    path: relativePosixPath,
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive().optional(),
    replacement: z.string().max(20_000),
    rationale: z.string().min(1).max(2_000),
  })
  .refine(
    (suggestion) =>
      suggestion.endLine === undefined || suggestion.endLine >= suggestion.startLine,
    { message: "endLine must be greater than or equal to startLine", path: ["endLine"] },
  );

const findingBaseSchema = z.strictObject({
  criterion: z.string().min(1).max(100),
  severity: z.enum(findingSeverities),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(20_000),
  confidence: z.number().min(0).max(1),
  anchor: anchorSchema.nullable(),
  evidence: z.array(evidenceSchema).max(32).default([]),
  suggestion: suggestionSchema.nullable().optional(),
});

function refineFinding(
  finding: { anchor: Anchor | null; suggestion?: Suggestion | null },
  context: z.RefinementCtx,
): void {
  if (
    finding.suggestion &&
    finding.anchor &&
    finding.suggestion.path !== finding.anchor.path
  ) {
    context.addIssue({
      code: "custom",
      message: "suggestion path must match the finding anchor path",
      path: ["suggestion", "path"],
    });
  }
}

/** A finder's finding before the host assigns an id and verification. */
export const findingDraftSchema = findingBaseSchema.superRefine(refineFinding);

/** One original finder candidate merged into a review finding. */
export const findingSourceSchema = z.strictObject({
  finder: z.number().int().min(1).max(32),
  findingId: z.string().regex(findingIdPattern, "must look like F-<12 hex characters>"),
});

/** One review finding, anchored or explicitly unanchored. */
export const findingSchema = findingBaseSchema
  .extend({
    id: z.string().regex(findingIdPattern, "must look like F-<12 hex characters>"),
    sources: z.array(findingSourceSchema).min(1).max(800).optional(),
  })
  .superRefine(refineFinding);

/** Independent verification outcomes. */
export const verificationStatuses = ["confirmed", "refuted", "unknown", "low_confidence"] as const;
export type VerificationStatus = (typeof verificationStatuses)[number];

/** The verdict for one finding. */
export const verificationSchema = z.strictObject({
  findingId: z.string().regex(findingIdPattern),
  status: z.enum(verificationStatuses),
  reason: z.string().min(1).max(4_000),
  evidence: z.array(evidenceSchema).max(16).default([]),
  confidence: z.number().min(0).max(1).optional(),
  verifiedBy: z.string().min(1).max(200).optional(),
});

/** Overall review verdicts. */
export const reviewVerdicts = ["approve", "comment", "request_changes"] as const;
export type ReviewVerdict = (typeof reviewVerdicts)[number];

/** The model-authored part of a summary; the host owns the verdict and coverage. */
export const summaryDraftSchema = z.strictObject({
  overview: z.string().min(1).max(4_000),
  residualRisks: z.array(z.string().min(1).max(500)).max(20).default([]),
});
export type SummaryDraft = z.infer<typeof summaryDraftSchema>;

const uniqueStrings = (values: readonly string[]): boolean =>
  new Set(values).size === values.length;

/** The policy outcome recorded when a gate rule or safety clamp changes the verdict. */
export const policyGateOutcomeSchema = z.strictObject({
  verdict: z.enum(reviewVerdicts),
  rule: z.enum(reviewVerdicts).optional(),
  ungatedVerdict: z.enum(reviewVerdicts),
  hostVerdict: z.enum(reviewVerdicts),
});

/** One policy outcome recorded on the summary. */
export type PolicyGateOutcome = z.infer<typeof policyGateOutcomeSchema>;

/** The human-facing summary and coverage record. */
export const summarySchema = z.strictObject({
  verdict: z.enum(reviewVerdicts),
  policy: policyGateOutcomeSchema.optional(),
  overview: z.string().min(1).max(4_000),
  blockingFindingIds: z
    .array(z.string().regex(findingIdPattern))
    .max(200)
    .refine(uniqueStrings, "must not contain duplicate findings"),
  coverage: z.strictObject({
    finders: z.number().int().min(0).max(32),
    filesReviewed: z.number().int().min(0).max(10_000),
    filesSkipped: z.number().int().min(0).max(10_000),
    notes: z.array(z.string().min(1).max(500)).max(20).default([]),
  }),
  residualRisks: z.array(z.string().min(1).max(500)).max(20).default([]),
});

/** The PR identity a payload applies to. */
export const pullRequestRefSchema = z.strictObject({
  number: z.number().int().positive(),
  title: z.string().min(1).max(500),
  author: z.string().min(1).max(200),
  baseSha: z.string().regex(shaPattern, "must be a 40-character commit SHA"),
  headSha: z.string().regex(shaPattern, "must be a 40-character commit SHA"),
  url: z.url().optional(),
});

/** The strict, fail-closed machine-readable review payload. */
/** How a prior review thread was reconciled against the new review. */
export const reconciliationOutcomeSchema = z.strictObject({
  threadIndex: z.number().int().min(0),
  findingId: z.string().regex(findingIdPattern).nullable(),
  path: relativePosixPath.optional(),
  line: z.number().int().positive().optional(),
  status: z.enum(["fixed", "rebutted", "unresolved", "duplicate"]),
  action: z.enum(["reply", "reply_resolve", "resolve", "keep"]),
  reason: z.string().min(1).max(1_000),
  reply: z.string().min(1).max(4_000).optional(),
});

export const reconciliationSchema = z.strictObject({
  outcomes: z.array(reconciliationOutcomeSchema).max(100).default([]),
});

/** One reconciliation outcome. */
export type ReconciliationOutcome = z.infer<typeof reconciliationOutcomeSchema>;

export const reviewPayloadSchema = z
  .strictObject({
    contractVersion: z.literal(REVIEW_CONTRACT_VERSION),
    pr: pullRequestRefSchema,
    findings: z.array(findingSchema).max(200).default([]),
    verifications: z.array(verificationSchema).max(200).default([]),
    summary: summarySchema,
    reconciliation: reconciliationSchema.optional(),
  })
  .superRefine((payload, context) => {
    const findingIds = payload.findings.map((finding) => finding.id);
    if (!uniqueStrings(findingIds)) {
      context.addIssue({
        code: "custom",
        message: "finding ids must be unique",
        path: ["findings"],
      });
    }
    const verificationIds = payload.verifications.map((entry) => entry.findingId);
    if (!uniqueStrings(verificationIds)) {
      context.addIssue({
        code: "custom",
        message: "each finding must have at most one verification",
        path: ["verifications"],
      });
    }

    const known = new Set(findingIds);
    for (const entry of payload.verifications) {
      if (!known.has(entry.findingId)) {
        context.addIssue({
          code: "custom",
          message: `verification refers to unknown finding ${entry.findingId}`,
          path: ["verifications"],
        });
      }
    }
    const verified = new Set(verificationIds);
    for (const id of findingIds) {
      if (!verified.has(id)) {
        context.addIssue({
          code: "custom",
          message: `finding ${id} has no verification verdict`,
          path: ["verifications"],
        });
      }
    }

    const byId = new Map(payload.findings.map((finding) => [finding.id, finding]));
    const verdictById = new Map(
      payload.verifications.map((entry) => [entry.findingId, entry.status]),
    );
    for (const id of payload.summary.blockingFindingIds) {
      if (!known.has(id)) {
        context.addIssue({
          code: "custom",
          message: `blocking finding ${id} does not exist`,
          path: ["summary", "blockingFindingIds"],
        });
        continue;
      }
      if (verdictById.get(id) !== "confirmed") {
        context.addIssue({
          code: "custom",
          message: `blocking finding ${id} must be confirmed`,
          path: ["summary", "blockingFindingIds"],
        });
      }
    }

    if (payload.summary.policy !== undefined) {
      const policy = payload.summary.policy;
      if (policy.verdict !== payload.summary.verdict) {
        context.addIssue({
          code: "custom",
          message: "summary.policy.verdict must match summary.verdict",
          path: ["summary", "policy", "verdict"],
        });
      }
      if (policy.hostVerdict === policy.verdict) {
        context.addIssue({
          code: "custom",
          message: "summary.policy.hostVerdict must differ from summary.policy.verdict",
          path: ["summary", "policy", "hostVerdict"],
        });
      }
      const rank: Record<ReviewVerdict, number> = { approve: 0, comment: 1, request_changes: 2 };
      if (rank[policy.ungatedVerdict] < rank[policy.hostVerdict]) {
        context.addIssue({
          code: "custom",
          message: "summary.policy.ungatedVerdict cannot be weaker than summary.policy.hostVerdict",
          path: ["summary", "policy", "ungatedVerdict"],
        });
      }
      if (policy.rule === undefined && policy.ungatedVerdict !== policy.verdict) {
        context.addIssue({
          code: "custom",
          message: "summary.policy.ungatedVerdict must match summary.policy.verdict when no rule matched",
          path: ["summary", "policy", "ungatedVerdict"],
        });
      }
    }

    const hasBlocking = payload.summary.blockingFindingIds.length > 0;
    if (payload.summary.verdict === "approve" && hasBlocking) {
      context.addIssue({
        code: "custom",
        message: "an approve verdict cannot carry blocking findings",
        path: ["summary", "verdict"],
      });
    }
    if (payload.summary.verdict === "request_changes" && !hasBlocking) {
      context.addIssue({
        code: "custom",
        message: "a request_changes verdict requires at least one blocking finding",
        path: ["summary", "verdict"],
      });
    }
    if (
      payload.summary.verdict === "approve" &&
      payload.findings.some((finding) => finding.severity === "blocker")
    ) {
      context.addIssue({
        code: "custom",
        message: "an approve verdict cannot include a blocker finding",
        path: ["summary", "verdict"],
      });
    }
    for (const id of payload.summary.blockingFindingIds) {
      if (byId.get(id)?.severity === "nit") {
        context.addIssue({
          code: "custom",
          message: `blocking finding ${id} cannot be a nit`,
          path: ["summary", "blockingFindingIds"],
        });
      }
    }
  });

/** One evidence item. */
export type Evidence = z.infer<typeof evidenceSchema>;
/** A finding anchor. */
export type Anchor = z.infer<typeof anchorSchema>;
/** A suggested replacement. */
export type Suggestion = z.infer<typeof suggestionSchema>;
/** One review finding. */
/** A finder draft before normalization. */
export type FindingDraft = z.infer<typeof findingDraftSchema>;
/** One original finder candidate merged into a finding. */
export type FindingSource = z.infer<typeof findingSourceSchema>;

/** One review finding. */
export type Finding = z.infer<typeof findingSchema>;
/** One finding verdict. */
export type Verification = z.infer<typeof verificationSchema>;
/** The review summary. */
export type ReviewSummary = z.infer<typeof summarySchema>;
/** The reviewed pull request. */
export type PullRequestRef = z.infer<typeof pullRequestRefSchema>;
/** A complete, validated review payload. */
export type ReviewPayload = z.infer<typeof reviewPayloadSchema>;

/** Computes the stable finding id used by dedupe, verification and submission. */
export function findingId(
  finding: Pick<Finding, "criterion" | "title" | "anchor">,
): string {
  const anchor = finding.anchor;
  const location = anchor === null ? "<unanchored>" : `${anchor.path}:${anchor.startLine}`;
  const digest = createHash("sha256")
    .update(`${location}\n${finding.criterion}\n${finding.title}`)
    .digest("hex")
    .slice(0, 12);
  return `F-${digest}`;
}

/** Splits findings into anchored and unanchored sets without dropping either. */
export function partitionFindings(findings: readonly Finding[]): {
  anchored: Finding[];
  unanchored: Finding[];
} {
  const anchored: Finding[] = [];
  const unanchored: Finding[] = [];
  for (const finding of findings) {
    if (finding.anchor === null) unanchored.push(finding);
    else anchored.push(finding);
  }
  return { anchored, unanchored };
}

/** Parses and validates a review payload, failing closed on any contract error. */
export function parseReviewPayload(input: unknown): ReviewPayload {
  const parsed = reviewPayloadSchema.safeParse(input);
  if (!parsed.success) {
    throw new AssayError({
      code: "CONTRACT_INVALID",
      message: `Review payload is invalid\n${formatIssues(parsed.error)
        .map((line) => `  ${line}`)
        .join("\n")}`,
      details: formatIssues(parsed.error),
    });
  }
  return parsed.data;
}
