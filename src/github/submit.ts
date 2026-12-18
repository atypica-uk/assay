import { createHash } from "node:crypto";
import { z } from "zod";
import type { AssayConfig, SubmitDisplay } from "../config/config.js";
import {
  type Finding,
  type ReviewPayload,
  type Verification,
} from "../contracts/review.js";
import type { ReviewContext } from "../context/context.js";
import { AssayError } from "../errors.js";
import { parseDiffChangedLines, suggestionAnchorValid } from "../review/diff.js";
import { DETERMINISTIC_SUMMARY_NOTE } from "../review/notes.js";
import { formatPolicyOutcome } from "../review/policy.js";
import { boundOverview, isRepetitiveDetail } from "../review/text.js";
import { GitHubApiError, GitHubClient, type GitHubResponse } from "./client.js";

const PAGE_SIZE = 100;
const MAX_REVIEW_PAGES = 5;
const MAX_JSON_BYTES = 16_000_000;
const MAX_BODY_CHARS = 60_000;
const MAX_COMMENT_CHARS = 60_000;
const REVIEW_MARKER_PREFIX = "<!-- assay-review:";
const FINDING_MARKER_PREFIX = "<!-- assay-finding:";

/** The GitHub review event produced from a payload verdict. */
export type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

export interface InlineComment {
  path: string;
  line: number;
  side: "RIGHT" | "LEFT";
  startLine?: number;
  startSide?: "RIGHT" | "LEFT";
  body: string;
  findingId: string;
}

/** Everything a submission will write, computed without network access. */
export interface PlannedReply {
  threadIndex: number;
  body: string;
}

export interface SubmissionPlan {
  key: string;
  marker: string;
  event: ReviewEvent;
  body: string;
  comments: InlineComment[];
  replies: PlannedReply[];
  labels: string[];
  reviewers: string[];
  teams: string[];
}

/** Runtime data shown only in the optional "Review details" block. */
export interface ReviewDisplayData {
  costUsd?: number;
  /** `unknown` renders cost as unknown when the runtime reported no cost. */
  costSource?: "reported" | "unknown" | "none";
  /** Observed per-stage model counts; may be empty when nothing was reported. */
  modelsByStage?: Partial<Record<"find" | "verify" | "summarize", Record<string, number>>>;
  /** Configured stage chains used when no model was observed for a stage. */
  modelFallbacks?: Partial<Record<"find" | "verify" | "summarize", readonly string[]>>;
}

export interface SubmitReviewOptions {
  payload: ReviewPayload;
  config: AssayConfig;
  repository: string;
  number: number;
  context?: ReviewContext;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  /** Runtime cost/models for the optional "Review details" block. */
  display?: ReviewDisplayData;
}

export interface SubmittedReply {
  threadIndex: number;
  commentId: number | null;
  status: "created" | "existing" | "skipped";
}

export interface SubmissionResult {
  reviewId: number | null;
  reviewUrl?: string;
  reviewState?: string;
  created: boolean;
  event: ReviewEvent;
  inlineComments: number;
  dismissedReviewIds: number[];
  resolvedThreadIds: string[];
  removedReviewers: { reviewers: string[]; teams: string[] };
  labelsApplied: string[];
  requestedReviewers: { reviewers: string[]; teams: string[] };
  replies: SubmittedReply[];
}

const apiReview = z.looseObject({
  id: z.number().int().positive(),
  state: z.string().min(1),
  body: z.string().nullable().optional(),
  html_url: z.url().optional(),
});

const apiRequested = z.looseObject({
  users: z.array(z.looseObject({ login: z.string().min(1) })).default([]),
  teams: z.array(z.looseObject({ slug: z.string().min(1) })).default([]),
});

const graphqlEnvelopeSchema = z.looseObject({
  data: z.unknown().optional(),
  errors: z.array(z.looseObject({ message: z.string() })).optional(),
});

const graphqlThreadsSchema = z.looseObject({
  repository: z.looseObject({
    pullRequest: z.looseObject({
      reviewThreads: z.looseObject({
        nodes: z.array(
          z.looseObject({
            id: z.string().min(1),
            isResolved: z.boolean(),
            comments: z.looseObject({
              nodes: z.array(
                z.looseObject({ body: z.string().nullable().optional() }),
              ),
            }),
          }),
        ),
        pageInfo: z.looseObject({
          hasNextPage: z.boolean(),
          endCursor: z.string().nullable().optional(),
        }),
      }),
    }),
  }),
});

function reviewEvent(payload: ReviewPayload): ReviewEvent {
  switch (payload.summary.verdict) {
    case "approve":
      return "APPROVE";
    case "request_changes":
      return "REQUEST_CHANGES";
    case "comment":
      return "COMMENT";
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function reviewKey(payload: ReviewPayload): string {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex").slice(0, 24);
}

function sanitizeUntrusted(text: string): string {
  return text.replace(/<!--\s*assay-/gi, "&lt;!-- assay-");
}

/** Escapes raw HTML in untrusted text so it cannot close Assay's <details> wrappers. */
function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[truncated]`;
}

function findingLocation(finding: Finding): string {
  if (finding.anchor === null) return "unanchored";
  const end =
    finding.anchor.endLine !== undefined && finding.anchor.endLine !== finding.anchor.startLine
      ? `-${finding.anchor.endLine}`
      : "";
  return `${finding.anchor.path}:${finding.anchor.startLine}${end}`;
}

function verificationOf(
  finding: Finding,
  verifications: ReadonlyMap<string, Verification>,
): Verification | undefined {
  return verifications.get(finding.id);
}

function confirmedFindings(payload: ReviewPayload): Array<{
  finding: Finding;
  verification: Verification;
}> {
  const verifications = new Map(
    payload.verifications.map((entry) => [entry.findingId, entry]),
  );
  const confirmed: Array<{ finding: Finding; verification: Verification }> = [];
  for (const finding of payload.findings) {
    const verification = verificationOf(finding, verifications);
    if (verification?.status === "confirmed") confirmed.push({ finding, verification });
  }
  return confirmed;
}

function firstSentence(text: string, maxChars = 300): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized === "") return "";
  const match = /^.+?(?<![A-Za-z])[.!?](?=\s|$)/.exec(normalized);
  const sentence = match === null ? normalized : match[0];
  if (sentence.length <= maxChars) return sentence;
  return `${sentence.slice(0, maxChars - 1).trimEnd()}…`;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return count === 1 ? singular : pluralForm;
}

function findingFinders(finding: Finding): number[] {
  if (finding.sources === undefined || finding.sources.length === 0) return [];
  return Array.from(new Set(finding.sources.map((source) => source.finder))).sort(
    (left, right) => left - right,
  );
}

function agreementLabel(finding: Finding, finderCount: number): string | undefined {
  const finders = findingFinders(finding);
  if (finders.length < 2) return undefined;
  return `raised by ${finders.length} of ${Math.max(finderCount, finders.length)} finders`;
}

function finderAttribution(finding: Finding): string | undefined {
  const finders = findingFinders(finding);
  if (finders.length === 0) return undefined;
  return `${plural(finders.length, "finder")} ${finders.join(", ")}`;
}

function reconciliationDuplicateIds(payload: ReviewPayload): Set<string> {
  return new Set(
    (payload.reconciliation?.outcomes ?? [])
      .filter((outcome) => outcome.status === "duplicate")
      .flatMap((outcome) => (outcome.findingId === null ? [] : [outcome.findingId])),
  );
}

function candidateSection(
  label: string,
  findings: readonly Finding[],
  verifications: ReadonlyMap<string, Verification>,
  confidenceLabel: "verified" | "confidence" | undefined,
): string | undefined {
  if (findings.length === 0) return undefined;
  const titles = findings
    .map((finding) => {
      const parts: string[] = [];
      const attribution = finderAttribution(finding);
      if (attribution !== undefined) parts.push(attribution);
      const confidence = verifications.get(finding.id)?.confidence;
      if (confidenceLabel !== undefined && confidence !== undefined) {
        parts.push(`${confidenceLabel} ${percent(confidence)}`);
      }
      const suffix = parts.length === 0 ? "" : ` · ${parts.join(" · ")}`;
      return `    - ${escapeHtml(sanitizeUntrusted(firstSentence(finding.title)))}${suffix}`;
    })
    .join("\n");
  return `- **${label} (${findings.length}):**\n  <details><summary>Show ${findings.length} ${plural(findings.length, "title")}</summary>\n\n${titles}\n\n  </details>`;
}

function severitySummary(
  confirmed: ReadonlyArray<{ finding: Finding }>,
  blockingFindingIds: readonly string[],
): string {
  if (confirmed.length === 0) return "No confirmed findings.";
  const blockingIds = new Set(blockingFindingIds);
  const blocking = confirmed.filter(({ finding }) => blockingIds.has(finding.id)).length;
  const blockingSuffix = blocking > 0 ? ` (${blocking} blocking)` : "";
  const order = ["blocker", "major", "minor", "nit"] as const;
  const counts = new Map<string, number>();
  for (const { finding } of confirmed) {
    counts.set(finding.severity, (counts.get(finding.severity) ?? 0) + 1);
  }
  const parts = order
    .filter((severity) => (counts.get(severity) ?? 0) > 0)
    .map((severity) => `${counts.get(severity)} ${severity}`);
  if (confirmed.length === 1) {
    const only = confirmed[0]!.finding;
    return `1 ${only.severity} finding${blockingSuffix}: ${escapeHtml(firstSentence(only.title))}`;
  }
  return `${confirmed.length} findings: ${parts.join(", ")}${blockingSuffix}`;
}

function criterionLabel(criterion: string): string {
  return criterion.replace(/-/g, " ").replace(/[*_`\\]/g, (char) => `\\${char}`);
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function formatCost(costUsd: number): string {
  return `$${costUsd.toFixed(4)}`;
}

function stageModelLine(
  stage: string,
  observed: Record<string, number> | undefined,
  fallback: readonly string[] | undefined,
): string | undefined {
  const names = Object.entries(observed ?? {})
    .sort(([aName, aCount], [bName, bCount]) =>
      bCount === aCount ? aName.localeCompare(bName) : bCount - aCount,
    )
    .map(([model]) => model);
  const resolved = names.length > 0 ? names : (fallback ?? []).slice(0, 1);
  return resolved.length === 0 ? undefined : `${stage}=${resolved.join(" / ")}`;
}

function reviewDetailsBlock(
  payload: ReviewPayload,
  display: SubmitDisplay,
  data: ReviewDisplayData | undefined,
): string | undefined {
  const verifications = new Map(
    payload.verifications.map((entry) => [entry.findingId, entry]),
  );
  const duplicateIds = reconciliationDuplicateIds(payload);
  const lines: string[] = [];
  if (display.cost) {
    if (data?.costSource === "unknown") {
      lines.push("- **Cost:** unknown (runtime reported no cost)");
    } else if (data?.costUsd !== undefined) {
      lines.push(`- **Cost:** ${formatCost(data.costUsd)}`);
    }
  }
  if (display.models) {
    const stageLine = (["find", "verify", "summarize"] as const)
      .map((stage) =>
        stageModelLine(stage, data?.modelsByStage?.[stage], data?.modelFallbacks?.[stage]),
      )
      .filter((entry): entry is string => entry !== undefined);
    if (stageLine.length > 0) lines.push(`- **Models:** ${stageLine.join(", ")}`);
  }
  if (display.pipeline) {
    const active = payload.findings.filter((finding) => !duplicateIds.has(finding.id));
    const counts = { confirmed: 0, lowConfidence: 0, unverified: 0, refuted: 0 };
    for (const finding of active) {
      const status = verificationOf(finding, verifications)?.status ?? "unknown";
      if (status === "confirmed") counts.confirmed += 1;
      else if (status === "low_confidence") counts.lowConfidence += 1;
      else if (status === "refuted") counts.refuted += 1;
      else counts.unverified += 1;
    }
    const candidates = payload.findings.reduce(
      (total, finding) => total + Math.max(1, finding.sources?.length ?? 1),
      0,
    );
    const deduped = payload.findings.length;
    const merged = Math.max(0, candidates - deduped);
    const candidateText =
      merged > 0
        ? `${candidates} candidates → ${deduped} after dedupe (${merged} merged)`
        : `${candidates} ${plural(candidates, "candidate")}`;
    const duplicates = duplicateIds.size;
    lines.push(
      `- **Pipeline:** ${payload.summary.coverage.finders} ${plural(payload.summary.coverage.finders, "finder")}, ${candidateText}, ${counts.confirmed} confirmed, ${counts.lowConfidence} low-confidence, ${counts.unverified} unverified, ${counts.refuted} refuted, ${duplicates} reconciliation ${plural(duplicates, "duplicate")}`,
    );
  }
  if (display.refuted) {
    const refuted = payload.findings.filter(
      (finding) =>
        !duplicateIds.has(finding.id) &&
        verificationOf(finding, verifications)?.status === "refuted",
    );
    const section = candidateSection(
      "Refuted candidates",
      refuted,
      verifications,
      undefined,
    );
    if (section !== undefined) lines.push(section);
  }
  if (display.held) {
    const lowConfidence = payload.findings.filter(
      (finding) =>
        !duplicateIds.has(finding.id) &&
        verificationOf(finding, verifications)?.status === "low_confidence",
    );
    const lowSection = candidateSection(
      "Low-confidence candidates",
      lowConfidence,
      verifications,
      "verified",
    );
    if (lowSection !== undefined) lines.push(lowSection);
    const unverified = payload.findings.filter((finding) => {
      if (duplicateIds.has(finding.id)) return false;
      const status = verificationOf(finding, verifications)?.status;
      return status === undefined || status === "unknown";
    });
    const unverifiedSection = candidateSection(
      "Unverified candidates",
      unverified,
      verifications,
      "confidence",
    );
    if (unverifiedSection !== undefined) lines.push(unverifiedSection);
  }
  if (lines.length === 0) return undefined;
  return `<details><summary>Review details</summary>\n\n${lines.join("\n")}\n\n</details>`;
}

function reviewBody(
  payload: ReviewPayload,
  marker: string,
  inlineFindingIds: ReadonlySet<string>,
  display: SubmitDisplay,
  data: ReviewDisplayData | undefined,
): string {
  const verifications = new Map(
    payload.verifications.map((entry) => [entry.findingId, entry]),
  );
  const duplicateIds = reconciliationDuplicateIds(payload);
  const confirmed = confirmedFindings(payload);
  const nonInline = confirmed.filter(({ finding }) => !inlineFindingIds.has(finding.id));
  let unknownCandidates = 0;
  let lowConfidenceCandidates = 0;
  for (const finding of payload.findings) {
    if (duplicateIds.has(finding.id)) continue;
    const status = verificationOf(finding, verifications)?.status ?? "unknown";
    if (status === "unknown") unknownCandidates += 1;
    else if (status === "low_confidence") lowConfidenceCandidates += 1;
  }
  const boundedOverview = boundOverview(payload.summary.overview);
  const shortOverview = firstSentence(boundedOverview);
  const policy = payload.summary.policy;
  const verdictSuffix =
    policy === undefined ? "" : ` (${formatPolicyOutcome(policy)})`;
  const deterministicFallback = payload.summary.coverage.notes.includes(
    DETERMINISTIC_SUMMARY_NOTE,
  );
  const blocks: string[] = [
    sanitizeUntrusted(shortOverview === "" ? "Review completed." : shortOverview),
  ];
  if (confirmed.length > 0 || deterministicFallback) {
    blocks.push(severitySummary(confirmed, payload.summary.blockingFindingIds));
  }
  blocks.push(
    `**Verdict:** ${payload.summary.verdict.replace("_", " ")}${verdictSuffix}`,
  );
  const disclosures: string[] = [];
  if (unknownCandidates > 0) {
    const noun = unknownCandidates === 1 ? "candidate finding" : "candidate findings";
    const verb = unknownCandidates === 1 ? "was" : "were";
    disclosures.push(
      `${unknownCandidates} ${noun} could not be verified and ${verb} not published.`,
    );
  }
  if (lowConfidenceCandidates > 0) {
    const noun =
      lowConfidenceCandidates === 1 ? "candidate finding" : "candidate findings";
    const verb = lowConfidenceCandidates === 1 ? "was" : "were";
    disclosures.push(
      `${lowConfidenceCandidates} ${noun} had low-confidence confirmation and ${verb} not published.`,
    );
  }
  if (disclosures.length > 0) blocks.push(disclosures.join("\n\n"));
  if (nonInline.length > 0) {
    const findingLines: string[] = ["### Findings", ""];
    for (const { finding } of nonInline) {
      const blocking = payload.summary.blockingFindingIds.includes(finding.id)
        ? " · blocking"
        : "";
      const category = display.category
        ? ` · ${sanitizeUntrusted(criterionLabel(finding.criterion))}`
        : "";
      const agreement = agreementLabel(finding, payload.summary.coverage.finders);
      const attribution = agreement === undefined ? "" : ` · ${agreement}`;
      findingLines.push(
        `- **${finding.severity}**${category} · ${sanitizeUntrusted(finding.title)} — ${sanitizeUntrusted(findingLocation(finding))} · confirmed${blocking}${attribution}`,
      );
      if (finding.anchor === null) {
        findingLines.push("  - Unanchored; not posted as an inline comment.");
      }
      findingLines.push(
        `  - ${sanitizeUntrusted(truncateText(finding.body, 500)).replace(/\s+/g, " ")}`,
      );
    }
    blocks.push(findingLines.join("\n"));
  }
  const coverageNotes: string[] = [];
  const coverage = payload.summary.coverage;
  const notes = coverage.notes;
  if (display.coverageNotes === "body") {
    if (coverage.filesSkipped > 0) {
      coverageNotes.push(`${coverage.filesSkipped} changed file(s) were skipped`);
    }
    for (const note of notes) {
      if (
        note.startsWith("context truncated: files:") &&
        coverage.filesSkipped > 0
      ) {
        continue;
      }
      if (
        note.startsWith("finder ") ||
        note.startsWith("context truncated:") ||
        note.startsWith("prefetch degraded:") ||
        note.startsWith("findings truncated:") ||
        note.startsWith("summary step failed")
      ) {
        coverageNotes.push(note);
      }
    }
    if (coverage.filesReviewed === 0 && !coverageNotes.some((note) => note.includes("file"))) {
      coverageNotes.push("No files were reviewed");
    }
    if (coverage.finders === 0 && !coverageNotes.some((note) => note.startsWith("finder ") || note.startsWith("No finders"))) {
      coverageNotes.push("No finders completed");
    }
  }
  if (coverageNotes.length > 0) {
    blocks.push(
      ["### Coverage", "", ...coverageNotes.map((note) => `- ${sanitizeUntrusted(note)}`)].join(
        "\n",
      ),
    );
  }
  const details = reviewDetailsBlock(payload, display, data);
  if (details !== undefined) blocks.push(details);
  const body = blocks.join("\n\n");
  return `${truncateMarkdown(body, MAX_BODY_CHARS - marker.length - 2)}\n\n${marker}`;
}

function longestBacktickRun(text: string): number {
  let longest = 0;
  let current = 0;
  for (const character of text) {
    if (character === "`") {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  return longest;
}

function suggestionFence(replacement: string, committable: boolean): string {
  const fence = "`".repeat(Math.max(3, longestBacktickRun(replacement) + 1));
  const opening = `${fence}${committable ? "suggestion" : ""}`;
  return replacement === "" ? `${opening}\n${fence}` : `${opening}\n${replacement}\n${fence}`;
}

/** Truncates markdown while closing any <details> blocks opened before the cut. */
function truncateMarkdown(base: string, available: number): string {
  if (base.length <= available) return base;
  const tail = "\n[truncated]";
  let slice = base.slice(0, Math.max(0, available - tail.length - 12)).trimEnd();
  const lastOpen = slice.lastIndexOf("<");
  const lastClose = slice.lastIndexOf(">");
  if (lastOpen > lastClose) slice = slice.slice(0, lastOpen).trimEnd();
  const openCount = (slice.match(/<details>/g) ?? []).length;
  const closeCount = (slice.match(/<\/details>/g) ?? []).length;
  const closers = "\n</details>".repeat(Math.max(0, openCount - closeCount));
  return `${slice}${closers}${tail}`;
}

function buildInlineCommentBody(
  finding: Finding,
  allowCommittable: boolean,
  verification: Verification | undefined,
  display: SubmitDisplay,
  finderCount: number,
): { body: string; committable: boolean } {
  const marker = `${FINDING_MARKER_PREFIX}${finding.id} -->`;
  const category = display.category
    ? ` · ${sanitizeUntrusted(criterionLabel(finding.criterion))}`
    : "";
  const confidence = display.confidence
    ? ` · confidence ${percent(finding.confidence)}${
        verification?.confidence === undefined
          ? ""
          : ` (verified ${percent(verification.confidence)})`
      }`
    : "";
  const agreement = agreementLabel(finding, finderCount);
  const attribution = agreement === undefined ? "" : ` · ${agreement}`;
  const sections: string[] = [
    `**${finding.severity}**${category} · ${escapeHtml(sanitizeUntrusted(finding.title))}${confidence}${attribution}`,
    "",
    escapeHtml(sanitizeUntrusted(finding.body)),
  ];
  if (verification?.reason !== undefined && verification.reason.trim() !== "") {
    sections.push(
      "",
      `<details><summary>Why</summary>\n\n${escapeHtml(sanitizeUntrusted(verification.reason))}\n\n</details>`,
    );
  }
  const evidence = finding.evidence.filter(
    (entry) => !isRepetitiveDetail(entry.detail, finding.body),
  );
  if (evidence.length > 0 && display.evidence !== "hidden") {
    const evidenceLines: string[] = [];
    for (const entry of evidence) {
      const where = entry.path
        ? ` (${display.evidence === "open" ? sanitizeUntrusted(entry.path) : escapeHtml(sanitizeUntrusted(entry.path))}${entry.line === undefined ? "" : `:${entry.line}`})`
        : "";
      evidenceLines.push(
        `- *${entry.kind}*${where}: ${
          display.evidence === "open"
            ? sanitizeUntrusted(entry.detail)
            : escapeHtml(sanitizeUntrusted(entry.detail))
        }`,
      );
    }
    if (display.evidence === "open") {
      sections.push("", `**Evidence (${evidence.length})**`, "", ...evidenceLines);
    } else {
      sections.push(
        "",
        `<details><summary>Evidence (${evidence.length})</summary>\n\n${evidenceLines.join("\n")}\n\n</details>`,
      );
    }
  }
  const base = sections.join("\n");
  const suggestion = finding.suggestion ?? null;
  if (suggestion === null) {
    const available = MAX_COMMENT_CHARS - marker.length - 2;
    const body =
      base.length <= available
        ? base
        : truncateMarkdown(base, available);
    return { body: `${body}\n\n${marker}`, committable: false };
  }
  const verbatim = sanitizeUntrusted(suggestion.replacement) === suggestion.replacement;
  const committable = allowCommittable && verbatim;
  const replacement = committable
    ? suggestion.replacement
    : sanitizeUntrusted(suggestion.replacement);
  const suggestionSection = [
    "**Suggested change**",
    "",
    suggestionFence(replacement, committable),
  ].join("\n");
  const full = `${base}\n\n${suggestionSection}`;
  const available = MAX_COMMENT_CHARS - marker.length - 2;
  if (full.length <= available) {
    return { body: `${full}\n\n${marker}`, committable };
  }
  if (base.length <= available) {
    return { body: `${base}\n\n${marker}`, committable: false };
  }
  const truncated = truncateMarkdown(base, available);
  return { body: `${truncated}\n\n${marker}`, committable: false };
}

function inlineComments(
  payload: ReviewPayload,
  enabled: boolean,
  context: Pick<ReviewContext, "diff"> | undefined,
  display: SubmitDisplay,
): InlineComment[] {
  if (!enabled) return [];
  const skipped = new Set(
    (payload.reconciliation?.outcomes ?? [])
      .filter((outcome) => outcome.action === "reply" || outcome.action === "keep")
      .flatMap((outcome) => (outcome.findingId === null ? [] : [outcome.findingId])),
  );
  const verifications = new Map(
    payload.verifications.map((entry) => [entry.findingId, entry]),
  );
  const parsedDiff =
    context === undefined ? undefined : parseDiffChangedLines(context.diff);
  const comments: InlineComment[] = [];
  for (const finding of payload.findings) {
    if (finding.anchor === null || skipped.has(finding.id)) continue;
    const verification = verifications.get(finding.id);
    if (verification?.status !== "confirmed") continue;
    const suggestion = finding.suggestion ?? null;
    const canUseSuggestionRange =
      suggestion !== null &&
      parsedDiff !== undefined &&
      finding.anchor.side === "RIGHT" &&
      suggestion.path === finding.anchor.path &&
      suggestionAnchorValid(parsedDiff, suggestion);
    const built = buildInlineCommentBody(
      finding,
      canUseSuggestionRange,
      verification,
      display,
      payload.summary.coverage.finders,
    );
    const startLine =
      built.committable && suggestion !== null
        ? suggestion.startLine
        : finding.anchor.startLine;
    const endLine =
      built.committable && suggestion !== null
        ? suggestion.endLine ?? suggestion.startLine
        : finding.anchor.endLine ?? finding.anchor.startLine;
    const side = built.committable ? "RIGHT" : finding.anchor.side;
    const multiline = endLine > startLine;
    comments.push({
      path: finding.anchor.path,
      line: endLine,
      side,
      ...(multiline ? { startLine, startSide: side } : {}),
      body: built.body,
      findingId: finding.id,
    });
  }
  return comments;
}

/** Builds the deterministic review plan without making any GitHub writes. */
export function planSubmission(
  payload: ReviewPayload,
  config: AssayConfig,
  context?: Pick<ReviewContext, "diff">,
  display?: ReviewDisplayData,
): SubmissionPlan {
  const key = reviewKey(payload);
  const marker = `${REVIEW_MARKER_PREFIX}${key} -->`;
  const replies: PlannedReply[] = (payload.reconciliation?.outcomes ?? [])
    .filter(
      (outcome) =>
        outcome.reply !== undefined &&
        (outcome.action === "reply" || outcome.action === "reply_resolve"),
    )
    .map((outcome) => ({
      threadIndex: outcome.threadIndex,
      body: `${outcome.reply}\n\n<!-- assay-reply:${key}:${outcome.threadIndex} -->`,
    }));
  const comments = inlineComments(
    payload,
    config.submit.inlineComments,
    context,
    config.submit.display,
  );
  const body = reviewBody(
    payload,
    marker,
    new Set(comments.map((comment) => comment.findingId)),
    config.submit.display,
    display,
  );
  return {
    key,
    marker,
    event: reviewEvent(payload),
    body,
    comments,
    replies,
    labels: [...new Set(config.submit.labels)],
    reviewers: [...new Set(config.submit.reviewers)],
    teams: [...new Set(config.submit.teams)],
  };
}

function resolveGraphqlUrl(config: AssayConfig): string {
  if (config.github.graphqlUrl !== undefined) return config.github.graphqlUrl;
  const url = new URL(config.github.apiUrl);
  if (url.hostname === "api.github.com") return "https://api.github.com/graphql";
  url.pathname = `${url.pathname.replace(/\/api\/v3\/?$/, "").replace(/\/$/, "")}/api/graphql`;
  return url.toString();
}

function requiredToken(config: AssayConfig, env: NodeJS.ProcessEnv): string {
  const token = env[config.github.tokenEnv];
  if (token === undefined || token.trim() === "") {
    throw new AssayError({
      code: "PERMISSION_DENIED",
      message: `Missing GitHub token: set ${config.github.tokenEnv}`,
    });
  }
  return token;
}

async function writeCall<T>(
  label: string,
  writeScopes: string,
  load: () => Promise<T>,
): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof GitHubApiError) {
      if (error.status === 401 || error.status === 403) {
        throw new AssayError({
          code: "PERMISSION_DENIED",
          message: `GitHub submission was denied during ${label}; grant ${writeScopes} (${error.message})`,
          cause: error,
        });
      }
      throw new AssayError({
        code: "SUBMISSION_FAILED",
        message: `GitHub submission failed during ${label}: ${error.message}`,
        cause: error,
      });
    }
    throw error;
  }
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new AssayError({
      code: "SUBMISSION_FAILED",
      message: `GitHub submission returned malformed JSON for ${label}`,
      cause: error,
    });
  }
}

async function listReviews(
  client: GitHubClient,
  repository: string,
  number: number,
): Promise<z.infer<typeof apiReview>[]> {
  const reviews: z.infer<typeof apiReview>[] = [];
  for (let page = 1; page <= MAX_REVIEW_PAGES; page += 1) {
    const response = await writeCall("listing reviews", "pull-requests: read", () =>
      client.request(
        `/repos/${repository}/pulls/${number}/reviews?per_page=${PAGE_SIZE}&page=${page}`,
        { maxBytes: MAX_JSON_BYTES },
      ),
    );
    const parsed = z.array(apiReview).max(PAGE_SIZE).safeParse(parseJson(response.text, "reviews"));
    if (!parsed.success) {
      throw new AssayError({
        code: "SUBMISSION_FAILED",
        message: "GitHub submission returned an unexpected reviews response",
      });
    }
    reviews.push(...parsed.data);
    if (parsed.data.length < PAGE_SIZE) break;
  }
  return reviews;
}

async function dismissStaleReviews(
  client: GitHubClient,
  repository: string,
  number: number,
  reviews: readonly z.infer<typeof apiReview>[],
  currentMarker: string,
): Promise<number[]> {
  const dismissed: number[] = [];
  for (const review of reviews) {
    if (review.state === "DISMISSED") continue;
    if (review.state !== "APPROVED" && review.state !== "CHANGES_REQUESTED") continue;
    const body = review.body ?? "";
    if (!body.includes(REVIEW_MARKER_PREFIX)) continue;
    if (body.includes(currentMarker)) continue;
    await writeCall("dismissing a stale review", "pull-requests: write", () =>
      client.request(`/repos/${repository}/pulls/${number}/reviews/${review.id}/dismissals`, {
        method: "PUT",
        body: { message: "Superseded by a newer Assay review", event: "DISMISS" },
        maxBytes: MAX_JSON_BYTES,
      }),
    );
    dismissed.push(review.id);
  }
  return dismissed;
}

async function resolveStaleThreads(
  config: AssayConfig,
  token: string,
  repository: string,
  number: number,
  activeFindingIds: ReadonlySet<string>,
  fetchImpl: typeof fetch | undefined,
): Promise<string[]> {
  const graphql = new GitHubClient({
    baseUrl: resolveGraphqlUrl(config),
    token,
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
  });
  const [owner, name] = repository.split("/");
  if (owner === undefined || name === undefined) return [];
  const query = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        nodes {
          id
          isResolved
          comments(first: 20) { nodes { body } }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
  const threads: Array<{
    id: string;
    isResolved: boolean;
    comments: { nodes: Array<{ body?: string | null }> };
  }> = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_REVIEW_PAGES; page += 1) {
    const response = await writeGraphql(
      "listing review threads",
      () =>
        graphql.request("", {
          method: "POST",
          body: { query, variables: { owner, name, number, cursor } },
          maxBytes: MAX_JSON_BYTES,
        }),
    );
    const envelope = graphqlEnvelopeSchema.safeParse(parseJson(response.text, "review threads"));
    if (!envelope.success) {
      throw new AssayError({
        code: "SUBMISSION_FAILED",
        message: "GitHub GraphQL returned an unexpected review-threads response",
      });
    }
    if ((envelope.data.errors?.length ?? 0) > 0) {
      throw graphqlError(envelope.data.errors!.map((entry) => entry.message).join("; "));
    }
    const parsedData = graphqlThreadsSchema.safeParse(envelope.data.data);
    if (!parsedData.success) {
      throw new AssayError({
        code: "SUBMISSION_FAILED",
        message: "GitHub GraphQL returned an unexpected review-threads response",
      });
    }
    const data = parsedData.data.repository.pullRequest.reviewThreads;
    threads.push(...data.nodes);
    if (!data.pageInfo.hasNextPage || !data.pageInfo.endCursor) break;
    cursor = data.pageInfo.endCursor;
  }

  const marker = /<!--\s*assay-finding:([A-Za-z0-9-]+)\s*-->/g;
  const resolved: string[] = [];
  for (const thread of threads) {
    if (thread.isResolved) continue;
    const ids = new Set<string>();
    for (const comment of thread.comments.nodes) {
      for (const match of (comment.body ?? "").matchAll(marker)) {
        if (match[1] !== undefined) ids.add(match[1]);
      }
    }
    if (ids.size === 0) continue;
    if ([...ids].some((id) => activeFindingIds.has(id))) continue;
    const mutation = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`;
    const response = await writeGraphql(
      `resolving thread ${thread.id}`,
      () =>
        graphql.request("", {
          method: "POST",
          body: { query: mutation, variables: { threadId: thread.id } },
          maxBytes: MAX_JSON_BYTES,
        }),
    );
    const result = graphqlEnvelopeSchema.safeParse(parseJson(response.text, "thread resolution"));
    if (!result.success) {
      throw new AssayError({
        code: "SUBMISSION_FAILED",
        message: "GitHub GraphQL returned an unexpected thread-resolution response",
      });
    }
    if ((result.data.errors?.length ?? 0) > 0) {
      throw graphqlError(result.data.errors!.map((entry) => entry.message).join("; "));
    }
    if (result.data.data === undefined) {
      throw new AssayError({
        code: "SUBMISSION_FAILED",
        message: "GitHub GraphQL returned an empty thread-resolution response",
      });
    }
    resolved.push(thread.id);
  }
  return resolved;
}

async function writeGraphql<T>(
  label: string,
  load: () => Promise<T>,
): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof GitHubApiError) {
      if (error.status === 401 || error.status === 403) {
        throw new AssayError({
          code: "PERMISSION_DENIED",
          message: `GitHub submission was denied during ${label}; grant pull-requests: write (${error.message})`,
          cause: error,
        });
      }
      throw new AssayError({
        code: "SUBMISSION_FAILED",
        message: `GitHub submission failed during ${label}: ${error.message}`,
        cause: error,
      });
    }
    throw error;
  }
}

function graphqlError(message: string): AssayError {
  const permission = /resource not accessible|permission|forbidden/i.test(message);
  return new AssayError({
    code: permission ? "PERMISSION_DENIED" : "SUBMISSION_FAILED",
    message: `${permission ? "GitHub submission was denied by GraphQL" : "GitHub GraphQL failed"}: ${message}`,
  });
}

async function reconcileReviewers(
  client: GitHubClient,
  repository: string,
  number: number,
  plan: SubmissionPlan,
  replace: boolean,
): Promise<{
  removed: { reviewers: string[]; teams: string[] };
  requested: { reviewers: string[]; teams: string[] };
}> {
  const desiredReviewers = new Set(plan.reviewers);
  const desiredTeams = new Set(plan.teams);
  const removed = { reviewers: [] as string[], teams: [] as string[] };
  if (replace) {
    const response = await writeCall(
      "reading requested reviewers",
      "pull-requests: write",
      () =>
        client.request(`/repos/${repository}/pulls/${number}/requested_reviewers`, {
          maxBytes: MAX_JSON_BYTES,
        }),
    );
    const parsed = apiRequested.safeParse(parseJson(response.text, "requested reviewers"));
    if (!parsed.success) {
      throw new AssayError({
        code: "SUBMISSION_FAILED",
        message: "GitHub submission returned an unexpected requested-reviewers response",
      });
    }
    removed.reviewers = parsed.data.users
      .map((user) => user.login)
      .filter((login) => !desiredReviewers.has(login));
    removed.teams = parsed.data.teams
      .map((team) => team.slug)
      .filter((slug) => !desiredTeams.has(slug));
    if (removed.reviewers.length > 0 || removed.teams.length > 0) {
      await writeCall(
        "removing requested reviewers",
        "pull-requests: write",
        () =>
          client.request(`/repos/${repository}/pulls/${number}/requested_reviewers`, {
            method: "DELETE",
            body: {
              reviewers: removed.reviewers,
              team_reviewers: removed.teams,
            },
            maxBytes: MAX_JSON_BYTES,
          }),
      );
    }
  }
  if (plan.reviewers.length > 0 || plan.teams.length > 0) {
    await writeCall("requesting reviewers", "pull-requests: write", () =>
      client.request(`/repos/${repository}/pulls/${number}/requested_reviewers`, {
        method: "POST",
        body: { reviewers: plan.reviewers, team_reviewers: plan.teams },
        maxBytes: MAX_JSON_BYTES,
      }),
    );
  }
  return {
    removed,
    requested: {
      reviewers: [...plan.reviewers],
      teams: [...plan.teams],
    },
  };
}

const apiReplyComment = z.looseObject({
  id: z.number().int().positive(),
  body: z.string().nullable().optional(),
});

async function listReviewCommentBodies(
  client: GitHubClient,
  repository: string,
  number: number,
): Promise<string[]> {
  const bodies: string[] = [];
  for (let page = 1; page <= MAX_REVIEW_PAGES; page += 1) {
    const response = await writeCall(
      "listing review comments",
      "pull-requests: read",
      () =>
        client.request(
          `/repos/${repository}/pulls/${number}/comments?per_page=${PAGE_SIZE}&page=${page}`,
          { maxBytes: MAX_JSON_BYTES },
        ),
    );
    const parsed = z
      .array(apiReplyComment)
      .max(PAGE_SIZE)
      .safeParse(parseJson(response.text, "review comments"));
    if (!parsed.success) {
      throw new AssayError({
        code: "SUBMISSION_FAILED",
        message: "GitHub submission returned an unexpected review-comments response",
      });
    }
    for (const comment of parsed.data) bodies.push(comment.body ?? "");
    if (parsed.data.length < PAGE_SIZE) break;
  }
  return bodies;
}

async function postReplies(
  client: GitHubClient,
  repository: string,
  number: number,
  plan: SubmissionPlan,
  context: ReviewContext | undefined,
): Promise<SubmittedReply[]> {
  if (plan.replies.length === 0) return [];
  const existingBodies = await listReviewCommentBodies(client, repository, number);
  const results: SubmittedReply[] = [];
  for (const reply of plan.replies) {
    const thread = context?.priorThreads?.[reply.threadIndex];
    const commentId = thread?.commentId ?? null;
    const marker = `<!-- assay-reply:${plan.key}:${reply.threadIndex} -->`;
    if (existingBodies.some((body) => body.includes(marker))) {
      results.push({ threadIndex: reply.threadIndex, commentId, status: "existing" });
      continue;
    }
    if (commentId === null) {
      results.push({ threadIndex: reply.threadIndex, commentId: null, status: "skipped" });
      continue;
    }
    await writeCall("posting a thread reply", "pull-requests: write", () =>
      client.request(
        `/repos/${repository}/pulls/${number}/comments/${commentId}/replies`,
        {
          method: "POST",
          body: { body: reply.body },
          maxBytes: MAX_JSON_BYTES,
        },
      ),
    );
    existingBodies.push(reply.body);
    results.push({ threadIndex: reply.threadIndex, commentId, status: "created" });
  }
  return results;
}

/** Submits a review and reconciles stale reviews, threads, labels and reviewers. */
export async function submitReview(
  options: SubmitReviewOptions,
): Promise<SubmissionResult> {
  const { payload, config, repository, number } = options;
  const env = options.env ?? process.env;
  const token = requiredToken(config, env);
  const plan = planSubmission(payload, config, options.context, options.display);
  const client = new GitHubClient({
    baseUrl: config.github.apiUrl,
    token,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });

  const reviews = await listReviews(client, repository, number);
  const existing = reviews.find((review) => (review.body ?? "").includes(plan.marker));
  const dismissedReviewIds = config.submit.dismissStaleReviews
    ? await dismissStaleReviews(client, repository, number, reviews, plan.marker)
    : [];

  let reviewId: number | null = existing?.id ?? null;
  let reviewUrl = existing?.html_url;
  let reviewState = existing?.state;
  let created = false;
  if (existing === undefined) {
    const response = await writeCall(
      "creating the review",
      "pull-requests: write",
      () =>
        client.request(`/repos/${repository}/pulls/${number}/reviews`, {
          method: "POST",
          body: {
            commit_id: payload.pr.headSha,
            event: plan.event,
            body: plan.body,
            comments: plan.comments.map((comment) => ({
              path: comment.path,
              body: comment.body,
              line: comment.line,
              side: comment.side,
              ...(comment.startLine === undefined
                ? {}
                : { start_line: comment.startLine, start_side: comment.startSide }),
            })),
          },
          maxBytes: MAX_JSON_BYTES,
        }),
    );
    const parsed = apiReview.safeParse(parseJson(response.text, "created review"));
    if (!parsed.success) {
      throw new AssayError({
        code: "SUBMISSION_FAILED",
        message: "GitHub submission returned an unexpected created-review response",
      });
    }
    reviewId = parsed.data.id;
    reviewUrl = parsed.data.html_url;
    reviewState = parsed.data.state;
    created = true;
  }

  const reviewers = await reconcileReviewers(
    client,
    repository,
    number,
    plan,
    config.submit.replaceRequestedReviewers,
  );

  const labelsApplied: string[] = [];
  if (plan.labels.length > 0) {
    await writeCall("applying labels", "issues: write", () =>
      client.request(`/repos/${repository}/issues/${number}/labels`, {
        method: "POST",
        body: { labels: plan.labels },
        maxBytes: MAX_JSON_BYTES,
      }),
    );
    labelsApplied.push(...plan.labels);
  }

  const replies = await postReplies(
    client,
    repository,
    number,
    plan,
    options.context,
  );

  const activeFindingIds = new Set(
    payload.findings
      .filter((finding) => {
        if (finding.anchor === null) return false;
        return (
          payload.verifications.find((entry) => entry.findingId === finding.id)?.status ===
          "confirmed"
        );
      })
      .map((finding) => finding.id),
  );
  const resolvedThreadIds = config.submit.resolveThreads
    ? await resolveStaleThreads(
        config,
        token,
        repository,
        number,
        activeFindingIds,
        options.fetch,
      )
    : [];

  return {
    reviewId,
    ...(reviewUrl === undefined ? {} : { reviewUrl }),
    ...(reviewState === undefined ? {} : { reviewState }),
    created,
    event: plan.event,
    inlineComments: plan.comments.length,
    dismissedReviewIds,
    resolvedThreadIds,
    removedReviewers: reviewers.removed,
    labelsApplied,
    requestedReviewers: reviewers.requested,
    replies,
  };
}
