import type { Suggestion } from "../contracts/review.js";

/** Bounded changed-line index parsed from a unified diff. */
export interface ParsedDiff {
  files: Map<
    string,
    {
      newLines: Set<number>;
      addedLines: Set<number>;
      text: string;
    }
  >;
}

const MAX_SUGGESTION_LINES = 200;
const MAX_EXCERPT_CHARS = 6_000;

function parseNewPath(line: string): string | undefined {
  const rest = line.slice(4);
  if (rest === "/dev/null") return undefined;
  if (rest.startsWith("b/")) return rest.slice(2);
  return rest;
}

/** Parses unified diff new-side line numbers and per-file excerpts. */
export function parseDiffChangedLines(diff: string): ParsedDiff {
  const files: ParsedDiff["files"] = new Map();
  let blockLines: string[] = [];
  let blockPath: string | undefined;
  let newLines = new Set<number>();
  let addedLines = new Set<number>();
  let inHunk = false;
  let sawHunk = false;
  let nextNewLine = 0;

  const flush = (): void => {
    if (blockPath !== undefined) {
      const existing = files.get(blockPath);
      const text = blockLines.join("\n");
      if (existing === undefined) {
        files.set(blockPath, { newLines, addedLines, text });
      } else {
        for (const line of newLines) existing.newLines.add(line);
        for (const line of addedLines) existing.addedLines.add(line);
        existing.text = `${existing.text}\n${text}`.slice(0, MAX_EXCERPT_CHARS * 4);
      }
    }
    blockLines = [];
    blockPath = undefined;
    newLines = new Set<number>();
    addedLines = new Set<number>();
    inHunk = false;
    sawHunk = false;
  };

  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      blockLines.push(line);
      continue;
    }
    if (blockLines.length === 0 && !line.startsWith("diff --git ")) {
      continue;
    }
    blockLines.push(line);
    if (!sawHunk && line.startsWith("+++ ")) {
      blockPath = parseNewPath(line);
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@ ")) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (match?.[1] !== undefined) {
        nextNewLine = Number(match[1]);
        inHunk = true;
        sawHunk = true;
      }
      continue;
    }
    if (!inHunk || blockPath === undefined) continue;
    const marker = line[0];
    if (marker === "+") {
      newLines.add(nextNewLine);
      addedLines.add(nextNewLine);
      nextNewLine += 1;
    } else if (marker === " ") {
      newLines.add(nextNewLine);
      nextNewLine += 1;
    } else if (marker === "-" || marker === "\\") {
      continue;
    } else {
      inHunk = false;
    }
  }
  flush();
  return { files };
}

/** Whether a suggestion range lies on new-side lines present in the diff. */
export function suggestionAnchorValid(
  parsed: ParsedDiff,
  suggestion: Pick<Suggestion, "path" | "startLine" | "endLine">,
): boolean {
  const file = parsed.files.get(suggestion.path);
  if (file === undefined) return false;
  const start = suggestion.startLine;
  const end = suggestion.endLine ?? start;
  if (end < start || end - start > MAX_SUGGESTION_LINES) return false;
  let touchesAddedLine = false;
  for (let line = start; line <= end; line += 1) {
    if (!file.newLines.has(line)) return false;
    if (file.addedLines.has(line)) touchesAddedLine = true;
  }
  return touchesAddedLine;
}

/** Returns a bounded diff excerpt for one changed file. */
export function diffExcerptForPath(parsed: ParsedDiff, filePath: string): string | undefined {
  const text = parsed.files.get(filePath)?.text;
  if (text === undefined) return undefined;
  return text.slice(0, MAX_EXCERPT_CHARS);
}
