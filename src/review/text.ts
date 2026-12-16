function stem(word: string): string {
  let result = word;
  if (result.length > 4 && result.endsWith("ies")) {
    result = `${result.slice(0, -3)}y`;
  } else if (result.length > 5 && result.endsWith("ing")) {
    result = result.slice(0, -3);
  } else if (result.length > 4 && result.endsWith("ed")) {
    result = result.slice(0, -2);
  } else if (result.length > 4 && result.endsWith("es")) {
    result = result.slice(0, -2);
  } else if (result.length > 3 && result.endsWith("s")) {
    result = result.slice(0, -1);
  }
  if (result.length > 4 && result.endsWith("e")) result = result.slice(0, -1);
  return result;
}

const STOP_WORDS = new Set(
  [
    "the",
    "and",
    "that",
    "this",
    "with",
    "from",
    "into",
    "when",
    "then",
    "than",
    "are",
    "was",
    "were",
    "have",
    "has",
    "had",
    "for",
    "but",
    "its",
    "can",
    "could",
    "would",
    "should",
    "may",
    "might",
    "will",
    "must",
    "does",
    "do",
    "did",
    "is",
    "be",
    "been",
    "being",
    "to",
    "of",
    "in",
    "on",
    "at",
    "by",
    "as",
    "or",
    "if",
    "a",
    "an",
    "we",
    "you",
    "they",
    "their",
    "there",
    "which",
    "who",
    "what",
    "so",
    "such",
    "also",
    "more",
    "less",
    "any",
    "all",
    "each",
    "per",
    "only",
    "just",
    "very",
    "too",
    "out",
    "up",
    "down",
    "over",
    "under",
    "about",
    "before",
    "after",
    "while",
    "because",
    "however",
    "instead",
    "still",
    "already",
    "always",
    "some",
    "every",
    "other",
    "same",
    "used",
    "using",
    "use",
    "make",
    "makes",
    "made",
    "one",
    "two",
    "three",
    "finding",
    "findings",
    "issue",
    "issues",
    "bug",
    "bugs",
    "problem",
    "problems",
    "body",
    "first",
    "second",
    "third",
    "next",
    "another",
    "ignore",
    "ignores",
    "ignored",
    "ignoring",
    "miss",
    "misses",
    "missed",
    "missing",
    "fail",
    "fails",
    "failed",
    "failing",
    "failure",
    "failures",
    "broken",
    "wrong",
    "incorrect",
    "fix",
    "fixes",
    "fixed",
    "handle",
    "handles",
    "handled",
    "handling",
    "check",
    "checks",
    "checked",
    "checking",
  ].flatMap((word) => [word, stem(word)]),
);

/** Extracts normalized content tokens for deterministic text comparisons. */
export function contentTokens(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const result = new Set<string>();
  for (const token of tokens) {
    if (STOP_WORDS.has(token)) continue;
    if (token.length < 3 && token !== "no") continue;
    const normalized = stem(token);
    if (normalized.length >= 2 && !STOP_WORDS.has(normalized)) result.add(normalized);
  }
  return result;
}

/** Dice similarity between two token sets (0..1). */
export function tokenSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection += 1;
  return (2 * intersection) / (left.size + right.size);
}

/** Returns true when an evidence detail only repeats the explanation text. */
export function isRepetitiveDetail(detail: string, explanation: string): boolean {
  const normalizedDetail = detail.toLowerCase().replace(/\s+/g, " ").trim();
  const normalizedExplanation = explanation.toLowerCase().replace(/\s+/g, " ").trim();
  if (normalizedDetail === "" || normalizedExplanation === "") return false;
  if (normalizedExplanation.includes(normalizedDetail)) return true;
  const detailTokens = contentTokens(detail);
  if (detailTokens.size === 0) return true;
  const explanationTokens = contentTokens(explanation);
  let covered = 0;
  for (const token of detailTokens) if (explanationTokens.has(token)) covered += 1;
  return covered / detailTokens.size >= 0.75;
}

/** Maximum published review overview length in characters. */
export const OVERVIEW_MAX_CHARS = 500;
/** Maximum published review overview length in sentences. */
export const OVERVIEW_MAX_SENTENCES = 3;

/** Bounds a model-written review overview to a few concise sentences. */
export function boundOverview(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized === "") return "";
  const sentences = normalized
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => sentence.length > 0)
    .slice(0, OVERVIEW_MAX_SENTENCES);
  let bounded = sentences.join(" ");
  if (bounded.length <= OVERVIEW_MAX_CHARS) return bounded;
  bounded = bounded.slice(0, OVERVIEW_MAX_CHARS - 1).trimEnd();
  const sentenceBoundary = Math.max(
    bounded.lastIndexOf(". "),
    bounded.lastIndexOf("! "),
    bounded.lastIndexOf("? "),
  );
  if (sentenceBoundary >= Math.floor(OVERVIEW_MAX_CHARS / 2)) {
    return bounded.slice(0, sentenceBoundary + 1);
  }
  return `${bounded.replace(/[.,;:!?]+$/, "")}…`;
}
