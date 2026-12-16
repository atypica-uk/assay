import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FoundryError,
  type Foundry,
  type FoundryEvent,
  type RunInput,
} from "@atypica/foundry";
import { describe, expect, it } from "vitest";
import { assayConfigSchema, limitsSchema } from "../src/config/config.js";
import {
  parseReviewPayload,
  type FindingDraft,
  type ReviewPayload,
  type Suggestion,
} from "../src/contracts/review.js";
import { loadContext } from "../src/context/context.js";
import { diffExcerptForPath, parseDiffChangedLines, suggestionAnchorValid } from "../src/review/diff.js";
import { createFoundryReviewEngine } from "../src/review/foundry/engine.js";
import { buildAgents } from "../src/review/foundry/workflow.js";
import { resolveReviewProfile } from "../src/review/profile.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const context = loadContext({
  fixture: path.join(repoRoot, "fixtures/pr-basic"),
  limits: limitsSchema.parse({}),
});

type Handler = (agent: string, input: RunInput) => string | Error | Promise<string | Error>;

function config(review: Record<string, unknown> = {}, warning = false) {
  const settings = assayConfigSchema.parse({
    version: 1,
    model: { provider: "test", model: "test-model" },
    review: {
      finders: 1,
      suggestions: { enabled: true, ...(typeof review.suggestions === "object" ? review.suggestions : {}) },
      ...review,
    },
  });
  void warning;
  return settings;
}

function fakeFoundry(handler: Handler): Foundry {
  const agents = new Map(
    buildAgents(resolveReviewProfile(config()).config).map((entry) => [entry.id, entry]),
  );
  const foundry: Foundry = {
    mode: "embedded",
    instanceID: undefined,
    agents,
    run: async () => {
      throw new Error("not used");
    },
    runCommand: async () => {
      throw new Error("not used");
    },
    subscribeExecutor: () => () => {},
    stream: (agent, input) =>
      (async function* (): AsyncGenerator<FoundryEvent> {
        const output = await handler(String(agent), input);
        if (output instanceof Error) {
          yield {
            type: "run.failed",
            error: new FoundryError({ code: "RUN_FAILED", message: output.message }),
          };
          return;
        }
        yield {
          type: "run.completed",
          result: { runID: "run", sessionID: "session", output, status: "completed" },
        };
      })(),
    close: async () => {},
  };
  return foundry;
}

function draft(options: {
  title: string;
  suggestion?: Suggestion | null;
  line?: number;
  severity?: "blocker" | "major" | "minor" | "nit";
}): FindingDraft {
  const line = options.line ?? 24;
  return {
    criterion: "correctness",
    severity: options.severity ?? "major",
    title: options.title,
    body: `${options.title} body`,
    confidence: 0.85,
    anchor: {
      path: "src/fetch.ts",
      startLine: line,
      endLine: line,
      side: "RIGHT",
    },
    evidence: [],
    suggestion: options.suggestion === undefined ? null : options.suggestion,
  };
}

function suggestion(path = "src/fetch.ts", startLine = 24, endLine = 27, replacement = "return fresh;"): Suggestion {
  return {
    path,
    startLine,
    endLine,
    replacement,
    rationale: "Fixes the retry path.",
  };
}

function verdictJson(): string {
  return JSON.stringify({
    verdict: "confirmed",
    reason: "supported",
    confidence: 0.9,
    evidence: [],
  });
}

async function reviewWith(
  drafts: FindingDraft[],
  suggest: (prompt: string, input: RunInput) => string | Error,
  settings = config(),
  onEvent?: (event: unknown) => void,
): Promise<ReviewPayload> {
  const foundry = fakeFoundry((agent, input) => {
    if (agent === "assay-finder") return JSON.stringify(drafts);
    if (agent === "assay-verifier") return verdictJson();
    if (agent === "assay-suggester") return suggest(input.prompt, input);
    if (agent === "assay-summarizer") {
      return JSON.stringify({ overview: "summary", residualRisks: [] });
    }
    return new Error(`unexpected agent ${agent}`);
  });
  const engine = createFoundryReviewEngine({ create: async () => foundry });
  const payload = parseReviewPayload(
    await engine.review(context, settings, {
      workspace: repoRoot,
      env: {},
      ...(onEvent === undefined ? {} : { onEvent }),
    }),
  );
  return payload;
}

describe("diff anchors", () => {
  it("parses new-side changed lines and rejects stale or invalid anchors", () => {
    const parsed = parseDiffChangedLines(context.diff);
    const file = parsed.files.get("src/fetch.ts");
    expect(file?.addedLines.has(24)).toBe(true);
    expect(file?.newLines.has(18)).toBe(true);
    expect(
      suggestionAnchorValid(parsed, { path: "src/fetch.ts", startLine: 24, endLine: 27 }),
    ).toBe(true);
    expect(
      suggestionAnchorValid(parsed, { path: "src/fetch.ts", startLine: 100, endLine: 100 }),
    ).toBe(false);
    expect(
      suggestionAnchorValid(parsed, { path: "src/fetch.ts", startLine: 18, endLine: 18 }),
    ).toBe(false);
    expect(
      suggestionAnchorValid(parsed, { path: "src/other.ts", startLine: 24 }),
    ).toBe(false);
    expect(
      suggestionAnchorValid(parsed, { path: "src/fetch.ts", startLine: 1, endLine: 300 }),
    ).toBe(false);
    expect(diffExcerptForPath(parsed, "src/fetch.ts")).toContain("fetchWithRetry");
    expect(diffExcerptForPath(parsed, "missing.ts")).toBeUndefined();
  });

  it("treats plus/dash-prefixed content inside a hunk as content, not file headers", () => {
    const diff = [
      "diff --git a/src/weird.ts b/src/weird.ts",
      "--- a/src/weird.ts",
      "+++ b/src/weird.ts",
      "@@ -1,3 +1,3 @@",
      " context",
      "+++ added content beginning pluses",
      "--- removed content beginning dashes",
      "-old line",
      "+const x = 1;",
    ].join("\n");
    const parsed = parseDiffChangedLines(diff);
    const file = parsed.files.get("src/weird.ts");
    expect(file).toBeDefined();
    expect([...(file?.newLines ?? [])].sort((a, b) => a - b)).toEqual([1, 2, 3]);
    expect([...(file?.addedLines ?? [])].sort((a, b) => a - b)).toEqual([2, 3]);
    expect(parsed.files.size).toBe(1);
  });
});

describe("suggestion vetting", () => {
  it("accepts a valid candidate and records suggestion counts", async () => {
    const candidate = suggestion();
    let prompt = "";
    const events: unknown[] = [];
    const payload = await reviewWith(
      [draft({ title: "Deadline ignored", suggestion: candidate })],
      (inputPrompt) => {
        prompt = inputPrompt;
        return JSON.stringify({
          decision: "accept",
          reason: "applies cleanly",
          suggestion: candidate,
        });
      },
      config(),
      (event) => events.push(event),
    );

    expect(payload.findings[0]!.suggestion).toEqual(candidate);
    expect(prompt).toContain("Deadline ignored");
    expect(prompt).toContain("fetchWithRetry");
    expect(
      payload.summary.coverage.notes.some((note) =>
        note.startsWith("suggestions: 1 accepted"),
      ),
    ).toBe(true);
    expect(
      events.some((event) => (event as { workflowID?: string }).workflowID === "assay-suggest"),
    ).toBe(true);
  });

  it("removes a vetted-out suggestion without removing the finding", async () => {
    const findings = (await reviewWith(
      [draft({ title: "Deadline ignored", suggestion: suggestion() })],
      () =>
        JSON.stringify({
          decision: "reject",
          reason: "replacement does not fix the finding",
          suggestion: null,
        }),
    )).findings;
    expect(findings).toHaveLength(1);
    expect(findings[0]!.suggestion ?? null).toBeNull();
  });

  it("authors a valid suggestion when the finder supplied none", async () => {
    const authored = suggestion();
    const findings = (await reviewWith([draft({ title: "Needs cleanup", suggestion: null })], () =>
      JSON.stringify({
        decision: "author",
        reason: "authored",
        suggestion: authored,
      }),
    )).findings;
    expect(findings[0]!.suggestion).toEqual(authored);
  });

  it("rejects non-applyable, stale-anchor and duplicate suggestions", async () => {
    const stale = (await reviewWith(
      [draft({ title: "Stale", suggestion: suggestion("src/fetch.ts", 900, 900) })],
      () => new Error("must not call suggester for stale anchor"),
    )).findings;
    expect(stale[0]!.suggestion ?? null).toBeNull();

    const nonApplyable = (await reviewWith(
      [draft({ title: "Outside", suggestion: suggestion() })],
      () =>
        JSON.stringify({
          decision: "accept",
          reason: "bad range",
          suggestion: suggestion("src/fetch.ts", 900, 900),
        }),
    )).findings;
    expect(nonApplyable[0]!.suggestion ?? null).toBeNull();

    const shared = suggestion("src/fetch.ts", 24, 24, "return retry();");
    const duplicate = (await reviewWith(
      [
        draft({ title: "First duplicate", suggestion: shared, line: 24 }),
        draft({ title: "Second duplicate", suggestion: shared, line: 24 }),
      ],
      () =>
        JSON.stringify({
          decision: "accept",
          reason: "ok",
          suggestion: shared,
        }),
    )).findings;
    expect(duplicate).toHaveLength(2);
    expect(duplicate.filter((finding) => finding.suggestion !== null && finding.suggestion !== undefined)).toHaveLength(1);
    expect(duplicate[0]!.suggestion?.replacement).toBe(shared.replacement);
  });

  it("caps suggestion authoring and vetting by maxCount", async () => {
    let calls = 0;
    const drafts = [
      draft({ title: "One", suggestion: suggestion("src/fetch.ts", 24, 24, "a") }),
      draft({ title: "Two", suggestion: suggestion("src/fetch.ts", 25, 25, "b") }),
      draft({ title: "Three", suggestion: suggestion("src/fetch.ts", 26, 26, "c") }),
    ];
    const findings = (await reviewWith(
      drafts,
      (prompt) => {
        calls += 1;
        const replacement = prompt.includes("Three") ? "c" : prompt.includes("Two") ? "b" : "a";
        const line = prompt.includes("Three") ? 26 : prompt.includes("Two") ? 25 : 24;
        return JSON.stringify({
          decision: "accept",
          reason: "ok",
          suggestion: suggestion("src/fetch.ts", line, line, replacement),
        });
      },
      config({ suggestions: { enabled: true, maxCount: 2 } }),
    )).findings;
    expect(calls).toBe(2);
    const withSuggestion = findings.filter(
      (finding) => finding.suggestion !== null && finding.suggestion !== undefined,
    );
    expect(withSuggestion).toHaveLength(2);
  });

  it("keeps findings and drops suggestions when vetting fails", async () => {
    const findings = (await reviewWith(
      [draft({ title: "Vetting failure", suggestion: suggestion() })],
      () => new Error("suggester down"),
    )).findings;
    expect(findings).toHaveLength(1);
    expect(findings[0]!.suggestion ?? null).toBeNull();
  });
});
