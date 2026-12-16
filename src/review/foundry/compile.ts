import { z } from "zod";
import type { AssayConfig } from "../../config/config.js";
import {
  findingDraftSchema,
  findingId,
  REVIEW_CONTRACT_VERSION,
  type Evidence,
  type Finding,
  type FindingDraft,
  type FindingSeverity,
  type ReconciliationOutcome,
  type ReviewPayload,
  type ReviewVerdict,
  type SummaryDraft,
  type Verification,
  type VerificationStatus,
} from "../../contracts/review.js";
import type { ReviewContext } from "../../context/context.js";
import { AssayError } from "../../errors.js";
import { boundOverview, contentTokens, tokenSimilarity } from "../text.js";
import type { SummaryInput } from "./prompts.js";

/** The findings one finder produced. */
export interface FinderResult {
  id: string;
  drafts?: unknown;
}

/** One verifier outcome keyed by finder and draft index. */
export interface VerifierResult {
  status: VerificationStatus;
  reason: string;
  evidence?: Evidence[];
  confidence?: number;
}

export interface CompileOptions {
  finderFailures?: readonly string[];
  verificationFailures?: readonly string[];
  verifications?: ReadonlyMap<string, VerifierResult>;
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
    lowConfidence: number;
    blocking: number;
  };
  notes: string[];
  residualRisks: string[];
  dropped: number;
  reconciliation?: ReconciliationOutcome[];
}

const severityRank: Record<FindingSeverity, number> = {
  nit: 0,
  minor: 1,
  major: 2,
  blocker: 3,
};

function reviewError(message: string, cause?: unknown): never {
  throw new AssayError({ code: "REVIEW_FAILED", message, cause });
}

const EXACT_TITLE_SIMILARITY = 0.6;
const COMBINED_SIMILARITY = 0.35;
const ANCHOR_LINE_TOLERANCE = 2;

function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function anchorsNear(left: FindingDraft["anchor"], right: FindingDraft["anchor"]): boolean {
  if (left === null || right === null) return left === right;
  if (left.path !== right.path || left.side !== right.side) return false;
  const leftStart = left.startLine;
  const leftEnd = left.endLine ?? left.startLine;
  const rightStart = right.startLine;
  const rightEnd = right.endLine ?? right.startLine;
  return (
    leftStart <= rightEnd + ANCHOR_LINE_TOLERANCE &&
    rightStart <= leftEnd + ANCHOR_LINE_TOLERANCE
  );
}

function duplicateScore(left: FindingDraft, right: FindingDraft): number {
  if (left.criterion !== right.criterion) return 0;
  if (!anchorsNear(left.anchor, right.anchor)) return 0;
  const exactTitle = normalizeTitle(left.title) === normalizeTitle(right.title);
  if (exactTitle) return 1;
  if (left.anchor === null || right.anchor === null) return 0;
  const shared = (leftTokens: ReadonlySet<string>, rightTokens: ReadonlySet<string>): number => {
    let count = 0;
    for (const token of leftTokens) if (rightTokens.has(token)) count += 1;
    return count;
  };
  const leftTitle = contentTokens(left.title);
  const rightTitle = contentTokens(right.title);
  const titleShared = shared(leftTitle, rightTitle);
  const titleScore = tokenSimilarity(leftTitle, rightTitle);
  const leftSubset = [...leftTitle].every((token) => rightTitle.has(token));
  const rightSubset = [...rightTitle].every((token) => leftTitle.has(token));
  const titleSubset = leftSubset || rightSubset;
  if (titleScore >= EXACT_TITLE_SIMILARITY && titleShared >= 2 && titleSubset) {
    return titleScore;
  }
  const leftAll = new Set([...leftTitle, ...contentTokens(left.body)]);
  const rightAll = new Set([...rightTitle, ...contentTokens(right.body)]);
  const combinedShared = shared(leftAll, rightAll);
  const combinedScore = tokenSimilarity(leftAll, rightAll);
  const contrastingTitles =
    titleScore >= 0.5 &&
    titleShared >= 1 &&
    !titleSubset &&
    leftTitle.size > 0 &&
    rightTitle.size > 0;
  const strongBodyMatch = combinedScore >= 0.55 && combinedShared >= 4;
  if (contrastingTitles && !strongBodyMatch) return 0;
  if (combinedScore >= COMBINED_SIMILARITY && combinedShared >= 3) {
    return combinedScore;
  }
  return 0;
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
  evidence: Evidence[];
  confidence?: number;
}

function mergeVerdict(entries: readonly UnionEntry[]): {
  status: VerificationStatus;
  reason: string;
  evidence: Evidence[];
  confidence?: number;
} {
  const statuses = new Set(entries.map((entry) => entry.status));
  const reasons = Array.from(
    new Set(entries.map((entry) => entry.reason.trim()).filter((reason) => reason.length > 0)),
  );
  const evidence: Evidence[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    for (const item of entry.evidence) {
      const key = JSON.stringify(item);
      if (seen.has(key)) continue;
      seen.add(key);
      evidence.push(item);
    }
  }
  const confidences = entries
    .map((entry) => entry.confidence)
    .filter((value): value is number => value !== undefined);
  let status: VerificationStatus;
  if (statuses.has("unknown")) {
    status = "unknown";
    if (statuses.has("confirmed") && statuses.has("refuted")) {
      reasons.unshift("Verifiers disagreed");
    } else if (!reasons.some((reason) => reason.length > 0)) {
      reasons.unshift("One or more verifiers returned no valid verdict");
    }
  } else if (statuses.has("confirmed") && statuses.has("refuted")) {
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
  return {
    status,
    reason: reason.slice(0, 4_000),
    evidence: evidence.slice(0, 16),
    ...(confidences.length === 0 ? {} : { confidence: Math.max(...confidences) }),
  };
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
  if (entries.some((entry) => entry.status === "low_confidence")) return "comment";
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

  const groups: Array<{ draft: FindingDraft; entries: UnionEntry[] }> = [];
  for (const finder of completed) {
    const drafts = z.array(findingDraftSchema).max(200).safeParse(finder.drafts);
    if (!drafts.success) {
      reviewError(`Finder "${finder.id}" produced invalid findings`);
    }
    for (const [index, draft] of drafts.data.entries()) {
      const result = options.verifications?.get(`${finder.id}:${index}`);
      const status: VerificationStatus = result?.status ?? "unknown";
      const reason = result?.reason ?? "No verifier completed for this finder.";
      const evidence = result?.evidence ?? [];
      const confidence = result?.confidence;
      const entry: UnionEntry = {
        draft,
        status,
        reason,
        evidence,
        ...(confidence === undefined ? {} : { confidence }),
      };
      let best: { group: { draft: FindingDraft; entries: UnionEntry[] }; score: number } | undefined;
      for (const group of groups) {
        for (const existing of group.entries) {
          const score = duplicateScore(existing.draft, draft);
          if (score > 0 && (best === undefined || score > best.score)) {
            best = { group, score };
          }
        }
      }
      if (best === undefined) {
        groups.push({ draft, entries: [entry] });
      } else {
        best.group.draft = mergeDraft(best.group.draft, draft);
        best.group.entries.push(entry);
      }
    }
  }

  const threshold = config.review.lowConfidenceThreshold;
  let lowConfidenceCount = 0;
  const entries = groups.map((group) => {
    const verdict = mergeVerdict(group.entries);
    const finding: Finding = {
      id: findingId(group.draft),
      ...group.draft,
      evidence: group.draft.evidence,
      ...(group.draft.suggestion === undefined ? {} : { suggestion: group.draft.suggestion }),
    };
    const verifierConfidence = verdict.confidence ?? 0;
    let status = verdict.status;
    let reason = verdict.reason;
    if (threshold > 0 && status === "confirmed" && verifierConfidence < threshold) {
      lowConfidenceCount += 1;
      status = "low_confidence";
      reason = `Low confidence confirmation (${verifierConfidence.toFixed(2)} below ${threshold}): ${reason}`.slice(
        0,
        4_000,
      );
    }
    const verification: Verification = {
      findingId: finding.id,
      status,
      reason,
      evidence: verdict.evidence,
      ...(verdict.confidence === undefined ? {} : { confidence: verdict.confidence }),
      verifiedBy: "assay-verifier",
    };
    return {
      finding,
      verification,
      status,
      blocking:
        status === "confirmed" &&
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

  const kept = entries.slice(0, config.review.maxFindings ?? 50);
  const dropped = entries.length - kept.length;
  const notes: string[] = [
    ...(options.finderFailures ?? []).map(
      (id) => `finder ${id} failed and produced no findings`,
    ),
    ...(options.verificationFailures ?? []).map(
      (entry) => `verification failed: ${entry}`,
    ),
    ...(lowConfidenceCount > 0 ? [`low-confidence findings: ${lowConfidenceCount}`] : []),
    ...context.truncations.map((entry) => `context truncated: ${entry}`),
    ...(context.degraded ?? []).map((entry) => `prefetch degraded: ${entry}`),
    ...(dropped > 0 ? [`findings truncated: ${dropped}`] : []),
  ];
  const residualRisks: string[] = [];
  if ((options.finderFailures?.length ?? 0) > 0) {
    residualRisks.push("One or more finders failed; review coverage is partial.");
  }
  if (dropped > 0) {
    residualRisks.push("Some findings were omitted by the configured finding limit.");
  }
  const confirmed = kept.filter((entry) => entry.status === "confirmed").length;
  const refuted = kept.filter((entry) => entry.status === "refuted").length;
  const unknown = kept.filter((entry) => entry.status === "unknown").length;
  const lowConfidence = kept.filter((entry) => entry.status === "low_confidence").length;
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
      lowConfidence,
      blocking: blockingFindingIds.length,
    },
    notes,
    residualRisks,
    dropped,
  };
}

/** Rebuilds verdict, blocking set and counts after findings are filtered. */
export function recomputeCompiled(
  compiled: CompiledReview,
  findings: Finding[],
  verifications: Verification[],
): CompiledReview {
  const byId = new Map(verifications.map((entry) => [entry.findingId, entry]));
  const states = findings.map((finding) => ({
    finding,
    status: byId.get(finding.id)?.status ?? ("unknown" as const),
  }));
  const blockingFindingIds = states
    .filter(
      (entry) =>
        entry.status === "confirmed" &&
        (entry.finding.severity === "blocker" || entry.finding.severity === "major"),
    )
    .map((entry) => entry.finding.id);
  const confirmed = states.filter((entry) => entry.status === "confirmed").length;
  const refuted = states.filter((entry) => entry.status === "refuted").length;
  const unknown = states.filter((entry) => entry.status === "unknown").length;
  const lowConfidence = states.filter((entry) => entry.status === "low_confidence").length;
  return {
    ...compiled,
    findings,
    verifications,
    blockingFindingIds,
    verdict: verdictFor(states),
    counts: {
      ...compiled.counts,
      confirmed,
      refuted,
      unknown,
      lowConfidence,
      blocking: blockingFindingIds.length,
    },
  };
}

/** Builds the bounded data the summary step may see: confirmed findings only. */
export function summaryInput(context: ReviewContext, compiled: CompiledReview): SummaryInput {
  const verifications = new Map(
    compiled.verifications.map((verification) => [verification.findingId, verification]),
  );
  const findings: SummaryInput["findings"] = [];
  for (const finding of compiled.findings) {
    const verification = verifications.get(finding.id);
    if (verification?.status === "confirmed") findings.push({ finding, verification });
  }
  return {
    pr: context.pr,
    counts: {
      finders: compiled.counts.finders,
      filesReviewed: compiled.counts.filesReviewed,
      filesSkipped: compiled.counts.filesSkipped,
      confirmed: findings.length,
      blocking: compiled.blockingFindingIds.length,
    },
    findings,
  };
}

function fallbackOverview(compiled: CompiledReview): string {
  const { counts } = compiled;
  const parts = [`Reviewed ${counts.filesReviewed} file(s) with ${counts.finders} finder(s).`];
  if (counts.confirmed > 0) parts.push(`${counts.confirmed} confirmed finding(s).`);
  if (counts.blocking > 0) parts.push(`${counts.blocking} blocking finding(s) require changes.`);
  return parts.join(" ");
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
      overview:
        summary === undefined
          ? fallbackOverview(compiled)
          : boundOverview(summary.overview) || fallbackOverview(compiled),
      blockingFindingIds: compiled.blockingFindingIds,
      coverage: {
        finders: compiled.counts.finders,
        filesReviewed: compiled.counts.filesReviewed,
        filesSkipped: compiled.counts.filesSkipped,
        notes: [...new Set(compiled.notes)].slice(0, 20),
      },
      residualRisks,
    },
    ...(compiled.reconciliation === undefined || compiled.reconciliation.length === 0
      ? {}
      : { reconciliation: { outcomes: compiled.reconciliation } }),
  };
}
