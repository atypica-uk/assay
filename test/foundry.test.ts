import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FoundryError,
  type Foundry,
  type FoundryEvent,
  type RunInput,
} from "@atypica/foundry";
import { describe, expect, it } from "vitest";
import { limitsSchema, assayConfigSchema } from "../src/config/config.js";
import {
  findingId,
  parseReviewPayload,
  type ReviewPayload,
} from "../src/contracts/review.js";
import { loadContext } from "../src/context/context.js";
import { AssayError } from "../src/errors.js";
import {
  buildPayload,
  compileFindings,
  summaryInput,
  type CompiledReview,
} from "../src/review/foundry/compile.js";
import { summarizerPrompt } from "../src/review/foundry/prompts.js";
import { planSubmission } from "../src/github/submit.js";
import { noopReviewEngine } from "../src/review/engine.js";
import { OVERVIEW_MAX_CHARS, OVERVIEW_MAX_SENTENCES } from "../src/review/text.js";
import { createFoundryReviewEngine } from "../src/review/foundry/engine.js";
import { runReview } from "../src/review/run.js";
import {
  buildAgents,
  buildFoundryConfig,
  FIND_MODEL_SET,
  SUMMARIZE_MODEL_SET,
  VERIFY_MODEL_SET,
} from "../src/review/foundry/workflow.js";
import { resolveReviewProfile } from "../src/review/profile.js";
import { ReviewTelemetry } from "../src/telemetry/collector.js";
import { createTelemetryForConfig } from "../src/telemetry/config.js";
import { renderJobSummary } from "../src/telemetry/render.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const fixture = path.join(repoRoot, "fixtures/pr-basic");
const limits = limitsSchema.parse({});
const context = loadContext({ fixture, limits });

type Handler = (agent: string, input: RunInput) => string | Error | Promise<string | Error>;

function fakeFoundry(
  handler: Handler,
  usageModels: Partial<Record<string, { providerID: string; modelID: string }>> = {},
): { foundry: Foundry; closed: () => boolean } {
  const agents = new Map(
    buildAgents(resolveReviewProfile(config()).config).map((entry) => [entry.id, entry]),
  );
  let closed = false;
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
        if (output instanceof FoundryError) {
          yield { type: "run.failed", error: output };
          return;
        }
        if (output instanceof Error) {
          yield {
            type: "run.failed",
            error: new FoundryError({ code: "RUN_FAILED", message: output.message }),
          };
          return;
        }
        const usage = usageModels[String(agent)];
        yield {
          type: "run.completed",
          result: {
            runID: "run",
            sessionID: "session",
            output,
            status: "completed",
            ...(usage === undefined
              ? {}
              : { usage: { inputTokens: 0, outputTokens: 0, cost: 0, model: usage } }),
          },
        };
      })(),
    close: async () => {
      closed = true;
    },
  };
  return { foundry, closed: () => closed };
}

function config(overrides: {
  finders?: number;
  limits?: Partial<typeof limits>;
  review?: Record<string, unknown>;
} = {}) {
  return assayConfigSchema.parse({
    version: 1,
    model: { provider: "test", model: "test-model" },
    review: {
      suggestions: { enabled: false },
      finders: overrides.finders ?? 2,
      ...overrides.review,
    },
    ...(overrides.limits === undefined ? {} : { limits: overrides.limits }),
  });
}

interface DraftOptions {
  title: string;
  severity?: "blocker" | "major" | "minor" | "nit";
  anchor?: { path: string; startLine: number } | null;
  body?: string;
}

function draft(options: DraftOptions) {
  return {
    criterion: "correctness",
    severity: options.severity ?? "major",
    title: options.title,
    body: options.body ?? `${options.title} body`,
    confidence: 0.8,
    anchor:
      options.anchor === null
        ? null
        : {
            path: options.anchor?.path ?? "src/fetch.ts",
            startLine: options.anchor?.startLine ?? 24,
            endLine: options.anchor?.startLine ?? 24,
            side: "RIGHT" as const,
          },
    evidence: [],
    suggestion: null,
  };
}

function confirmedMap(finders: Array<{ id: string; count: number }>, status: "confirmed" | "refuted" = "confirmed") {
  const map = new Map<string, { status: "confirmed" | "refuted"; reason: string; evidence: never[]; confidence: number }>();
  for (const finder of finders) {
    for (let index = 0; index < finder.count; index += 1) {
      map.set(`${finder.id}:${index}`, {
        status,
        reason: status === "confirmed" ? "supported by the code" : "not reproducible",
        evidence: [],
        confidence: 0.9,
      });
    }
  }
  return map;
}

async function review(
  engine: ReturnType<typeof createFoundryReviewEngine>,
  settings = config(),
  options: Parameters<typeof engine.review>[2] = { workspace: repoRoot, env: {} },
): Promise<ReviewPayload> {
  return parseReviewPayload(await engine.review(context, settings, options));
}

describe("foundry compile", () => {
  const finding = draft({ title: "Retry loop ignores the deadline" });

  it("dedupes by anchor, criterion and normalized title", () => {
    const compiled = compileFindings(
      context,
      config(),
      [
        { id: "finder-1", drafts: [finding] },
        {
          id: "finder-2",
          drafts: [{ ...finding, title: "  retry LOOP ignores the deadline " }],
        },
      ],
      { verifications: confirmedMap([
        { id: "finder-1", count: 1 },
        { id: "finder-2", count: 1 },
      ]) },
    );

    expect(compiled.findings).toHaveLength(1);
    expect(compiled.findings[0]!.severity).toBe("major");
    expect(compiled.verifications[0]!.status).toBe("confirmed");
    expect(compiled.verdict).toBe("request_changes");
    expect(compiled.blockingFindingIds).toEqual([compiled.findings[0]!.id]);
  });

  it("merges differently worded reports of one issue but keeps distinct issues at the same location", () => {
    const first = draft({ title: "Retry loop ignores the deadline", anchor: { path: "src/fetch.ts", startLine: 24 } });
    first.body =
      "The retry loop never checks the deadline, so retries can run past the configured timeout.";
    const second = draft({
      title: "Requests can outlive the timeout",
      anchor: { path: "src/fetch.ts", startLine: 25 },
    });
    second.body =
      "The retry loop does not compare current time with the deadline, allowing requests to run past the configured timeout.";
    const distinct = draft({
      title: "Missing null response check",
      anchor: { path: "src/fetch.ts", startLine: 24 },
    });
    distinct.body =
      "The response body is dereferenced before checking for null, causing a crash on empty replies.";
    const timeoutDistinct = draft({
      title: "Fetch request ignores abort",
      anchor: { path: "src/fetch.ts", startLine: 24 },
    });
    timeoutDistinct.body =
      "The retry loop does not observe abort signals and keeps issuing fetch requests after cancellation.";
    const timeoutFirst = draft({
      title: "Fetch request ignores timeout",
      anchor: { path: "src/fetch.ts", startLine: 24 },
    });
    timeoutFirst.body =
      "The fetch request drops the timeout option, so requests can hang indefinitely.";
    const compiled = compileFindings(
      context,
      config(),
      [
        { id: "finder-1", drafts: [first, second, distinct] },
        { id: "finder-2", drafts: [timeoutFirst, timeoutDistinct] },
      ],
      {
        verifications: new Map([
          ["finder-1:0", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
          ["finder-1:1", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
          ["finder-1:2", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
          ["finder-2:0", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
          ["finder-2:1", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
        ]),
      },
    );
    expect(compiled.findings).toHaveLength(4);
    expect(compiled.findings.map((entry) => entry.title)).toContain("Retry loop ignores the deadline");
    expect(compiled.findings.map((entry) => entry.title)).toContain("Missing null response check");
    expect(compiled.findings.map((entry) => entry.title)).toContain("Fetch request ignores timeout");
    expect(compiled.findings.map((entry) => entry.title)).toContain("Fetch request ignores abort");
    expect(compiled.findings[0]!.evidence).toHaveLength(0);

    const abortSignal = draft({ title: "Retry loop does not check abort signal" });
    abortSignal.body = "The retry loop ignores abort signals and continues after cancellation.";
    const deadline = draft({ title: "Retry loop ignores the deadline" });
    deadline.body = "The retry loop never checks the deadline before retrying.";
    const separate = compileFindings(
      context,
      config(),
      [{ id: "finder-1", drafts: [abortSignal, deadline] }],
      {
        verifications: new Map([
          ["finder-1:0", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
          ["finder-1:1", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
        ]),
      },
    );
    expect(separate.findings).toHaveLength(2);

    const timeoutOnRequests = draft({ title: "Retry loop ignores timeout on requests" });
    timeoutOnRequests.body = "Requests can run indefinitely because the timeout option is dropped.";
    const abortOnRequests = draft({ title: "Retry loop ignores abort on requests" });
    abortOnRequests.body = "Cancellation requests are dropped and the loop keeps running after abort.";
    const sameTemplate = compileFindings(
      context,
      config(),
      [{ id: "finder-1", drafts: [timeoutOnRequests, abortOnRequests] }],
      {
        verifications: new Map([
          ["finder-1:0", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
          ["finder-1:1", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
        ]),
      },
    );
    expect(sameTemplate.findings).toHaveLength(2);

    const timerLeak = draft({ title: "Retry leaks timers" });
    timerLeak.body = "Each retry schedules a timer whose handle is never cleared when the attempt settles.";
    const timerNotCleaned = draft({ title: "Retry timer not cleaned" });
    timerNotCleaned.body = "Each retry schedules a timer whose handle is never cleared after the attempt settles.";
    const timerDuplicate = compileFindings(
      context,
      config(),
      [{ id: "finder-1", drafts: [timerLeak, timerNotCleaned] }],
      {
        verifications: new Map([
          ["finder-1:0", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
          ["finder-1:1", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
        ]),
      },
    );
    expect(timerDuplicate.findings).toHaveLength(1);
  });

  it("merges near-identical unanchored findings but not cross-criterion duplicates", () => {
    const left = draft({ title: "Retry loop ignores deadline", anchor: null });
    left.body = "Retries run past the configured deadline because it is never checked.";
    const right = draft({ title: "Timeout not enforced during retry", anchor: null });
    right.body = "Retries run past the configured timeout because it is never checked.";
    const compiled = compileFindings(
      context,
      config(),
      [{ id: "finder-1", drafts: [left, right] }],
      {
        verifications: new Map([
          ["finder-1:0", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
          ["finder-1:1", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
        ]),
      },
    );
    expect(compiled.findings).toHaveLength(1);
    expect(compiled.findings[0]!.title).toBe("Retry loop ignores deadline");
    expect(compiled.findings[0]!.sources).toEqual([
      { finder: 1, findingId: findingId(left) },
      { finder: 1, findingId: findingId(right) },
    ]);

    const distinct = draft({ title: "Changelog omits the retry limit", anchor: null });
    distinct.body = "The changelog does not describe the new retry limit or its default value.";
    const separate = compileFindings(
      context,
      config(),
      [{ id: "finder-1", drafts: [left, distinct] }],
      {
        verifications: new Map([
          ["finder-1:0", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
          ["finder-1:1", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
        ]),
      },
    );
    expect(separate.findings).toHaveLength(2);

    const criterionA = draft({ title: "Retry loop ignores deadline", anchor: { path: "src/fetch.ts", startLine: 24 } });
    criterionA.criterion = "correctness";
    const criterionB = draft({ title: "Retry loop ignores deadline", anchor: { path: "src/fetch.ts", startLine: 24 } });
    criterionB.criterion = "error-handling";
    const cross = compileFindings(
      context,
      config(),
      [{ id: "finder-1", drafts: [criterionA, criterionB] }],
      {
        verifications: new Map([
          ["finder-1:0", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
          ["finder-1:1", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
        ]),
      },
    );
    expect(cross.findings).toHaveLength(2);
  });

  it("merges file-less near-duplicates and reconciles contradictory verdicts", () => {
    const left = draft({
      title: "New `submit.display` keys can't be checked against Assay 0.6.0's schema from this repo",
      anchor: null,
      body: "The new submit.display keys are validated against Assay's schema, which is not present in this repository.",
    });
    left.criterion = "residual-risk";
    const right = draft({
      title: "The new `submit.display` keys can't be checked against a schema in this repository",
      anchor: null,
      body: "The new submit.display keys are validated against Assay's schema and cannot be checked from this repository.",
    });
    right.criterion = "residual-risk";
    const compiled = compileFindings(
      context,
      config(),
      [
        { id: "finder-1", drafts: [left] },
        { id: "finder-2", drafts: [right] },
      ],
      {
        verifications: new Map([
          ["finder-1:0", { status: "confirmed", reason: "schema is missing", evidence: [], confidence: 0.9 }],
          ["finder-2:0", { status: "refuted", reason: "schema is available", evidence: [], confidence: 0.9 }],
        ]),
      },
    );
    expect(compiled.findings).toHaveLength(1);
    expect(compiled.findings[0]!.sources).toEqual([
      { finder: 1, findingId: findingId(left) },
      { finder: 2, findingId: findingId(right) },
    ]);
    expect(compiled.verifications).toHaveLength(1);
    expect(compiled.verifications[0]!.status).toBe("unknown");
    expect(compiled.verifications[0]!.reason).toContain("Verifiers disagreed");
  });

  it("fails closed when verifiers disagree or do not run", () => {
    const conflict = compileFindings(
      context,
      config(),
      [
        { id: "finder-1", drafts: [finding] },
        { id: "finder-2", drafts: [finding] },
      ],
      {
        verifications: new Map([
          ["finder-1:0", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
          ["finder-2:0", { status: "refuted", reason: "not reproducible", evidence: [], confidence: 0.9 }],
        ]),
      },
    );
    expect(conflict.verifications[0]!.status).toBe("unknown");
    expect(conflict.verdict).toBe("comment");
    expect(conflict.blockingFindingIds).toEqual([]);

    const unverified = compileFindings(context, config(), [
      { id: "finder-1", drafts: [finding] },
    ]);
    expect(unverified.verifications[0]!.status).toBe("unknown");
    expect(unverified.residualRisks).not.toContain("Some findings could not be verified.");

    for (const mixedStatus of ["confirmed", "refuted"] as const) {
      const mixed = compileFindings(
        context,
        config(),
        [
          { id: "finder-1", drafts: [finding] },
          { id: "finder-2", drafts: [finding] },
        ],
        {
          verifications: new Map([
            ["finder-1:0", { status: mixedStatus, reason: "valid verdict", evidence: [], confidence: 0.9 }],
            ["finder-2:0", { status: "unknown", reason: "verifier failed", evidence: [] }],
          ]),
        },
      );
      expect(mixed.verifications[0]!.status).toBe("unknown");
      expect(mixed.verdict).toBe("comment");
    }
  });

  it("uses verifier confidence and keeps refuted verdicts terminal", () => {
    const compileOne = (
      finderConfidence: number,
      verdict: "confirmed" | "refuted",
      verifierConfidence: number,
    ) =>
      compileFindings(
        context,
        config(),
        [{ id: "finder-1", drafts: [{ ...finding, confidence: finderConfidence }] }],
        {
          verifications: new Map([
            [
              "finder-1:0",
              {
                status: verdict,
                reason: verdict === "confirmed" ? "supported" : "not reproducible",
                evidence: [],
                confidence: verifierConfidence,
              },
            ],
          ]),
        },
      );

    for (const [finderConfidence, verifierConfidence] of [
      [0.9, 0.95],
      [0.3, 0.95],
      [0.3, 0.2],
    ] as const) {
      const refuted = compileOne(finderConfidence, "refuted", verifierConfidence);
      expect(refuted.verifications[0]!.status).toBe("refuted");
      expect(refuted.verdict).toBe("approve");
      expect(refuted.blockingFindingIds).toEqual([]);
    }

    const confident = compileOne(0.3, "confirmed", 0.95);
    expect(confident.verifications[0]!.status).toBe("confirmed");
    expect(confident.verdict).toBe("request_changes");
    expect(confident.blockingFindingIds).toEqual([confident.findings[0]!.id]);

    const lowConfidence = compileOne(0.9, "confirmed", 0.2);
    expect(lowConfidence.verifications[0]!.status).toBe("low_confidence");
    expect(lowConfidence.verifications[0]!.reason).toContain("Low confidence confirmation");
    expect(lowConfidence.verdict).toBe("comment");
    expect(lowConfidence.blockingFindingIds).toEqual([]);
    expect(lowConfidence.counts).toMatchObject({
      confirmed: 0,
      refuted: 0,
      unknown: 0,
      lowConfidence: 1,
      blocking: 0,
    });
    expect(lowConfidence.notes).toContain("low-confidence findings: 1");
  });

  it("merges duplicate findings with low-confidence confirmations conservatively", () => {
    const compileDuplicate = (
      verifications: Array<
        [
          string,
          {
            status: "confirmed" | "refuted" | "unknown";
            reason: string;
            evidence: never[];
            confidence?: number;
          },
        ]
      >,
    ) =>
      compileFindings(
        context,
        config(),
        [
          { id: "finder-1", drafts: [finding] },
          { id: "finder-2", drafts: [finding] },
        ],
        { verifications: new Map(verifications) },
      );

    const highAndLow = compileDuplicate([
      ["finder-1:0", { status: "confirmed", reason: "strong", evidence: [], confidence: 0.9 }],
      ["finder-2:0", { status: "confirmed", reason: "weak", evidence: [], confidence: 0.2 }],
    ]);
    expect(highAndLow.verifications[0]!.status).toBe("confirmed");
    expect(highAndLow.verdict).toBe("request_changes");

    const bothLow = compileDuplicate([
      ["finder-1:0", { status: "confirmed", reason: "weak", evidence: [], confidence: 0.2 }],
      ["finder-2:0", { status: "confirmed", reason: "weak", evidence: [], confidence: 0.3 }],
    ]);
    expect(bothLow.verifications[0]!.status).toBe("low_confidence");
    expect(bothLow.verdict).toBe("comment");
    expect(bothLow.blockingFindingIds).toEqual([]);

    const lowAndRefuted = compileDuplicate([
      ["finder-1:0", { status: "confirmed", reason: "weak", evidence: [], confidence: 0.2 }],
      ["finder-2:0", { status: "refuted", reason: "no", evidence: [], confidence: 0.9 }],
    ]);
    expect(lowAndRefuted.verifications[0]!.status).toBe("unknown");
    expect(lowAndRefuted.verdict).toBe("comment");

    const lowAndUnknown = compileDuplicate([
      ["finder-1:0", { status: "confirmed", reason: "weak", evidence: [], confidence: 0.2 }],
      ["finder-2:0", { status: "unknown", reason: "failed", evidence: [] }],
    ]);
    expect(lowAndUnknown.verifications[0]!.status).toBe("unknown");
    expect(lowAndUnknown.verdict).toBe("comment");

    const missingConfidence = compileFindings(
      context,
      config(),
      [{ id: "finder-1", drafts: [finding] }],
      {
        verifications: new Map([
          ["finder-1:0", { status: "confirmed", reason: "no confidence", evidence: [] }],
        ]),
      },
    );
    expect(missingConfidence.verifications[0]!.status).toBe("low_confidence");
    expect(missingConfidence.verdict).toBe("comment");
    expect(missingConfidence.blockingFindingIds).toEqual([]);
  });

  it("sends only confirmed findings to the summarizer", () => {
    const confirmed = draft({ title: "Confirmed issue", anchor: { path: "src/fetch.ts", startLine: 24 } });
    const refuted = draft({ title: "Refuted issue", anchor: { path: "src/fetch.ts", startLine: 30 } });
    const unverified = draft({ title: "Unverified issue", anchor: { path: "src/fetch.ts", startLine: 40 } });
    const lowConfidence = draft({ title: "Low confidence issue", anchor: { path: "src/fetch.ts", startLine: 50 } });
    const compiled = compileFindings(
      context,
      config(),
      [{ id: "finder-1", drafts: [confirmed, refuted, unverified, lowConfidence] }],
      {
        verifications: new Map([
          ["finder-1:0", { status: "confirmed", reason: "supported", evidence: [], confidence: 0.9 }],
          ["finder-1:1", { status: "refuted", reason: "not reproducible", evidence: [], confidence: 0.9 }],
          ["finder-1:2", { status: "unknown", reason: "verifier failed", evidence: [], confidence: 0.9 }],
          ["finder-1:3", { status: "confirmed", reason: "weak confirmation", evidence: [], confidence: 0.2 }],
        ]),
      },
    );
    const input = summaryInput(context, compiled);
    expect(input.findings).toHaveLength(1);
    expect(input.findings[0]!.finding.title).toBe("Confirmed issue");
    expect(input.counts).toEqual({
      finders: 1,
      filesReviewed: 3,
      filesSkipped: 0,
      confirmed: 1,
      blocking: 1,
    });
    const prompt = summarizerPrompt(input);
    expect(prompt).toContain("Confirmed issue");
    expect(prompt).not.toContain("Refuted issue");
    expect(prompt).not.toContain("Unverified issue");
    expect(prompt).not.toContain("Low confidence issue");
    expect(prompt).toContain("When there are no confirmed findings, say so briefly in the first sentence");
    expect(compiled.counts.lowConfidence).toBe(1);
  });

  it("keeps the fallback overview focused on confirmed findings", () => {
    const compiled = compileFindings(
      context,
      config(),
      [{ id: "finder-1", drafts: [draft({ title: "Refuted issue" })] }],
      { verifications: confirmedMap([{ id: "finder-1", count: 1 }], "refuted") },
    );
    const payload = parseReviewPayload(buildPayload(context, compiled, undefined));
    expect(payload.verifications[0]!.status).toBe("refuted");
    expect(payload.findings).toHaveLength(1);
    expect(payload.summary.overview).toContain("Reviewed");
    expect(payload.summary.overview).not.toContain("No confirmed findings");
    expect(payload.summary.overview).not.toContain("refuted");
    expect(payload.summary.overview).not.toContain("unverified");
    expect(payload.summary.coverage.notes).toContain(
      "summary step failed; used deterministic overview",
    );
  });

  it("keeps the deterministic fallback marker within the coverage note cap", () => {
    const compiled = compileFindings(
      context,
      config(),
      [{ id: "finder-1", drafts: [draft({ title: "Refuted issue" })] }],
      {
        verifications: confirmedMap([{ id: "finder-1", count: 1 }], "refuted"),
        verificationFailures: Array.from({ length: 20 }, (_, index) => `finder-1:${index}`),
      },
    );
    expect(compiled.notes).toHaveLength(20);
    const payload = parseReviewPayload(buildPayload(context, compiled, undefined));
    expect(payload.summary.coverage.notes).toHaveLength(20);
    expect(payload.summary.coverage.notes).toContain(
      "summary step failed; used deterministic overview",
    );
    const plan = planSubmission(payload, config());
    expect(plan.body).toContain(
      `${payload.summary.overview}\n\nNo confirmed findings.\n\n**Verdict:** approve`,
    );
  });

  it("never approves around a blocker and honors maxFindings", () => {
    const blocker = draft({ title: "Remote code execution", severity: "blocker" });
    const compiled = compileFindings(
      context,
      config(),
      [{ id: "finder-1", drafts: [blocker] }],
      { verifications: confirmedMap([{ id: "finder-1", count: 1 }], "refuted") },
    );
    expect(compiled.verdict).toBe("comment");

    const many = Array.from({ length: 5 }, (_, index) =>
      draft({ title: `Finding ${index}`, anchor: { path: "src/a.ts", startLine: index + 1 } }),
    );
    const limited = compileFindings(
      context,
      assayConfigSchema.parse({
        version: 1,
        model: { provider: "test", model: "test-model" },
        review: { maxFindings: 2 },
      }),
      [{ id: "finder-1", drafts: many }],
      { verifications: confirmedMap([{ id: "finder-1", count: 5 }]) },
    );
    expect(limited.findings).toHaveLength(2);
    expect(limited.dropped).toBe(3);
    expect(limited.notes).toContain("findings truncated: 3");
  });

  it("rejects a review when no finder completed", () => {
    expect(() =>
      compileFindings(context, config(), [{ id: "finder-1", drafts: undefined }]),
    ).toThrow(AssayError);
  });
});

describe("foundry engine", () => {
  const confirmed = draft({ title: "Retry loop ignores the deadline" });
  const refuted = draft({
    title: "No test covers cancelled retries",
    severity: "minor",
    anchor: null,
    body: "Cancellation in a retry is untested.",
  });

  function handler(calls: Record<string, number> = {}): Handler {
    return (agent, input) => {
      calls[agent] = (calls[agent] ?? 0) + 1;
      if (agent === "assay-finder") {
        const index = /You are finder (\d+) of/.exec(input.prompt)?.[1];
        if (index === "2") return JSON.stringify([confirmed, refuted]);
        return JSON.stringify([confirmed]);
      }
      if (agent === "assay-verifier") {
        return input.prompt.includes("No test covers cancelled retries")
          ? JSON.stringify({
              verdict: "refuted",
              reason: "coverage exists",
              confidence: 0.9,
              evidence: [],
            })
          : JSON.stringify({
              verdict: "confirmed",
              reason: "confirmed by code",
              confidence: 0.9,
              evidence: [],
            });
      }
      if (agent === "assay-summarizer") {
        return JSON.stringify({
          overview: "One blocking issue; one test finding was refuted.",
          residualRisks: ["Fixture review."],
        });
      }
      return new Error(`unexpected agent ${agent}`);
    };
  }

  it("runs finders concurrently, verifies independently and dedupes", async () => {
    const calls: Record<string, number> = {};
    const { foundry, closed } = fakeFoundry(handler(calls));
    const events: unknown[] = [];
    const engine = createFoundryReviewEngine({ create: async () => foundry });

    const payload = await review(engine, config(), {
      workspace: repoRoot,
      env: {},
      onEvent: (event) => events.push(event),
    });

    expect(payload.findings).toHaveLength(2);
    expect(payload.verifications.map((entry) => entry.status).sort()).toEqual([
      "confirmed",
      "refuted",
    ]);
    expect(payload.summary.verdict).toBe("request_changes");
    expect(payload.summary.overview).toContain("One blocking issue");
    expect(payload.summary.coverage.finders).toBe(2);
    expect(payload.summary.coverage.filesReviewed).toBe(3);
    expect(calls["assay-verifier"]).toBe(2);
    expect(calls["assay-summarizer"]).toBe(1);
    expect(closed()).toBe(true);
    const types = events.map((event) => (event as { type?: string }).type);
    expect(types).toContain("workflow.started");
    expect(types).toContain("parallel.started");
    expect(types).toContain("forEach.started");
  });

  it("keeps a review when one finder fails and reports lower coverage", async () => {
    let finder2Calls = 0;
    const { foundry } = fakeFoundry((agent, input) => {
      if (agent === "assay-finder" && input.prompt.includes("finder 2 of 2")) {
        finder2Calls += 1;
        return new Error("finder crashed");
      }
      return handler()(agent, input);
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });

    const payload = await review(engine);

    expect(finder2Calls).toBe(2);
    expect(payload.summary.coverage.finders).toBe(1);
    expect(payload.summary.coverage.notes).toContain(
      "finder finder-2 failed and produced no findings",
    );
    expect(payload.summary.residualRisks).toContain(
      "One or more finders failed; review coverage is partial.",
    );
    expect(payload.findings).toHaveLength(1);
  });

  it("rejects custom provider base URLs until a route lands", async () => {
    const engine = createFoundryReviewEngine({
      create: async () => {
        throw new Error("must not create Foundry");
      },
    });
    const settings = assayConfigSchema.parse({
      version: 1,
      model: { provider: "openai-compatible", model: "model" },
      provider: { baseUrl: "https://llm.example.test/v1" },
    });
    await expect(review(engine, settings)).rejects.toMatchObject({
      code: "REVIEW_FAILED",
      message: expect.stringContaining("not supported yet"),
    });
  });

  it("wraps runtime configuration failures as REVIEW_FAILED", async () => {
    const engine = createFoundryReviewEngine({
      create: async () => {
        throw new Error("runtime boot failed");
      },
    });
    await expect(review(engine, config(), { workspace: repoRoot, env: {} })).rejects.toMatchObject({
      code: "REVIEW_FAILED",
      message: expect.stringContaining("runtime boot failed"),
    });
  });

  it("fails closed when every finder fails", async () => {
    const { foundry } = fakeFoundry(() => new Error("model down"));
    const engine = createFoundryReviewEngine({ create: async () => foundry });

    await expect(review(engine)).rejects.toMatchObject({
      code: "REVIEW_FAILED",
      message: expect.stringContaining("No finder completed"),
    });
  });

  it("runs finders concurrently", async () => {
    let started = 0;
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { foundry } = fakeFoundry(async (agent, input) => {
      if (agent === "assay-finder") {
        started += 1;
        if (started === 2) release();
        await gate;
        return JSON.stringify([confirmed]);
      }
      return handler()(agent, input);
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });

    await review(engine);
    expect(started).toBe(2);
  });

  it("fails closed on malformed finder output", async () => {
    const { foundry } = fakeFoundry((agent, input) => {
      if (agent === "assay-finder") return "not valid json";
      return handler()(agent, input);
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });
    await expect(review(engine, config({ finders: 1 }))).rejects.toMatchObject({
      code: "REVIEW_FAILED",
      message: expect.stringContaining("No finder completed"),
    });
  });

  it("fails closed when a finder exhausts its budget", async () => {
    const { foundry } = fakeFoundry((agent, input) => {
      if (agent === "assay-finder") {
        return new FoundryError({
          code: "BUDGET_EXCEEDED",
          message: "Run budget exceeded",
        });
      }
      return handler()(agent, input);
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });
    await expect(review(engine, config({ finders: 1 }))).rejects.toMatchObject({
      code: "REVIEW_FAILED",
      message: expect.stringContaining("No finder completed"),
    });
  });

  it("retries a transient finder failure", async () => {
    let calls = 0;
    const { foundry } = fakeFoundry((agent, input) => {
      if (agent === "assay-finder" && calls++ === 0) return new Error("transient");
      return handler()(agent, input);
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });

    const payload = await review(engine, config({ finders: 1 }));
    expect(calls).toBe(2);
    expect(payload.summary.coverage.finders).toBe(1);
  });

  it("passes the configured budget and aborts cleanly", async () => {
    let budget: RunInput["budget"];
    const { foundry } = fakeFoundry((agent, input) => {
      if (agent === "assay-finder") budget = input.budget;
      return handler()(agent, input);
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });

    await review(engine, config({ limits: { maxTokens: 12_345, maxCostUsd: 0.5 } }), {
      workspace: repoRoot,
      env: {},
    });
    expect(budget).toMatchObject({
      maxTokens: Math.floor(Math.floor(12_345 * 0.7) * 0.25),
      maxCost: 0.5 * 0.7 * 0.25,
      maxTurns: Math.floor(Math.floor(300 * 0.7) * 0.25),
      maxDurationMs: Math.floor(2_700_000 * 0.7 * 0.6),
    });

    const controller = new AbortController();
    controller.abort();
    const aborted = fakeFoundry(handler());
    const abortEngine = createFoundryReviewEngine({ create: async () => aborted.foundry });
    await expect(
      review(abortEngine, config(), {
        workspace: repoRoot,
        env: {},
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "REVIEW_ABORTED" });
    expect(aborted.closed()).toBe(false);
  });

  it("forwards the run signal to the review engine", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const engine = {
      name: "spy",
      async review(
        ctx: typeof context,
        cfg: ReturnType<typeof config>,
        options: Parameters<typeof noopReviewEngine.review>[2],
      ) {
        seen = options.signal;
        return noopReviewEngine.review(ctx, cfg, options);
      },
    };
    const result = await runReview({
      config: { path: "assay.json", directory: repoRoot, workspace: repoRoot, config: config() },
      context,
      engine,
      signal: controller.signal,
    });
    expect(seen).toBe(controller.signal);
    expect(result.payload.summary.verdict).toBe("comment");
  });

  it("stops a run when the signal aborts between stages", async () => {
    const controller = new AbortController();
    const { foundry } = fakeFoundry((agent, input) => {
      if (agent === "assay-finder") controller.abort();
      return handler()(agent, input);
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });

    await expect(
      review(engine, config({ finders: 1 }), {
        workspace: repoRoot,
        env: {},
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "REVIEW_ABORTED" });
  });

  it("passes prefetched context into finder prompts and coverage notes", async () => {
    let prompt = "";
    const enriched = {
      ...context,
      linkedIssues: [
        {
          number: 5,
          title: "Related issue",
          state: "open" as const,
          author: "bob",
          body: "Issue body",
          comments: [],
        },
      ],
      policyFiles: [
        { path: ".github/assay.md", content: "Policy text", truncated: false },
      ],
      degraded: ["optional: boom"],
    };
    const { foundry } = fakeFoundry((agent, input) => {
      if (agent === "assay-finder") prompt = input.prompt;
      return handler()(agent, input);
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });
    const payload = parseReviewPayload(
      await engine.review(enriched, config({ finders: 1 }), {
        workspace: repoRoot,
        env: {},
      }),
    );

    expect(prompt).toContain("Policy text");
    expect(prompt).toContain("Related issue");
    expect(prompt).toContain("optional: boom");
    expect(payload.summary.coverage.notes).toContain(
      "prefetch degraded: optional: boom",
    );
  });

  it("isolates malformed and failed verifier outcomes per finding", async () => {
    const bad = draft({
      title: "Bad issue",
      anchor: { path: "src/fetch.ts", startLine: 30 },
    });
    const good = draft({
      title: "Real issue",
      anchor: { path: "src/fetch.ts", startLine: 40 },
    });
    for (const mode of ["malformed", "empty", "failed"] as const) {
      const { foundry } = fakeFoundry((agent, input) => {
        if (agent === "assay-finder") return JSON.stringify([bad, good]);
        if (agent === "assay-verifier") {
          if (input.prompt.includes("Bad issue")) {
            if (mode === "failed") return new Error("verifier timed out");
            if (mode === "empty") return "";
            return JSON.stringify({ verdict: "maybe", reason: "", confidence: 2 });
          }
          return JSON.stringify({
            verdict: "confirmed",
            reason: "supported",
            confidence: 0.93,
            evidence: [
              { kind: "code", detail: "line 40", path: "src/fetch.ts", line: 40 },
            ],
          });
        }
        return JSON.stringify({ overview: "summary", residualRisks: [] });
      });
      const engine = createFoundryReviewEngine({ create: async () => foundry });
      const payload = await review(engine, config({ finders: 1 }));

      const badFinding = payload.findings.find((entry) => entry.title === "Bad issue")!;
      const goodFinding = payload.findings.find((entry) => entry.title === "Real issue")!;
      const badVerdict = payload.verifications.find((entry) => entry.findingId === badFinding.id)!;
      const goodVerdict = payload.verifications.find((entry) => entry.findingId === goodFinding.id)!;
      expect(badVerdict.status).toBe("unknown");
      expect(goodVerdict.status).toBe("confirmed");
      expect(goodVerdict.confidence).toBe(0.93);
      expect(goodVerdict.evidence).toHaveLength(1);
      expect(payload.summary.coverage.notes.some((note) => note.startsWith("verification failed:"))).toBe(true);
      expect(payload.summary.residualRisks).not.toContain(
        "One or more findings could not be verified.",
      );
    }
  });

  it("supports refute mode and records verifier evidence and confidence", async () => {
    let verifierPrompt = "";
    const target = draft({ title: "Refuted issue" });
    const { foundry } = fakeFoundry((agent, input) => {
      if (agent === "assay-finder") return JSON.stringify([target]);
      if (agent === "assay-verifier") {
        verifierPrompt = input.prompt;
        return JSON.stringify({
          verdict: "refuted",
          reason: "the guard already handles this",
          confidence: 0.88,
          evidence: [
            { kind: "code", detail: "guard at line 10", path: "src/fetch.ts", line: 10 },
          ],
        });
      }
      return JSON.stringify({ overview: "summary", residualRisks: [] });
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });
    const payload = await review(
      engine,
      config({ finders: 1, review: { verifyMode: "refute" } }),
    );
    expect(verifierPrompt).toContain("Try to refute this finding");
    expect(payload.verifications[0]!.status).toBe("refuted");
    expect(payload.verifications[0]!.evidence).toHaveLength(1);
    expect(payload.verifications[0]!.confidence).toBe(0.88);
    expect(payload.summary.verdict).toBe("approve");
  });

  it("represents low-confidence confirmation separately from verification failure", async () => {
    const low = { ...draft({ title: "Low confidence blocker", severity: "blocker" }), confidence: 0.9 };
    const { foundry } = fakeFoundry((agent, input) => {
      if (agent === "assay-finder") return JSON.stringify([low]);
      if (agent === "assay-verifier") {
        return JSON.stringify({
          verdict: "confirmed",
          reason: "looks real",
          confidence: 0.2,
          evidence: [],
        });
      }
      return JSON.stringify({ overview: "summary", residualRisks: [] });
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });
    const payload = await review(engine, config({ finders: 1 }));

    expect(payload.verifications[0]!.status).toBe("low_confidence");
    expect(payload.verifications[0]!.reason).toContain("Low confidence confirmation");
    expect(payload.findings[0]!.confidence).toBe(0.9);
    expect(payload.summary.verdict).toBe("comment");
    expect(payload.summary.blockingFindingIds).toEqual([]);
    expect(payload.summary.coverage.notes).toContain("low-confidence findings: 1");
    const plan = planSubmission(payload, config());
    expect(plan.body).not.toContain(low.title);
    expect(plan.body).not.toContain("could not be verified");
    expect(plan.body).toContain(
      "1 candidate finding had low-confidence confirmation and was not published.",
    );
  });

  it("runs verifiers with bounded concurrency and budgets", async () => {
    const first = draft({ title: "First issue", anchor: { path: "src/a.ts", startLine: 1 } });
    const second = draft({ title: "Second issue", anchor: { path: "src/a.ts", startLine: 2 } });
    let started = 0;
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let verifierBudget: RunInput["budget"];
    const { foundry } = fakeFoundry(async (agent, input) => {
      if (agent === "assay-finder") return JSON.stringify([first, second]);
      if (agent === "assay-verifier") {
        started += 1;
        if (started === 2) release();
        await gate;
        verifierBudget = input.budget;
        return JSON.stringify({
          verdict: "confirmed",
          reason: "ok",
          confidence: 0.9,
          evidence: [],
        });
      }
      return JSON.stringify({ overview: "summary", residualRisks: [] });
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });
    await review(
      engine,
      config({
        finders: 1,
        review: { verifierConcurrency: 2 },
        limits: { maxTokens: 10_000, maxCostUsd: 1, maxTurns: 100 },
      }),
    );
    expect(started).toBe(2);
    expect(verifierBudget).toBeDefined();
    expect(verifierBudget!.maxTokens!).toBeLessThanOrEqual(
      Math.floor(10_000 * 0.7),
    );
    expect(verifierBudget!.maxCost!).toBeLessThanOrEqual(0.7);
    expect(verifierBudget!.maxTurns!).toBeLessThanOrEqual(
      Math.floor(100 * 0.7),
    );
  });

  it("surfaces verifier failures and leaves findings unverified", async () => {
    const { foundry } = fakeFoundry((agent, input) =>
      agent === "assay-verifier"
        ? new Error("invalid verdict")
        : handler()(agent, input),
    );
    const engine = createFoundryReviewEngine({ create: async () => foundry });

    const payload = await review(engine, config({ finders: 1 }));
    expect(payload.verifications.every((entry) => entry.status === "unknown")).toBe(true);
    expect(payload.summary.verdict).toBe("comment");
    expect(
      payload.summary.coverage.notes.some((note) =>
        note.startsWith("verification failed:"),
      ),
    ).toBe(true);
    expect(payload.summary.residualRisks).not.toContain(
      "One or more findings could not be verified.",
    );
    const plan = planSubmission(payload, config());
    expect(plan.comments).toEqual([]);
    expect(plan.body).not.toContain(confirmed.title);
    expect(plan.body).toContain(
      "1 candidate finding could not be verified and was not published.",
    );
    expect(plan.body).not.toContain("verification failed:");
  });

  it("bounds a long model overview to the host review limit", async () => {
    const longOverview = Array.from(
      { length: 7 },
      (_, index) => `Sentence ${index + 1} describes what changed and the review outcome.`,
    ).join(" ");
    const { foundry } = fakeFoundry((agent, input) => {
      if (agent === "assay-summarizer") {
        return JSON.stringify({ overview: longOverview, residualRisks: [] });
      }
      return handler()(agent, input);
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });
    const payload = await review(engine);
    expect(payload.summary.overview.length).toBeLessThanOrEqual(OVERVIEW_MAX_CHARS);
    expect(
      payload.summary.overview
        .split(/(?<=[.!?])\s+/)
        .filter((sentence) => sentence.length > 0),
    ).toHaveLength(OVERVIEW_MAX_SENTENCES);
    expect(payload.summary.overview).not.toContain("Sentence 4");
  });

  it("degrades to a deterministic overview when the summary step fails", async () => {
    const { foundry } = fakeFoundry((agent, input) =>
      agent === "assay-summarizer"
        ? new Error("summary down")
        : handler()(agent, input),
    );
    const engine = createFoundryReviewEngine({ create: async () => foundry });

    const payload = await review(engine);
    expect(payload.summary.overview).toContain("Reviewed 3 file(s)");
    expect(payload.summary.overview).toContain("1 confirmed finding(s).");
    expect(payload.summary.overview).not.toContain("refuted");
    expect(payload.summary.overview).not.toContain("unverified");
    expect(payload.summary.coverage.notes).toContain(
      "summary step failed; used deterministic overview",
    );
    expect(payload.summary.residualRisks).toContain(
      "The review narrative was generated without a summary model.",
    );
  });

  it("dedupes near-identical unanchored findings before verification and shows agreement", async () => {
    const left = draft({
      title: "New `submit.display` keys can't be checked against Assay 0.6.0's schema from this repo",
      anchor: null,
      body: "The new submit.display keys are validated against Assay's schema, which is not present in this repository.",
    });
    left.criterion = "residual-risk";
    const right = draft({
      title: "The new `submit.display` keys can't be checked against a schema in this repository",
      anchor: null,
      body: "The new submit.display keys are validated against Assay's schema and cannot be checked from this repository.",
    });
    right.criterion = "residual-risk";
    let verifierCalls = 0;
    let verifierPrompt = "";
    const { foundry } = fakeFoundry((agent, input) => {
      if (agent === "assay-finder") {
        return JSON.stringify(
          input.prompt.includes("You are finder 2 of 2") ? [right] : [left],
        );
      }
      if (agent === "assay-verifier") {
        verifierCalls += 1;
        verifierPrompt = input.prompt;
        return JSON.stringify({
          verdict: "confirmed",
          reason: "supported",
          confidence: 0.9,
          evidence: [],
        });
      }
      if (agent === "assay-summarizer") {
        return JSON.stringify({ overview: "One confirmed finding.", residualRisks: [] });
      }
      return new Error(`unexpected agent ${agent}`);
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });

    const payload = await review(engine);
    expect(verifierCalls).toBe(1);
    expect(verifierPrompt).toContain("raised by 2 of 2 finders");
    expect(payload.findings).toHaveLength(1);
    expect(payload.findings[0]!.title).toBe(left.title);
    expect(payload.findings[0]!.sources?.map((source) => source.finder)).toEqual([1, 2]);
    expect(payload.verifications).toHaveLength(1);
    expect(payload.verifications[0]!.status).toBe("confirmed");
    expect(payload.summary.verdict).toBe("request_changes");
  });

  it("uses configured verifier and summarizer model sets", () => {
    const settings = assayConfigSchema.parse({
      version: 1,
      model: { provider: "test", model: "finder-model" },
      modelMetadata: {
        other: [{ id: "verifier-model", variants: ["high"] }],
      },
      review: {
        verifierModel: { provider: "other", model: "verifier-model", variant: "high" },
        summarizerModel: { provider: "other", model: "summary-model" },
      },
    });
    const resolved = resolveReviewProfile(settings);
    const agents = buildAgents(resolved.config);
    expect(agents.find((entry) => entry.id === "assay-verifier")?.model).toEqual({
      set: VERIFY_MODEL_SET,
    });
    expect(agents.find((entry) => entry.id === "assay-summarizer")?.model).toEqual({
      set: SUMMARIZE_MODEL_SET,
    });
    const foundryConfig = buildFoundryConfig(resolved.config);
    expect(foundryConfig.modelSets).toEqual({
      [FIND_MODEL_SET]: [{ providerID: "test", modelID: "finder-model" }],
      [VERIFY_MODEL_SET]: [
        { providerID: "other", modelID: "verifier-model", variant: "high" },
      ],
      [SUMMARIZE_MODEL_SET]: [{ providerID: "other", modelID: "summary-model" }],
    });
  });

  it("attributes the model that ran each preset stage, including a fallback", async () => {
    const settings = assayConfigSchema.parse({
      version: 1,
      modelPreset: "anthropic/balanced",
      review: { suggestions: { enabled: false }, finders: 2 },
    });
    const telemetry = createTelemetryForConfig(settings);
    const { foundry } = fakeFoundry(handler(), {
      "assay-finder": { providerID: "anthropic", modelID: "claude-sonnet-5-5" },
      "assay-verifier": { providerID: "anthropic", modelID: "claude-sonnet-5-5" },
      "assay-summarizer": { providerID: "anthropic", modelID: "claude-haiku-5-5" },
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });
    const payload = await review(engine, settings, {
      workspace: repoRoot,
      env: {},
      telemetry,
    });
    const snapshot = telemetry.snapshot(payload);
    expect(snapshot.metrics.modelsByStage.find).toEqual({ "anthropic/claude-sonnet-5-5": 2 });
    expect(snapshot.metrics.modelsByStage.verify).toEqual({ "anthropic/claude-sonnet-5-5": 2 });
    expect(snapshot.metrics.modelsByStage.summarize).toEqual({ "anthropic/claude-haiku-5-5": 1 });
    const job = renderJobSummary(payload, snapshot);
    expect(job).toContain(
      "- **Models:** find=anthropic/claude-sonnet-5-5, verify=anthropic/claude-sonnet-5-5, summarize=anthropic/claude-haiku-5-5",
    );
  });

  it("emits fixed-name spans and payload metrics from a fixture workflow run", async () => {
    const telemetry = new ReviewTelemetry({
      allowedCriteria: ["correctness"],
      allowedModels: ["test/test-model"],
    });
    const { foundry } = fakeFoundry(handler());
    const engine = createFoundryReviewEngine({ create: async () => foundry });
    const payload = await review(engine, config(), {
      workspace: repoRoot,
      env: {},
      telemetry,
    });
    const snapshot = telemetry.snapshot(payload);
    expect(snapshot.spans.map((span) => span.name)).toEqual(
      expect.arrayContaining(["find", "verify", "dedupe", "summarize"]),
    );
    expect(snapshot.metrics.verdict).toBe(payload.summary.verdict);
    expect(snapshot.metrics.findings.total).toBe(payload.findings.length);
    expect(snapshot.metrics.findings.blocking).toBe(payload.summary.blockingFindingIds.length);
    expect(snapshot.metrics.verifications.confirmed).toBe(1);
  });

  it("carries the fixture contract through a compiled result", () => {
    const compiled: CompiledReview = compileFindings(
      context,
      config(),
      [{ id: "finder-1", drafts: [confirmed] }],
      { verifications: confirmedMap([{ id: "finder-1", count: 1 }]) },
    );
    expect(compiled.counts.filesReviewed).toBe(context.files.length);
    expect(readFileSync(path.join(fixture, "pr.json"), "utf8")).toContain('"number": 42');
  });
});
