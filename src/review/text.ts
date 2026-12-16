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
    "during",
    "through",
    "across",
    "within",
    "against",
    "toward",
    "towards",
    "upon",
    "via",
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

const TOKEN_ALIASES: Readonly<Record<string, string>> = {
  deadlin: "timeout",
  timeout: "timeout",
};

/** Extracts normalized content tokens for deterministic text comparisons. */
export function contentTokens(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const result = new Set<string>();
  for (const token of tokens) {
    if (STOP_WORDS.has(token)) continue;
    if (token.length < 3 && token !== "no") continue;
    const normalized = stem(token);
    if (normalized.length < 2 || STOP_WORDS.has(normalized)) continue;
    result.add(TOKEN_ALIASES[normalized] ?? normalized);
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
  if (
    normalizedDetail.length >= 16 &&
    normalizedExplanation.includes(normalizedDetail)
  ) {
    return true;
  }
  const detailTokens = contentTokens(detail);
  if (detailTokens.size === 0) return false;
  const explanationTokens = contentTokens(explanation);
  if (explanationTokens.size === 0) return false;
  let covered = 0;
  for (const token of detailTokens) if (explanationTokens.has(token)) covered += 1;
  return covered / detailTokens.size >= 0.9;
}

/** Maximum published review overview length in characters. */
export const OVERVIEW_MAX_CHARS = 500;
/** Maximum published review overview length in sentences. */
export const OVERVIEW_MAX_SENTENCES = 3;

const ABBREVIATION = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|mr|mrs|ms|dr|prof|fig|approx|st|jr|sr)\.$/i;
const INITIAL_AFTER_BOUNDARY = /(?:^|[.!?]\s+)[A-Z]\.$/;
const SINGLE_LETTER_WORD = /(?:^|[\s(])[A-Z]\.$/;
const ACRONYM = /(?:^|[\s(])(?:[A-Z]\.){2,}$/;
const SENTENCE_STARTER =
  /^(?:The|This|That|These|Those|It|We|They|He|She|Then|Next|However|Also|Finally|Meanwhile|After|Before|When|If|For|In|On|At|All|No|But|And|So|Thus|Therefore|First|Second|Third|Fourth|Run|Use|Set|There)\b/;

function isSentenceBoundary(text: string, index: number): boolean {
  const next = text[index + 1];
  if (next !== undefined && !/\s/.test(next)) return false;
  const character = text[index];
  if (character !== ".") return true;
  const before = text.slice(0, index + 1);
  if (ABBREVIATION.test(before) || INITIAL_AFTER_BOUNDARY.test(before)) return false;
  const rest = text.slice(index + 1).trimStart();
  if (ACRONYM.test(before) && /^[a-z]/.test(rest)) return false;
  if (SINGLE_LETTER_WORD.test(before) && /^[A-Z]/.test(rest) && !SENTENCE_STARTER.test(rest)) {
    return false;
  }
  if (text.slice(index, index + 3) === "...") return false;
  return true;
}

function overviewSentences(text: string): string[] {
  const sentences: string[] = [];
  let start = 0;
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    if (
      (character === "." || character === "!" || character === "?") &&
      isSentenceBoundary(text, index)
    ) {
      const sentence = text.slice(start, index + 1).trim();
      if (sentence !== "") sentences.push(sentence);
      index += 1;
      while (index < text.length && /\s/.test(text[index]!)) index += 1;
      start = index;
      continue;
    }
    index += 1;
  }
  const tail = text.slice(start).trim();
  if (tail !== "") sentences.push(tail);
  return sentences;
}

/** Bounds a model-written review overview to a few concise sentences. */
export function boundOverview(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized === "") return "";
  const sentences = overviewSentences(normalized).slice(0, OVERVIEW_MAX_SENTENCES);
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
