import { z } from "zod";
import type { AssayConfig } from "../../config/config.js";
import {
  findingDraftSchema,
  findingId,
  REVIEW_CONTRACT_VERSION,
  type Finding,
  type FindingDraft,
  type FindingSeverity,
  type ReviewPayload,
  type ReviewVerdict,
  type SummaryDraft,
  type Verification,
  type VerificationStatus,
} from "../../contracts/review.js";
import type { ReviewContext } from "../../context/context.js";
import { AssayError } from "../../errors.js";
import type { SummaryInput } from "./prompts.js";

/** The artifacts a finder produced, plus its verifier aggregate when it ran. */
export interface FinderResult {
  id: string;
  drafts: unknown;
  verified?: unknown;
}

export interface CompileOptions {
  finderFailures?: readonly string[];
  verifierFailures?: readonly string[];
}

export interface CompiledReview {
  findings: Finding[];
  verifications: Verification[];
  blockingFindingIds: string[];
  verdict: ReviewVerdict;
  counts: {
    finders: number;
    filesReviewed: number;
    filesSkipped: number;
    confirmed: number;
    refuted: number;
    unknown: number;
    blocking: number;
  };
  notes: string[];
  residualRisks: string[];
  dropped: number;
}

const severityRank: Record<FindingSeverity, number> = {
  nit: 0,
  minor: 1,
  major: 2,
  blocker: 3,
};

const verifyAggregateSchema = z.looseObject({
  results: z
    .array(
      z.looseObject({
        finding: z.string(),
        verdict: z.enum(["confirmed", "refuted"]),
        reason: z.string(),
      }),
    )
    .optional(),
});

function reviewError(message: string, cause?: unknown): never {
  throw new AssayError({ code: "REVIEW_FAILED", message, cause });
}

function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function groupKey(draft: FindingDraft): string {
  const location =
    draft.anchor === null ? "unanchored" : `${draft.anchor.path}:${draft.anchor.startLine}`;
  return `${location}|${normalizeTitle(draft.title)}`;
}

function mergeDraft(left: FindingDraft, right: FindingDraft): FindingDraft {
  const evidence = [...left.evidence];
  const seen = new Set(evidence.map((entry) => JSON.stringify(entry)));
  for (const entry of right.evidence) {
    const key = JSON.stringify(entry);
    if (!seen.has(key)) {
      seen.add(key);
      evidence.push(entry);
    }
  }
  return {
    criterion: left.criterion,
    severity:
      severityRank[right.severity] > severityRank[left.severity] ? right.severity : left.severity,
    title: left.title,
    body: right.body.length > left.body.length ? right.body : left.body,
    confidence: Math.max(left.confidence, right.confidence),
    anchor: left.anchor,
    evidence,
    ...(left.suggestion ?? right.suggestion
      ? { suggestion: left.suggestion ?? right.suggestion! }
      : {}),
  };
}

interface UnionEntry {
  draft: FindingDraft;
  status: VerificationStatus;
  reason: string;
}

function mergeVerdict(entries: readonly UnionEntry[]): {
  status: VerificationStatus;
  reason: string;
} {
  const statuses = new Set(entries.map((entry) => entry.status));
  const reasons = Array.from(
    new Set(entries.map((entry) => entry.reason.trim()).filter((reason) => reason.length > 0)),
  );
  let status: VerificationStatus;
  if (statuses.has("confirmed") && statuses.has("refuted")) {
    status = "unknown";
    reasons.unshift("Verifiers disagreed");
  } else if (statuses.has("confirmed")) {
    status = "confirmed";
  } else if (statuses.has("refuted")) {
    status = "refuted";
  } else {
    status = "unknown";
  }
  const reason =
    reasons.join("; ") ||
    (status === "unknown"
      ? "No verifier completed for this finding."
      : "Verified by the review workflow.");
  return { status, reason: reason.slice(0, 4_000) };
}

function verdictFor(entries: readonly { finding: Finding; status: VerificationStatus }[]): ReviewVerdict {
  if (
    entries.some(
      (entry) =>
        entry.status === "confirmed" &&
        (entry.finding.severity === "blocker" || entry.finding.severity === "major"),
    )
  ) {
    return "request_changes";
  }
  if (entries.some((entry) => entry.status === "unknown")) return "comment";
  if (entries.some((entry) => entry.finding.severity === "blocker")) return "comment";
  if (entries.some((entry) => entry.status === "confirmed")) return "comment";
  return "approve";
}

/** Normalizes, verifies and dedupes finder output into a bounded review. */
export function compileFindings(
  context: ReviewContext,
  config: AssayConfig,
  finders: readonly FinderResult[],
  options: CompileOptions = {},
): CompiledReview {
  const completed = finders.filter((finder) => finder.drafts !== undefined);
  if (completed.length === 0) {
    reviewError("No finder completed; refusing to produce a review");
  }

  const groups = new Map<string, { draft: FindingDraft; entries: UnionEntry[] }>();
  for (const finder of completed) {
    const drafts = z.array(findingDraftSchema).max(200).safeParse(finder.drafts);
    if (!drafts.success) {
      reviewError(`Finder "${finder.id}" produced invalid findings`);
    }
    const verified = verifyAggregateSchema.safeParse(finder.verified);
    const results = verified.success ? (verified.data.results ?? []) : [];
    const aligned = results.length === drafts.data.length;
    for (const [index, draft] of drafts.data.entries()) {
      const match = aligned
        ? results[index]
        : results.find((entry) => entry.finding === JSON.stringify(draft));
      const status: VerificationStatus = match?.verdict ?? "unknown";
      const reason = match?.reason ?? "No verifier completed for this finder.";
      const key = groupKey(draft);
      const group = groups.get(key);
      if (group === undefined) {
        groups.set(key, { draft, entries: [{ draft, status, reason }] });
      } else {
        group.draft = mergeDraft(group.draft, draft);
        group.entries.push({ draft, status, reason });
      }
    }
  }

  const entries = Array.from(groups.values()).map((group) => {
    const verdict = mergeVerdict(group.entries);
    const finding: Finding = {
      id: findingId(group.draft),
      ...group.draft,
      evidence: group.draft.evidence,
      ...(group.draft.suggestion === undefined ? {} : { suggestion: group.draft.suggestion }),
    };
    const verification: Verification = {
      findingId: finding.id,
      status: verdict.status,
      reason: verdict.reason,
      evidence: [],
      verifiedBy: "assay-verifier",
    };
    return {
      finding,
      verification,
      status: verdict.status,
      blocking:
        verdict.status === "confirmed" &&
        (finding.severity === "blocker" || finding.severity === "major"),
    };
  });

  entries.sort((left, right) => {
    if (left.blocking !== right.blocking) return left.blocking ? -1 : 1;
    const severity = severityRank[right.finding.severity] - severityRank[left.finding.severity];
    if (severity !== 0) return severity;
    if (left.finding.confidence !== right.finding.confidence) {
      return right.finding.confidence - left.finding.confidence;
    }
    return left.finding.id.localeCompare(right.finding.id);
  });

  const kept = entries.slice(0, config.review.maxFindings);
  const dropped = entries.length - kept.length;
  const notes: string[] = [
    ...(options.finderFailures ?? []).map(
      (id) => `finder ${id} failed and produced no findings`,
    ),
    ...(options.verifierFailures ?? []).map(
      (id) => `verification for ${id} failed; its findings are unverified`,
    ),
    ...context.truncations.map((entry) => `context truncated: ${entry}`),
    ...(context.degraded ?? []).map((entry) => `prefetch degraded: ${entry}`),
    ...(dropped > 0 ? [`findings truncated: ${dropped}`] : []),
  ];
  const residualRisks: string[] = [];
  if ((options.finderFailures?.length ?? 0) > 0) {
    residualRisks.push("One or more finders failed; review coverage is partial.");
  }
  if ((options.verifierFailures?.length ?? 0) > 0) {
    residualRisks.push("One or more findings could not be verified.");
  }
  if (dropped > 0) {
    residualRisks.push("Some findings were omitted by the configured finding limit.");
  }
  const confirmed = kept.filter((entry) => entry.status === "confirmed").length;
  const refuted = kept.filter((entry) => entry.status === "refuted").length;
  const unknown = kept.filter((entry) => entry.status === "unknown").length;
  if (unknown > 0) residualRisks.push("Some findings could not be verified.");
  const blockingFindingIds = kept
    .filter((entry) => entry.blocking)
    .map((entry) => entry.finding.id);

  return {
    findings: kept.map((entry) => entry.finding),
    verifications: kept.map((entry) => entry.verification),
    blockingFindingIds,
    verdict: verdictFor(
      kept.map((entry) => ({ finding: entry.finding, status: entry.status })),
    ),
    counts: {
      finders: completed.length,
      filesReviewed: context.files.length,
      filesSkipped: context.filesSkipped,
      confirmed,
      refuted,
      unknown,
      blocking: blockingFindingIds.length,
    },
    notes,
    residualRisks,
    dropped,
  };
}

/** Builds the bounded data the summary step may see. */
export function summaryInput(context: ReviewContext, compiled: CompiledReview): SummaryInput {
  const verifications = new Map(
    compiled.verifications.map((verification) => [verification.findingId, verification]),
  );
  return {
    pr: context.pr,
    counts: compiled.counts,
    findings: compiled.findings.map((finding) => ({
      finding,
      verification: verifications.get(finding.id)!,
    })),
  };
}

function fallbackOverview(compiled: CompiledReview): string {
  const { counts } = compiled;
  return [
    `Reviewed ${counts.filesReviewed} file(s) with ${counts.finders} finder(s).`,
    `${counts.confirmed} confirmed, ${counts.refuted} refuted, ${counts.unknown} unverified.`,
    counts.blocking > 0
      ? `${counts.blocking} blocking finding(s) require changes.`
      : "No blocking findings were confirmed.",
  ].join(" ");
}

/** Builds the final payload; the summary step may refine the narrative only. */
export function buildPayload(
  context: ReviewContext,
  compiled: CompiledReview,
  summary: SummaryDraft | undefined,
): ReviewPayload {
  const residualRisks = Array.from(
    new Set([...(summary?.residualRisks ?? []), ...compiled.residualRisks]),
  ).slice(0, 20);
  return {
    contractVersion: REVIEW_CONTRACT_VERSION,
    pr: {
      number: context.pr.number,
      title: context.pr.title,
      author: context.pr.author,
      baseSha: context.pr.baseSha,
      headSha: context.pr.headSha,
      ...(context.pr.url === undefined ? {} : { url: context.pr.url }),
    },
    findings: compiled.findings,
    verifications: compiled.verifications,
    summary: {
      verdict: compiled.verdict,
      overview: summary?.overview ?? fallbackOverview(compiled),
      blockingFindingIds: compiled.blockingFindingIds,
      coverage: {
        finders: compiled.counts.finders,
        filesReviewed: compiled.counts.filesReviewed,
        filesSkipped: compiled.counts.filesSkipped,
        notes: [...new Set(compiled.notes)].slice(0, 20),
      },
      residualRisks,
    },
  };
}
