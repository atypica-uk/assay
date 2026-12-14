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
import { parseReviewPayload, type ReviewPayload } from "../src/contracts/review.js";
import { loadContext } from "../src/context/context.js";
import { AssayError } from "../src/errors.js";
import {
  compileFindings,
  type CompiledReview,
} from "../src/review/foundry/compile.js";
import { createFoundryReviewEngine } from "../src/review/foundry/engine.js";
import { buildAgents } from "../src/review/foundry/workflow.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const fixture = path.join(repoRoot, "fixtures/pr-basic");
const limits = limitsSchema.parse({});
const context = loadContext({ fixture, limits });

type Handler = (agent: string, input: RunInput) => string | Error | Promise<string | Error>;

function fakeFoundry(handler: Handler): { foundry: Foundry; closed: () => boolean } {
  const agents = new Map(buildAgents(config()).map((entry) => [entry.id, entry]));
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
    close: async () => {
      closed = true;
    },
  };
  return { foundry, closed: () => closed };
}

function config(overrides: {
  finders?: number;
  limits?: Partial<typeof limits>;
} = {}) {
  return assayConfigSchema.parse({
    version: 1,
    model: { provider: "test", model: "test-model" },
    review: { finders: overrides.finders ?? 2 },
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

function verified(drafts: ReturnType<typeof draft>[], verdict: "confirmed" | "refuted" = "confirmed") {
  return {
    mode: "verify",
    results: drafts.map((entry) => ({
      finding: JSON.stringify(entry),
      verdict,
      reason: verdict === "confirmed" ? "supported by the code" : "not reproducible",
    })),
    confirmed: verdict === "confirmed" ? drafts.map((entry) => JSON.stringify(entry)) : [],
    refuted: verdict === "refuted" ? drafts.map((entry) => JSON.stringify(entry)) : [],
  };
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
    const compiled = compileFindings(context, config(), [
      {
        id: "finder-1",
        drafts: [finding],
        verified: verified([finding]),
      },
      {
        id: "finder-2",
        drafts: [{ ...finding, title: "  retry LOOP ignores the deadline " }],
        verified: verified([{ ...finding, title: "  retry LOOP ignores the deadline " }]),
      },
    ]);

    expect(compiled.findings).toHaveLength(1);
    expect(compiled.findings[0]!.severity).toBe("major");
    expect(compiled.verifications[0]!.status).toBe("confirmed");
    expect(compiled.verdict).toBe("request_changes");
    expect(compiled.blockingFindingIds).toEqual([compiled.findings[0]!.id]);
  });

  it("fails closed when verifiers disagree or do not run", () => {
    const conflict = compileFindings(context, config(), [
      { id: "finder-1", drafts: [finding], verified: verified([finding]) },
      {
        id: "finder-2",
        drafts: [finding],
        verified: verified([finding], "refuted"),
      },
    ]);
    expect(conflict.verifications[0]!.status).toBe("unknown");
    expect(conflict.verdict).toBe("comment");
    expect(conflict.blockingFindingIds).toEqual([]);

    const unverified = compileFindings(context, config(), [
      { id: "finder-1", drafts: [finding], verified: undefined },
    ]);
    expect(unverified.verifications[0]!.status).toBe("unknown");
    expect(unverified.residualRisks).toContain("Some findings could not be verified.");
  });

  it("never approves around a blocker and honors maxFindings", () => {
    const blocker = draft({ title: "Remote code execution", severity: "blocker" });
    const compiled = compileFindings(context, config(), [
      {
        id: "finder-1",
        drafts: [blocker],
        verified: verified([blocker], "refuted"),
      },
    ]);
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
      [{ id: "finder-1", drafts: many, verified: verified(many) }],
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
          ? JSON.stringify({ verdict: "refuted", reason: "coverage exists" })
          : JSON.stringify({ verdict: "confirmed", reason: "confirmed by code" });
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
    expect(calls["assay-verifier"]).toBe(3);
    expect(calls["assay-summarizer"]).toBe(1);
    expect(closed()).toBe(true);
    const types = events.map((event) => (event as { type?: string }).type);
    expect(types).toContain("workflow.started");
    expect(types).toContain("parallel.started");
    expect(types).toContain("verify.completed");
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

  it("rejects custom provider base URLs until isolation lands", async () => {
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
      message: expect.stringContaining("isolated runtime"),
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
      maxTokens: Math.floor(Math.floor(12_345 * 0.8) * 0.25),
      maxCost: 0.1,
      maxTurns: Math.floor(Math.floor(300 * 0.8) * 0.25),
      maxDurationMs: Math.floor(2_700_000 * 0.8 * 0.6),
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
        note.includes("verification verify-1 failed: invalid verdict"),
      ),
    ).toBe(true);
    expect(payload.summary.residualRisks).toContain(
      "One or more findings could not be verified.",
    );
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
    expect(payload.summary.coverage.notes).toContain(
      "summary step failed; used deterministic overview",
    );
    expect(payload.summary.residualRisks).toContain(
      "The review narrative was generated without a summary model.",
    );
  });

  it("marks conflicting verifier verdicts unverified", async () => {
    let verifierCalls = 0;
    const { foundry } = fakeFoundry((agent, input) => {
      if (agent === "assay-verifier") {
        verifierCalls += 1;
        return verifierCalls === 1
          ? JSON.stringify({ verdict: "confirmed", reason: "first" })
          : JSON.stringify({ verdict: "refuted", reason: "second" });
      }
      return handler()(agent, input);
    });
    const engine = createFoundryReviewEngine({ create: async () => foundry });

    const payload = await review(engine);
    const target = payload.findings.find((entry) => entry.title === confirmed.title)!;
    const verdict = payload.verifications.find((entry) => entry.findingId === target.id)!;
    expect(verdict.status).toBe("unknown");
    expect(payload.summary.verdict).toBe("comment");
  });

  it("uses configured verifier and summarizer models", () => {
    const agents = buildAgents(
      assayConfigSchema.parse({
        version: 1,
        model: { provider: "test", model: "finder-model" },
        review: {
          verifierModel: { provider: "other", model: "verifier-model", variant: "high" },
          summarizerModel: { provider: "other", model: "summary-model" },
        },
      }),
    );
    expect(agents.find((entry) => entry.id === "assay-verifier")?.model).toEqual({
      providerID: "other",
      modelID: "verifier-model",
      variant: "high",
    });
    expect(agents.find((entry) => entry.id === "assay-summarizer")?.model).toEqual({
      providerID: "other",
      modelID: "summary-model",
    });
  });

  it("carries the fixture contract through a compiled result", () => {
    const compiled: CompiledReview = compileFindings(context, config(), [
      { id: "finder-1", drafts: [confirmed], verified: verified([confirmed]) },
    ]);
    expect(compiled.counts.filesReviewed).toBe(context.files.length);
    expect(readFileSync(path.join(fixture, "pr.json"), "utf8")).toContain('"number": 42');
  });
});
