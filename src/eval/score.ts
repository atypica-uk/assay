import { z } from "zod";
import type { Finding, ReviewPayload, ReviewVerdict } from "../contracts/review.js";
import type { TelemetryUsage } from "../telemetry/collector.js";
import type { GroundTruthFinding } from "./corpus.js";

/** One ground-truth expectation and the produced findings that matched it. */
export interface GroundTruthMatch {
  key: string;
  /** Produced finding ids that matched, in payload order; extras are duplicates. */
  producedIds: string[];
}

/**
 * Whether one produced finding matches one ground-truth expectation.
 *
 * Matching rules (documented in docs/eval.md):
 * - the criterion must be equal;
 * - when the expectation has an anchor, the produced finding must carry an
 *   anchor on the same path whose start line falls within the expected line
 *   window plus `lineTolerance`;
 * - when the expectation has a `titlePattern`, the produced title must match
 *   it (case-sensitive).
 */
export function groundTruthFindingMatches(
  expected: GroundTruthFinding,
  finding: Finding,
): boolean {
  if (finding.criterion !== expected.criterion) return false;
  if (expected.anchor !== undefined) {
    const anchor = finding.anchor;
    if (anchor === null) return false;
    if (anchor.path !== expected.anchor.path) return false;
    const tolerance = expected.lineTolerance;
    const lastExpected = expected.anchor.endLine ?? expected.anchor.startLine;
    if (
      anchor.startLine < expected.anchor.startLine - tolerance ||
      anchor.startLine > lastExpected + tolerance
    ) {
      return false;
    }
  }
  if (expected.titlePattern !== undefined) {
    if (!new RegExp(expected.titlePattern).test(finding.title)) return false;
  }
  return true;
}

/**
 * Matches produced findings to ground-truth expectations. Each produced
 * finding can match at most one expectation (the first in ground-truth
 * order); each expectation counts every produced finding that matches it, so
 * matches beyond the first are duplicates.
 */
export function matchFindings(
  produced: readonly Finding[],
  expected: readonly GroundTruthFinding[],
): GroundTruthMatch[] {
  const byKey = new Map<string, GroundTruthMatch>();
  for (const entry of expected) {
    byKey.set(entry.key, { key: entry.key, producedIds: [] });
  }
  for (const finding of produced) {
    for (const entry of expected) {
      if (groundTruthFindingMatches(entry, finding)) {
        byKey.get(entry.key)!.producedIds.push(finding.id);
        break;
      }
    }
  }
  return expected.map((entry) => byKey.get(entry.key)!);
}

export interface CaseScore {
  id: string;
  title: string;
  status: "scored" | "failed";
  /** Bounded failure record for failed cases; never contains credentials. */
  failure?: { code: string; message: string };
  /** Produced findings in the final payload. */
  produced: number;
  /** Ground-truth expectations for the case. */
  expected: number;
  /** Ground-truth entries matched by at least one produced finding. */
  detected: number;
  /** Ground-truth keys with no produced match. */
  missed: string[];
  /** Produced findings that matched at least one ground-truth entry. */
  matchedProduced: number;
  falsePositives: number;
  duplicates: number;
  matches: { key: string; producedIds: string[]; status: string; blocking: boolean }[];
  verdict?: { expected: ReviewVerdict; actual: ReviewVerdict; correct: boolean };
  blocking?: { expected: number; satisfied: number; correct: boolean };
  /** Ground-truth entries matched by a confirmed produced finding. */
  verified: number;
  coverage: { filesReviewed: number; changedFiles: number };
  usage: TelemetryUsage;
  wallMs: number;
}

const EMPTY_USAGE: TelemetryUsage = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  costUsd: 0,
  costSource: "none",
  turns: 0,
  attempts: 0,
};

function failedCase(
  input: {
    id: string;
    title: string;
    expectedCount: number;
    wallMs: number;
    telemetry?: { metrics: { usage: TelemetryUsage } };
  },
  failure: { code: string; message: string },
): CaseScore {
  return {
    id: input.id,
    title: input.title,
    status: "failed",
    failure,
    produced: 0,
    expected: input.expectedCount,
    detected: 0,
    missed: [],
    matchedProduced: 0,
    falsePositives: 0,
    duplicates: 0,
    matches: [],
    verified: 0,
    coverage: { filesReviewed: 0, changedFiles: 0 },
    usage:
      input.telemetry === undefined
        ? { ...EMPTY_USAGE }
        : { ...input.telemetry.metrics.usage },
    wallMs: input.wallMs,
  };
}

/** Scores one case run against its ground truth. */
export function scoreCase(input: {
  id: string;
  title: string;
  groundTruth: { verdict?: ReviewVerdict | null; findings: GroundTruthFinding[] };
  payload?: ReviewPayload;
  telemetry?: { metrics: { usage: TelemetryUsage } };
  failure?: { code: string; message: string };
  wallMs: number;
}): CaseScore {
  const { groundTruth, payload } = input;
  if (input.failure !== undefined || payload === undefined) {
    const failure = input.failure ?? { code: "REVIEW_FAILED", message: "No payload produced" };
    return failedCase(
      {
        id: input.id,
        title: input.title,
        expectedCount: groundTruth.findings.length,
        wallMs: input.wallMs,
        ...(input.telemetry === undefined ? {} : { telemetry: input.telemetry }),
      },
      failure,
    );
  }

  const produced = payload.findings;
  const matches = matchFindings(produced, groundTruth.findings);
  const verificationByFinding = new Map(
    payload.verifications.map((entry) => [entry.findingId, entry.status] as const),
  );
  const blockingIds = new Set(payload.summary.blockingFindingIds);
  const blockingByKey = new Map(
    groundTruth.findings.map((entry) => [entry.key, entry.blocking] as const),
  );

  let detected = 0;
  let matchedProducedCount = 0;
  let duplicates = 0;
  let verified = 0;
  let blockingExpected = 0;
  let blockingSatisfied = 0;
  const matchRecords: CaseScore["matches"] = [];
  for (const match of matches) {
    const count = match.producedIds.length;
    matchedProducedCount += count;
    duplicates += Math.max(0, count - 1);
    if (count > 0) detected += 1;
    const status =
      count === 0 ? "none" : (verificationByFinding.get(match.producedIds[0]!) ?? "unknown");
    if (status === "confirmed") verified += 1;
    let blocking = false;
    if (blockingByKey.get(match.key) === true) {
      blockingExpected += 1;
      blocking = match.producedIds.some(
        (id) => verificationByFinding.get(id) === "confirmed" && blockingIds.has(id),
      );
      if (blocking) blockingSatisfied += 1;
    }
    matchRecords.push({ key: match.key, producedIds: match.producedIds, status, blocking });
  }
  const falsePositives = Math.max(0, produced.length - matchedProducedCount);

  const verdict =
    groundTruth.verdict === undefined || groundTruth.verdict === null
      ? undefined
      : {
          expected: groundTruth.verdict,
          actual: payload.summary.verdict,
          correct: payload.summary.verdict === groundTruth.verdict,
        };

  return {
    id: input.id,
    title: input.title,
    status: "scored",
    produced: produced.length,
    expected: groundTruth.findings.length,
    detected,
    missed: matches
      .filter((match) => match.producedIds.length === 0)
      .map((match) => match.key),
    matchedProduced: matchedProducedCount,
    falsePositives,
    duplicates,
    matches: matchRecords,
    ...(verdict === undefined ? {} : { verdict }),
    ...(blockingExpected > 0
      ? {
          blocking: {
            expected: blockingExpected,
            satisfied: blockingSatisfied,
            correct: blockingSatisfied === blockingExpected,
          },
        }
      : {}),
    verified,
    coverage: {
      filesReviewed: payload.summary.coverage.filesReviewed,
      changedFiles:
        payload.summary.coverage.filesReviewed + payload.summary.coverage.filesSkipped,
    },
    usage: input.telemetry === undefined ? { ...EMPTY_USAGE } : { ...input.telemetry.metrics.usage },
    wallMs: input.wallMs,
  };
}

/** Aggregate evaluation result; the compact artifact recorded as a baseline. */
export interface EvalSummary {
  version: 1;
  mode: "replay" | "live";
  corpus: string;
  /** Set only when the summary is recorded as a baseline. */
  recordedAt?: string;
  cases: { total: number; scored: number; failed: number };
  findings: {
    produced: number;
    /** Ground-truth entries detected by at least one produced finding. */
    detected: number;
    missed: number;
    falsePositives: number;
    duplicates: number;
  };
  quality: {
    /** Produced findings that match ground truth / produced findings. */
    precision: number;
    /** Ground-truth entries detected / ground-truth entries. */
    recall: number;
    falsePositiveRate: number;
    duplicateRate: number;
    /** Null when no case declares an expected verdict. */
    verdictAccuracy: number | null;
    /** Null when no case declares blocking expectations. */
    blockingAccuracy: number | null;
    /** Null when no ground-truth findings exist. */
    verificationAccuracy: number | null;
  };
  coverage: { filesReviewed: number; changedFiles: number; ratio: number };
  usage: TelemetryUsage;
  latency: { totalMs: number; p50Ms: number; p95Ms: number };
  perCase: CaseScore[];
}

/** Nearest-rank percentile over sorted values. */
function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.max(1, Math.ceil(fraction * sorted.length));
  return sorted[Math.min(sorted.length - 1, rank - 1)]!;
}

/** Aggregates per-case scores into one compact result. */
export function summarize(input: {
  mode: "replay" | "live";
  corpus: string;
  totalCases: number;
  scores: readonly CaseScore[];
  recordedAt?: string;
}): EvalSummary {
  const scored = input.scores.filter((score) => score.status === "scored");

  let produced = 0;
  let detected = 0;
  let missed = 0;
  let falsePositives = 0;
  let duplicates = 0;
  let matchedProduced = 0;
  let expected = 0;
  let verified = 0;
  let verdictScored = 0;
  let verdictCorrect = 0;
  let blockingScored = 0;
  let blockingCorrect = 0;
  let filesReviewed = 0;
  let changedFiles = 0;
  const usage: TelemetryUsage = { ...EMPTY_USAGE };
  const walls: number[] = [];
  for (const score of input.scores) {
    usage.inputTokens += score.usage.inputTokens;
    usage.outputTokens += score.usage.outputTokens;
    usage.totalTokens += score.usage.totalTokens;
    usage.costUsd += score.usage.costUsd;
    if (score.usage.costSource !== undefined) usage.costSource = score.usage.costSource;
    if (score.usage.unpricedModels !== undefined) {
      usage.unpricedModels = [
        ...new Set([...(usage.unpricedModels ?? []), ...score.usage.unpricedModels]),
      ];
    }
    usage.turns += score.usage.turns;
    usage.attempts += score.usage.attempts;
    walls.push(score.wallMs);
  }
  for (const score of scored) {
    produced += score.produced;
    detected += score.detected;
    missed += score.missed.length;
    falsePositives += score.falsePositives;
    duplicates += score.duplicates;
    matchedProduced += score.matchedProduced;
    expected += score.expected;
    verified += score.verified;
    filesReviewed += score.coverage.filesReviewed;
    changedFiles += score.coverage.changedFiles;
    if (score.verdict !== undefined) {
      verdictScored += 1;
      if (score.verdict.correct) verdictCorrect += 1;
    }
    if (score.blocking !== undefined) {
      blockingScored += 1;
      if (score.blocking.correct) blockingCorrect += 1;
    }
  }
  walls.sort((left, right) => left - right);

  return {
    version: 1,
    mode: input.mode,
    corpus: input.corpus,
    ...(input.recordedAt === undefined ? {} : { recordedAt: input.recordedAt }),
    cases: { total: input.totalCases, scored: scored.length, failed: input.scores.length - scored.length },
    findings: { produced, detected, missed, falsePositives, duplicates },
    quality: {
      precision: produced > 0 ? matchedProduced / produced : expected === 0 ? 1 : 0,
      recall: expected > 0 ? detected / expected : 1,
      falsePositiveRate: produced > 0 ? falsePositives / produced : 0,
      duplicateRate: produced > 0 ? duplicates / produced : 0,
      verdictAccuracy: verdictScored > 0 ? verdictCorrect / verdictScored : null,
      blockingAccuracy: blockingScored > 0 ? blockingCorrect / blockingScored : null,
      verificationAccuracy: expected > 0 ? verified / expected : null,
    },
    coverage: {
      filesReviewed,
      changedFiles,
      ratio: changedFiles > 0 ? filesReviewed / changedFiles : 1,
    },
    usage,
    latency: {
      totalMs: walls.reduce((total, value) => total + value, 0),
      p50Ms: percentile(walls, 0.5),
      p95Ms: percentile(walls, 0.95),
    },
    perCase: [...input.scores],
  };
}

const nonnegative = z.number().finite().nonnegative();
const accuracy = nonnegative.max(1).nullable();
const count = z.number().int().nonnegative();

/** Validation schema for a recorded evaluation summary (baseline/artifact). */
export const evalSummarySchema = z.looseObject({
  version: z.literal(1),
  mode: z.enum(["replay", "live"]),
  corpus: z.string().min(1),
  recordedAt: z.string().min(1).optional(),
  cases: z.strictObject({ total: count, scored: count, failed: count }),
  findings: z.strictObject({
    produced: count,
    detected: count,
    missed: count,
    falsePositives: count,
    duplicates: count,
  }),
  quality: z.strictObject({
    precision: nonnegative.max(1),
    recall: nonnegative.max(1),
    falsePositiveRate: nonnegative.max(1),
    duplicateRate: nonnegative.max(1),
    verdictAccuracy: accuracy,
    blockingAccuracy: accuracy,
    verificationAccuracy: accuracy,
  }),
  coverage: z.strictObject({
    filesReviewed: count,
    changedFiles: count,
    ratio: nonnegative,
  }),
  usage: z.strictObject({
    inputTokens: nonnegative,
    outputTokens: nonnegative,
    totalTokens: nonnegative,
    costUsd: nonnegative,
    costSource: z.enum(["reported", "estimated", "unknown", "none"]).optional(),
    unpricedModels: z.array(z.string()).optional(),
    turns: nonnegative,
    attempts: nonnegative,
  }),
  latency: z.strictObject({
    totalMs: nonnegative,
    p50Ms: nonnegative,
    p95Ms: nonnegative,
  }),
  perCase: z.array(z.unknown()),
});

/** Flat metric names addressable by thresholds and baselines. */
export const KNOWN_METRICS = [
  "cases.total",
  "cases.scored",
  "cases.failed",
  "findings.produced",
  "findings.detected",
  "findings.missed",
  "findings.falsePositives",
  "findings.duplicates",
  "quality.precision",
  "quality.recall",
  "quality.falsePositiveRate",
  "quality.duplicateRate",
  "quality.verdictAccuracy",
  "quality.blockingAccuracy",
  "quality.verificationAccuracy",
  "coverage.ratio",
  "usage.inputTokens",
  "usage.outputTokens",
  "usage.totalTokens",
  "usage.costUsd",
  "usage.turns",
  "usage.attempts",
  "latency.totalMs",
  "latency.p50Ms",
  "latency.p95Ms",
] as const;
export type KnownMetric = (typeof KNOWN_METRICS)[number];

/** Resolves one flat metric from a summary; null when not applicable. */
export function summaryMetric(summary: EvalSummary, name: KnownMetric): number | null {
  switch (name) {
    case "cases.total":
      return summary.cases.total;
    case "cases.scored":
      return summary.cases.scored;
    case "cases.failed":
      return summary.cases.failed;
    case "findings.produced":
      return summary.findings.produced;
    case "findings.detected":
      return summary.findings.detected;
    case "findings.missed":
      return summary.findings.missed;
    case "findings.falsePositives":
      return summary.findings.falsePositives;
    case "findings.duplicates":
      return summary.findings.duplicates;
    case "quality.precision":
      return summary.quality.precision;
    case "quality.recall":
      return summary.quality.recall;
    case "quality.falsePositiveRate":
      return summary.quality.falsePositiveRate;
    case "quality.duplicateRate":
      return summary.quality.duplicateRate;
    case "quality.verdictAccuracy":
      return summary.quality.verdictAccuracy;
    case "quality.blockingAccuracy":
      return summary.quality.blockingAccuracy;
    case "quality.verificationAccuracy":
      return summary.quality.verificationAccuracy;
    case "coverage.ratio":
      return summary.coverage.ratio;
    case "usage.inputTokens":
      return summary.usage.inputTokens;
    case "usage.outputTokens":
      return summary.usage.outputTokens;
    case "usage.totalTokens":
      return summary.usage.totalTokens;
    case "usage.costUsd":
      return summary.usage.costUsd;
    case "usage.turns":
      return summary.usage.turns;
    case "usage.attempts":
      return summary.usage.attempts;
    case "latency.totalMs":
      return summary.latency.totalMs;
    case "latency.p50Ms":
      return summary.latency.p50Ms;
    case "latency.p95Ms":
      return summary.latency.p95Ms;
  }
}