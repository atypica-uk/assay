import type { AssayConfig } from "../config/config.js";
import type {
  Finding,
  ReconciliationOutcome,
  Verification,
} from "../contracts/review.js";
import type { PriorReviewThread, ReviewContext } from "../context/context.js";
import { recomputeCompiled, type CompiledReview } from "./foundry/compile.js";

const FINDING_MARKER = /<!--\s*assay-finding:([A-Za-z0-9-]+)\s*-->/g;
const CRITERION_PATTERN = /\*\*[a-z]+\*\*\s*·\s*([^\n—]+?)\s*—/;
const FIX_WORDS = /\b(fix(ed)?|resolv(ed|es)?|addressed|done)\b/i;

function commentBody(comment: { body?: unknown } | null | undefined): string {
  return typeof comment?.body === "string" ? comment.body : "";
}

function threadComments(thread: PriorReviewThread) {
  return Array.isArray(thread.comments) ? thread.comments : [];
}

function markerIds(thread: PriorReviewThread): Set<string> {
  const ids = new Set<string>();
  for (const comment of threadComments(thread)) {
    for (const match of commentBody(comment).matchAll(FINDING_MARKER)) {
      if (match[1] !== undefined) ids.add(match[1]);
    }
  }
  return ids;
}

function parseCriterion(thread: PriorReviewThread): string | undefined {
  for (const comment of threadComments(thread)) {
    const match = CRITERION_PATTERN.exec(commentBody(comment));
    if (match?.[1] !== undefined) return match[1].trim();
  }
  return undefined;
}

function authorReplies(thread: PriorReviewThread) {
  const comments = threadComments(thread);
  const markerIndex = comments.findIndex((comment) =>
    commentBody(comment).includes("<!-- assay-finding:"),
  );
  if (markerIndex === -1) return [];
  return comments
    .slice(markerIndex + 1)
    .filter((comment) => {
      const body = commentBody(comment);
      return (
        !comment.isBot &&
        !body.includes("<!-- assay-finding:") &&
        !body.includes("<!-- assay-reply:")
      );
    });
}

function lineOverlaps(threadLine: number | undefined, finding: Finding): boolean {
  if (threadLine === undefined || finding.anchor === null) return false;
  const start = finding.anchor.startLine;
  const end = finding.anchor.endLine ?? start;
  return threadLine >= start && threadLine <= end;
}

function matchesThread(
  thread: PriorReviewThread,
  finding: Finding,
): "marker" | "location" | undefined {
  if (markerIds(thread).has(finding.id)) return "marker";
  if (finding.anchor === null) return undefined;
  if (thread.path !== finding.anchor.path || !lineOverlaps(thread.line, finding)) {
    return undefined;
  }
  const criterion = parseCriterion(thread);
  return criterion === finding.criterion ? "location" : undefined;
}

/** Correlates prior review threads with new findings and suppresses settled ones. */
export function reconcileCompiled(
  context: ReviewContext,
  config: AssayConfig,
  compiled: CompiledReview,
): CompiledReview {
  if (!config.review.reconcilePriorThreads) return compiled;
  const threads = context.priorThreads ?? [];
  if (threads.length === 0) return compiled;

  const outcomes: ReconciliationOutcome[] = [];
  const suppressed = new Set<string>();
  const matchedThreads = new Set<number>();

  for (const finding of compiled.findings) {
    let chosen: { index: number; match: "marker" | "location" } | undefined;
    for (const [index, thread] of threads.entries()) {
      if (!Array.isArray(thread.comments)) continue;
      const match = matchesThread(thread, finding);
      if (match === undefined) continue;
      matchedThreads.add(index);
      if (chosen === undefined || (match === "marker" && chosen.match !== "marker")) {
        chosen = { index, match };
      }
    }
    if (chosen === undefined) continue;
    const thread = threads[chosen.index]!;
    const hasMarker = markerIds(thread).has(finding.id);
    const path = thread.path ?? finding.anchor?.path;
    const line = thread.line ?? finding.anchor?.startLine;
    const base = {
      threadIndex: chosen.index,
      findingId: finding.id,
      ...(path === undefined ? {} : { path }),
      ...(line === undefined ? {} : { line }),
    };
    const replies = authorReplies(thread);
    if (replies.length > 0) {
      const threadText = threadComments(thread)
        .map(commentBody)
        .filter((body) => !body.includes("<!-- assay-reply:"))
        .join("\n");
      const newEvidence = finding.evidence.filter(
        (evidence) => !threadText.includes(evidence.detail),
      );
      if (newEvidence.length > 0) {
        const evidenceText = newEvidence
          .map((evidence) => evidence.detail)
          .join("; ")
          .slice(0, 3_000);
        outcomes.push({
          ...base,
          status: "unresolved",
          action: "reply",
          reason: "Author replied, but the new review has evidence not present in the prior thread",
          reply: `Still reproducible with new evidence: ${evidenceText}`,
        });
        continue;
      }
      const fixed = replies.some((reply) => FIX_WORDS.test(commentBody(reply)));
      suppressed.add(finding.id);
      outcomes.push({
        ...base,
        status: fixed ? "fixed" : "rebutted",
        action: hasMarker ? "reply_resolve" : "reply",
        reason: fixed
          ? "Author reported the finding fixed and the new review has no new evidence"
          : "Author rebutted the finding and the new review has no new evidence",
        reply: fixed
          ? "Acknowledged as fixed; resolving this thread."
          : "Acknowledged; the previous rebuttal stands and no new evidence was found.",
      });
      continue;
    }
    outcomes.push({
      ...base,
      status: "duplicate",
      action: "keep",
      reason: "Existing unresolved thread matches this finding; not creating a duplicate thread",
    });
  }

  for (const [index, thread] of threads.entries()) {
    if (matchedThreads.has(index) || markerIds(thread).size === 0) continue;
    const path = thread.path;
    const line = thread.line;
    outcomes.push({
      threadIndex: index,
      findingId: null,
      ...(path === undefined ? {} : { path }),
      ...(line === undefined ? {} : { line }),
      status: "fixed",
      action: "reply_resolve",
      reason: "No matching finding was reproduced in the new review",
      reply: "Resolved: no matching finding was reproduced in the latest review.",
    });
  }

  if (outcomes.length === 0) return compiled;
  outcomes.sort((left, right) => left.threadIndex - right.threadIndex);

  const findings = compiled.findings.filter((finding) => !suppressed.has(finding.id));
  const verifications: Verification[] = compiled.verifications.filter(
    (verification) => !suppressed.has(verification.findingId),
  );
  const next = recomputeCompiled(compiled, findings, verifications);
  next.reconciliation = outcomes;
  const counts = {
    fixed: outcomes.filter((outcome) => outcome.status === "fixed").length,
    rebutted: outcomes.filter((outcome) => outcome.status === "rebutted").length,
    unresolved: outcomes.filter((outcome) => outcome.status === "unresolved").length,
    duplicate: outcomes.filter((outcome) => outcome.status === "duplicate").length,
  };
  next.notes = [
    ...compiled.notes,
    `reconciliation: ${counts.fixed} fixed, ${counts.rebutted} rebutted, ${counts.unresolved} unresolved, ${counts.duplicate} duplicate`,
  ];
  return next;
}
