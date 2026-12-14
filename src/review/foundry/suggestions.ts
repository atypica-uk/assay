import { z } from "zod";
import type { AssayConfig } from "../../config/config.js";
import {
  suggestionSchema,
  type Finding,
  type Suggestion,
} from "../../contracts/review.js";
import type { ReviewContext } from "../../context/context.js";
import {
  diffExcerptForPath,
  parseDiffChangedLines,
  suggestionAnchorValid,
  type ParsedDiff,
} from "../diff.js";
import {
  suggestionDecisionSchema,
  type SuggestionItem,
} from "./workflow.js";

/** Observable outcomes of suggestion authoring and vetting. */
export interface SuggestionStats {
  eligible: number;
  accepted: number;
  authored: number;
  rejected: number;
  none: number;
  removed: number;
  reasons: Record<string, number>;
}

export interface PreparedSuggestions {
  findings: Finding[];
  items: SuggestionItem[];
  stats: SuggestionStats;
  diff: ParsedDiff;
  maxReplacementChars: number;
}

function bump(reasons: Record<string, number>, reason: string): void {
  reasons[reason] = (reasons[reason] ?? 0) + 1;
}

function stripSuggestion(finding: Finding): Finding {
  if (finding.suggestion === undefined) return finding;
  return { ...finding, suggestion: null };
}

function styleContext(context: ReviewContext): string {
  const files = [
    ...(context.policyFiles ?? []),
    ...(context.template === undefined ? [] : [context.template]),
  ].slice(0, 5);
  return files
    .map((file) => `# ${file.path}\n${file.content.slice(0, 1_200)}`)
    .join("\n\n")
    .slice(0, 4_000);
}

function validateSuggestion(
  diff: ParsedDiff,
  finding: Finding,
  suggestion: Suggestion,
  maxReplacementChars: number,
): string | undefined {
  if (finding.anchor === null || finding.anchor.side !== "RIGHT") {
    return "anchor-not-right-side";
  }
  if (suggestion.path !== finding.anchor.path) return "path-mismatch";
  if (suggestion.replacement.length > maxReplacementChars) return "replacement-too-large";
  if (!suggestionAnchorValid(diff, suggestion)) return "anchor-not-in-diff";
  const parsed = suggestionSchema.safeParse(suggestion);
  return parsed.success ? undefined : "schema-invalid";
}

/** Deterministically prepares eligible findings for suggestion vetting. */
export function prepareSuggestions(
  context: ReviewContext,
  config: AssayConfig,
  findings: readonly Finding[],
  verifiedStatus: (findingId: string) => string,
): PreparedSuggestions {
  const settings = config.review.suggestions;
  const diff = parseDiffChangedLines(context.diff);
  const style = styleContext(context);
  const stats: SuggestionStats = {
    eligible: 0,
    accepted: 0,
    authored: 0,
    rejected: 0,
    none: 0,
    removed: 0,
    reasons: {},
  };
  const items: SuggestionItem[] = [];
  const nextFindings = findings.map((finding) => ({ ...finding }));

  for (const finding of nextFindings) {
    if (!settings.enabled) {
      if (finding.suggestion !== undefined && finding.suggestion !== null) {
        stats.removed += 1;
        bump(stats.reasons, "disabled");
        Object.assign(finding, stripSuggestion(finding));
      }
      continue;
    }
    if (verifiedStatus(finding.id) !== "confirmed") {
      if (finding.suggestion !== undefined && finding.suggestion !== null) {
        stats.removed += 1;
        bump(stats.reasons, "finding-not-confirmed");
        Object.assign(finding, stripSuggestion(finding));
      }
      continue;
    }
    const anchor = finding.anchor;
    const anchorUsable =
      anchor !== null &&
      anchor.side === "RIGHT" &&
      suggestionAnchorValid(diff, {
        path: anchor.path,
        startLine: anchor.startLine,
        ...(anchor.endLine === undefined ? {} : { endLine: anchor.endLine }),
      });
    if (!anchorUsable) {
      if (finding.suggestion !== undefined && finding.suggestion !== null) {
        stats.removed += 1;
        bump(stats.reasons, "anchored-outside-diff");
        Object.assign(finding, stripSuggestion(finding));
      }
      continue;
    }
    const candidate = finding.suggestion ?? null;
    if (candidate !== null) {
      const problem = validateSuggestion(
        diff,
        finding,
        candidate,
        settings.maxReplacementChars,
      );
      if (problem !== undefined) {
        stats.removed += 1;
        bump(stats.reasons, problem);
        Object.assign(finding, stripSuggestion(finding));
        continue;
      }
    }
    if (items.length >= settings.maxCount) {
      if (candidate !== null) {
        stats.removed += 1;
        bump(stats.reasons, "max-count");
        Object.assign(finding, stripSuggestion(finding));
      }
      continue;
    }
    items.push({
      key: finding.id,
      finding,
      candidate,
      diffExcerpt: diffExcerptForPath(diff, anchor.path) ?? "",
      styleContext: style,
    });
  }

  stats.eligible = items.length;
  return {
    findings: nextFindings,
    items,
    stats,
    diff,
    maxReplacementChars: settings.maxReplacementChars,
  };
}

const artifactSchema = z.array(
  z.looseObject({
    item: z.looseObject({ key: z.string().min(1) }),
    artifacts: z.looseObject({ decision: z.unknown().optional() }),
  }),
);

/** Applies vetting results, dropping rejected/invalid/duplicate suggestions only. */
export function applySuggestionResults(
  prepared: PreparedSuggestions,
  artifact: unknown,
): { findings: Finding[]; stats: SuggestionStats } {
  const stats: SuggestionStats = {
    ...prepared.stats,
    reasons: { ...prepared.stats.reasons },
  };
  const findings = prepared.findings.map((finding) => ({ ...finding }));
  const byId = new Map(findings.map((finding) => [finding.id, finding]));
  const parsed = artifactSchema.safeParse(artifact);
  const decisions = new Map<string, unknown>();
  for (const entry of parsed.success ? parsed.data : []) {
    decisions.set(entry.item.key, entry.artifacts.decision);
  }
  const seen = new Set<string>();

  for (const item of prepared.items) {
    const finding = byId.get(item.key);
    if (finding === undefined) continue;
    const raw = decisions.get(item.key);
    const decision = suggestionDecisionSchema.safeParse(raw);
    if (!decision.success) {
      stats.rejected += 1;
      bump(stats.reasons, "vetting-unavailable-or-invalid");
      Object.assign(finding, stripSuggestion(finding));
      continue;
    }
    if (decision.data.decision === "reject" || decision.data.decision === "none") {
      if (decision.data.decision === "reject") stats.rejected += 1;
      else stats.none += 1;
      Object.assign(finding, stripSuggestion(finding));
      continue;
    }
    const suggestion = decision.data.suggestion;
    if (suggestion === null) {
      stats.rejected += 1;
      bump(stats.reasons, "missing-suggestion");
      Object.assign(finding, stripSuggestion(finding));
      continue;
    }
    const problem = validateSuggestion(
      prepared.diff,
      finding,
      suggestion,
      prepared.maxReplacementChars,
    );
    if (problem !== undefined) {
      stats.rejected += 1;
      bump(stats.reasons, problem);
      Object.assign(finding, stripSuggestion(finding));
      continue;
    }
    const end = suggestion.endLine ?? suggestion.startLine;
    const duplicateKey = `${suggestion.path}\u0000${suggestion.startLine}\u0000${end}\u0000${suggestion.replacement}`;
    if (seen.has(duplicateKey)) {
      if (decision.data.decision === "author") stats.authored -= 1;
      stats.rejected += 1;
      bump(stats.reasons, "duplicate");
      Object.assign(finding, stripSuggestion(finding));
      continue;
    }
    seen.add(duplicateKey);
    finding.suggestion = suggestion;
    stats.accepted += 1;
    if (decision.data.decision === "author") stats.authored += 1;
  }

  return { findings, stats };
}

/** Formats a bounded suggestion summary line for coverage notes. */
export function suggestionNote(stats: SuggestionStats): string | undefined {
  const totalChanges = stats.accepted + stats.rejected + stats.none;
  if (totalChanges === 0 && stats.removed === 0) return undefined;
  const reasons = Object.entries(stats.reasons)
    .map(([reason, count]) => `${reason}:${count}`)
    .join(",");
  return `suggestions: ${stats.accepted} accepted (${stats.authored} authored), ${stats.rejected + stats.removed} rejected, ${stats.none} none${reasons === "" ? "" : ` [${reasons}]`}`.slice(
    0,
    300,
  );
}
