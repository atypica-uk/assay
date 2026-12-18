import { z } from "zod";
import {
  findingDraftSchema,
  findingId,
  type FindingDraft,
  type FindingSeverity,
} from "../../contracts/review.js";
import { AssayError } from "../../errors.js";
import { contentTokens, tokenSimilarity } from "../text.js";

/** The findings one finder produced. */
export interface FinderResult {
  id: string;
  drafts?: unknown;
}

/** One original finder candidate that was merged into a draft group. */
export interface DraftSource {
  finder: number;
  findingId: string;
}

/** One group of duplicate finder candidates that will be verified once. */
export interface DraftGroup {
  key: string;
  draft: FindingDraft;
  sources: DraftSource[];
  originKeys: string[];
  candidates: FindingDraft[];
}

const severityRank: Record<FindingSeverity, number> = {
  nit: 0,
  minor: 1,
  major: 2,
  blocker: 3,
};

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

function finderNumber(id: string, fallback: number): number {
  const match = /(\d+)$/.exec(id);
  if (match === null) return fallback;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

/** Reads the configured finder artifacts from a completed find workflow. */
export function finderResults(
  config: { review: { finders: number } },
  artifacts: Readonly<Record<string, unknown>>,
): FinderResult[] {
  return Array.from({ length: config.review.finders }, (_, index) => ({
    id: `finder-${index + 1}`,
    drafts: artifacts[`findings-${index + 1}`],
  }));
}

/** Validates finder drafts and groups duplicate candidates deterministically. */
export function groupFinderResults(finders: readonly FinderResult[]): DraftGroup[] {
  const groups: DraftGroup[] = [];
  for (const [position, finder] of finders.entries()) {
    if (finder.drafts === undefined) continue;
    const parsed = z.array(findingDraftSchema).max(200).safeParse(finder.drafts);
    if (!parsed.success) {
      throw new AssayError({
        code: "REVIEW_FAILED",
        message: `Finder "${finder.id}" produced invalid findings`,
      });
    }
    const finderIndex = finderNumber(finder.id, position + 1);
    for (const [index, draft] of parsed.data.entries()) {
      const originKey = `${finder.id}:${index}`;
      const source: DraftSource = {
        finder: finderIndex,
        findingId: findingId(draft),
      };
      let best: { group: DraftGroup; score: number } | undefined;
      for (const group of groups) {
        for (const candidate of group.candidates) {
          const score = duplicateScore(candidate, draft);
          if (score > 0 && (best === undefined || score > best.score)) {
            best = { group, score };
          }
        }
      }
      if (best === undefined) {
        groups.push({
          key: originKey,
          draft,
          sources: [source],
          originKeys: [originKey],
          candidates: [draft],
        });
      } else {
        best.group.draft = mergeDraft(best.group.draft, draft);
        best.group.sources.push(source);
        best.group.originKeys.push(originKey);
        best.group.candidates.push(draft);
      }
    }
  }
  return groups;
}
