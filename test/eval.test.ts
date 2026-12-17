import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runCli, type CliIO } from "../src/cli/run.js";
import type { GroundTruthFinding } from "../src/eval/corpus.js";
import { loadCorpus } from "../src/eval/corpus.js";
import { runEvalCorpus } from "../src/eval/runner.js";
import {
  groundTruthFindingMatches,
  matchFindings,
  scoreCase,
  summarize,
  type EvalSummary,
} from "../src/eval/score.js";
import { compareSummaries, evaluateThresholds, parseThresholds } from "../src/eval/thresholds.js";
import { AssayError } from "../src/errors.js";
import type { Finding, ReviewPayload, ReviewVerdict } from "../src/contracts/review.js";
import type { TelemetryUsage } from "../src/telemetry/collector.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const corpusDir = path.join(repoRoot, "eval", "corpus");
let root: string | undefined;

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function tempRoot(): string {
  root = mkdtempSync(path.join(tmpdir(), "assay-eval-"));
  return root;
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function capture(env: NodeJS.ProcessEnv = {}): {
  io: CliIO;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      cwd: repoRoot,
      env,
    },
    stdout: () => out,
    stderr: () => err,
  };
}

function expectEvalCode(action: () => unknown, code = "EVAL_INVALID"): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(AssayError);
    expect((error as AssayError).code).toBe(code);
    return;
  }
  throw new Error("expected an AssayError to be thrown");
}

function finding(overrides: Partial<Finding> & { id: string }): Finding {
  return {
    criterion: "correctness",
    severity: "major",
    title: "Finding title",
    body: "Finding body",
    confidence: 0.9,
    anchor: null,
    evidence: [],
    ...overrides,
  };
}

function payload(input: {
  verdict: ReviewVerdict;
  findings: Finding[];
  verified?: readonly string[];
  blockingFindingIds?: readonly string[];
}): ReviewPayload {
  return {
    contractVersion: 1,
    pr: {
      number: 1,
      title: "Test PR",
      author: "tester",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
    },
    findings: input.findings,
    verifications: input.findings.map((entry) => ({
      findingId: entry.id,
      status: input.verified?.includes(entry.id) === false ? "refuted" : "confirmed",
      reason: "scripted",
      evidence: [],
    })),
    summary: {
      verdict: input.verdict,
      overview: "Test overview",
      blockingFindingIds: [...(input.blockingFindingIds ?? [])],
      coverage: { finders: 1, filesReviewed: 1, filesSkipped: 0, notes: [] },
      residualRisks: [],
    },
  };
}

function gtFinding(overrides: Partial<GroundTruthFinding> & { key: string; criterion: string }): GroundTruthFinding {
  return {
    severity: undefined,
    lineTolerance: 0,
    blocking: false,
    ...overrides,
  };
}

function telemetry(usage: Partial<TelemetryUsage> = {}): { metrics: { usage: TelemetryUsage } } {
  return {
    metrics: {
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        costSource: "none",
        turns: 0,
        attempts: 0,
        ...usage,
      },
    },
  };
}

describe("eval corpus loading", () => {
  it("loads the seeded corpus with expected cases and ground truth", () => {
    const cases = loadCorpus(corpusDir);
    expect(cases.map((entry) => entry.id)).toEqual([
      "clean-change",
      "deadline-escape",
      "duplicate-drafts",
      "refuted-noise",
    ]);
    for (const entry of cases) {
      expect(entry.scriptedPath).toBeDefined();
      expect(entry.configPath).toBeDefined();
      expect(entry.meta.title.length).toBeGreaterThan(0);
    }
    const byId = new Map(cases.map((entry) => [entry.id, entry] as const));
    expect(byId.get("clean-change")!.groundTruth.findings).toHaveLength(0);
    expect(byId.get("deadline-escape")!.groundTruth.findings).toHaveLength(1);
    expect(byId.get("duplicate-drafts")!.groundTruth.findings).toHaveLength(1);
    expect(byId.get("refuted-noise")!.groundTruth.findings).toHaveLength(0);
    expect(byId.get("deadline-escape")!.groundTruth.verdict).toBe("request_changes");
    expect(byId.get("clean-change")!.groundTruth.verdict).toBe("approve");
  });

  it("fails closed on an empty corpus", () => {
    const empty = path.join(tempRoot(), "corpus");
    mkdirSync(empty, { recursive: true });
    expectEvalCode(() => loadCorpus(empty));
  });

  it("fails closed on a case missing its pr.json", () => {
    const corpus = path.join(tempRoot(), "corpus");
    mkdirSync(path.join(corpus, "broken"), { recursive: true });
    writeJson(path.join(corpus, "broken", "expected", "ground-truth.json"), {
      version: 1,
      findings: [],
    });
    expectEvalCode(() => loadCorpus(corpus));
  });

  it("fails closed on an unmatchable ground-truth finding", () => {
    const corpus = path.join(tempRoot(), "corpus");
    writeJson(path.join(corpus, "case-one", "pr.json"), {
      number: 1,
      title: "t",
      body: "b",
      author: "a",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
    });
    writeJson(path.join(corpus, "case-one", "expected", "ground-truth.json"), {
      version: 1,
      findings: [{ key: "x", criterion: "correctness" }],
    });
    expectEvalCode(() => loadCorpus(corpus));
  });

  it("fails closed on a duplicated ground-truth key", () => {
    const corpus = path.join(tempRoot(), "corpus");
    writeJson(path.join(corpus, "case-one", "pr.json"), {
      number: 1,
      title: "t",
      body: "b",
      author: "a",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
    });
    writeJson(path.join(corpus, "case-one", "expected", "ground-truth.json"), {
      version: 1,
      findings: [
        { key: "x", criterion: "correctness", titlePattern: "x" },
        { key: "x", criterion: "correctness", titlePattern: "y" },
      ],
    });
    expectEvalCode(() => loadCorpus(corpus));
  });

  it("fails closed on invalid ground-truth anchors", () => {
    const corpus = path.join(tempRoot(), "corpus");
    const caseDir = path.join(corpus, "case-one");
    writeJson(path.join(caseDir, "pr.json"), {
      number: 1,
      title: "t",
      body: "b",
      author: "a",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
    });
    const truth = (anchor: unknown) => ({
      version: 1,
      findings: [{ key: "x", criterion: "correctness", anchor }],
    });
    const groundTruth = path.join(caseDir, "expected", "ground-truth.json");
    writeJson(groundTruth, truth({ path: "src/x.ts", startLine: 10, endLine: 5 }));
    expectEvalCode(() => loadCorpus(corpus));
    writeJson(groundTruth, truth({ path: "../outside.ts", startLine: 1 }));
    expectEvalCode(() => loadCorpus(corpus));
    writeJson(groundTruth, truth({ path: "/outside.ts", startLine: 1 }));
    expectEvalCode(() => loadCorpus(corpus));
  });
});

describe("ground-truth matching", () => {
  const expected = gtFinding({
    key: "deadline",
    criterion: "correctness",
    anchor: { path: "src/fetch.ts", startLine: 24, endLine: 27 },
  });

  it("requires the criterion to match", () => {
    const criterionOnly = gtFinding({ key: "deadline", criterion: "correctness" });
    expect(
      groundTruthFindingMatches(criterionOnly, finding({ id: "F-aaaaaaaaaaaa", criterion: "security" })),
    ).toBe(false);
    expect(groundTruthFindingMatches(criterionOnly, finding({ id: "F-aaaaaaaaaaaa" }))).toBe(true);
  });

  it("matches anchors inside the expected line window", () => {
    const inside = finding({
      id: "F-aaaaaaaaaaaa",
      anchor: { path: "src/fetch.ts", startLine: 26, side: "RIGHT" },
    });
    expect(groundTruthFindingMatches(expected, inside)).toBe(true);

    const outside = finding({
      id: "F-aaaaaaaaaaaa",
      anchor: { path: "src/fetch.ts", startLine: 40, side: "RIGHT" },
    });
    expect(groundTruthFindingMatches(expected, outside)).toBe(false);

    const otherPath = finding({
      id: "F-aaaaaaaaaaaa",
      anchor: { path: "src/other.ts", startLine: 25, side: "RIGHT" },
    });
    expect(groundTruthFindingMatches(expected, otherPath)).toBe(false);

    const unanchored = finding({ id: "F-aaaaaaaaaaaa", anchor: null });
    expect(groundTruthFindingMatches(expected, unanchored)).toBe(false);
  });

  it("widens the anchor window by lineTolerance", () => {
    const tolerant = gtFinding({
      key: "deadline",
      criterion: "correctness",
      anchor: { path: "src/fetch.ts", startLine: 24, endLine: 27 },
      lineTolerance: 5,
    });
    const near = finding({
      id: "F-aaaaaaaaaaaa",
      anchor: { path: "src/fetch.ts", startLine: 31, side: "RIGHT" },
    });
    expect(groundTruthFindingMatches(tolerant, near)).toBe(true);
    const far = finding({
      id: "F-aaaaaaaaaaaa",
      anchor: { path: "src/fetch.ts", startLine: 40, side: "RIGHT" },
    });
    expect(groundTruthFindingMatches(tolerant, far)).toBe(false);
  });

  it("matches titlePattern when present", () => {
    const byTitle = gtFinding({ key: "deadline", criterion: "correctness", titlePattern: "^Retry loop" });
    expect(
      groundTruthFindingMatches(byTitle, finding({ id: "F-aaaaaaaaaaaa", title: "Retry loop ignores deadlines" })),
    ).toBe(true);
    expect(groundTruthFindingMatches(byTitle, finding({ id: "F-aaaaaaaaaaaa", title: "Other" }))).toBe(false);
  });

  it("counts every produced match so extras become duplicates", () => {
    const anchored = { path: "src/fetch.ts", startLine: 25, side: "RIGHT" } as const;
    const produced = [
      finding({ id: "F-aaaaaaaaaaaa", anchor: anchored }),
      finding({ id: "F-bbbbbbbbbbbb", anchor: anchored }),
    ];
    const matches = matchFindings(produced, [expected]);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.producedIds).toEqual(["F-aaaaaaaaaaaa", "F-bbbbbbbbbbbb"]);
  });
});

describe("scoring", () => {
  const groundTruth = {
    verdict: "request_changes" as ReviewVerdict,
    findings: [
      gtFinding({
        key: "deadline",
        criterion: "correctness",
        anchor: { path: "src/fetch.ts", startLine: 24, endLine: 27 },
        blocking: true,
      }),
    ],
  };

  it("scores detected findings, false positives and duplicates", () => {
    const produced = [
      finding({
        id: "F-aaaaaaaaaaaa",
        anchor: { path: "src/fetch.ts", startLine: 25, side: "RIGHT" },
      }),
      finding({
        id: "F-bbbbbbbbbbbb",
        anchor: { path: "src/fetch.ts", startLine: 25, side: "RIGHT" },
      }),
      finding({ id: "F-cccccccccccc", anchor: null }),
    ];
    const score = scoreCase({
      id: "case",
      title: "t",
      groundTruth,
      payload: payload({ verdict: "request_changes", findings: produced, blockingFindingIds: ["F-aaaaaaaaaaaa"] }),
      telemetry: telemetry({ totalTokens: 10 }),
      wallMs: 5,
    });
    expect(score.status).toBe("scored");
    expect(score.produced).toBe(3);
    expect(score.expected).toBe(1);
    expect(score.detected).toBe(1);
    expect(score.missed).toEqual([]);
    expect(score.matchedProduced).toBe(2);
    expect(score.falsePositives).toBe(1);
    expect(score.duplicates).toBe(1);
    expect(score.verified).toBe(1);
    expect(score.verdict).toEqual({
      expected: "request_changes",
      actual: "request_changes",
      correct: true,
    });
    expect(score.blocking).toEqual({ expected: 1, satisfied: 1, correct: true });
    expect(score.usage.totalTokens).toBe(10);
  });

  it("reports missed ground truth and wrong verdicts", () => {
    const score = scoreCase({
      id: "case",
      title: "t",
      groundTruth,
      payload: payload({ verdict: "approve", findings: [] }),
      wallMs: 1,
    });
    expect(score.detected).toBe(0);
    expect(score.missed).toEqual(["deadline"]);
    expect(score.verdict?.correct).toBe(false);
    expect(score.blocking?.correct).toBe(false);
  });

  it("counts refuted verifications as unverified", () => {
    const produced = [
      finding({
        id: "F-aaaaaaaaaaaa",
        anchor: { path: "src/fetch.ts", startLine: 25, side: "RIGHT" },
      }),
    ];
    const score = scoreCase({
      id: "case",
      title: "t",
      groundTruth,
      payload: payload({ verdict: "request_changes", findings: produced, verified: [] }),
      wallMs: 1,
    });
    expect(score.verified).toBe(0);
    expect(score.matches[0]!.status).toBe("refuted");
    expect(score.blocking?.satisfied).toBe(0);
  });

  it("does not count low-confidence confirmations as verified", () => {
    const produced = [
      finding({
        id: "F-aaaaaaaaaaaa",
        anchor: { path: "src/fetch.ts", startLine: 25, side: "RIGHT" },
      }),
    ];
    const input = payload({ verdict: "comment", findings: produced });
    input.verifications[0]!.status = "low_confidence";
    const score = scoreCase({
      id: "case",
      title: "t",
      groundTruth,
      payload: input,
      wallMs: 1,
    });
    expect(score.verified).toBe(0);
    expect(score.matches[0]!.status).toBe("low_confidence");
  });

  it("records failures without leaking payload data and keeps spent usage", () => {
    const score = scoreCase({
      id: "case",
      title: "t",
      groundTruth,
      failure: { code: "REVIEW_FAILED", message: "engine exploded" },
      telemetry: telemetry({ totalTokens: 50, costUsd: 0.2 }),
      wallMs: 1,
    });
    expect(score.status).toBe("failed");
    expect(score.failure).toEqual({ code: "REVIEW_FAILED", message: "engine exploded" });
    expect(score.produced).toBe(0);
    expect(score.expected).toBe(1);
    expect(score.usage.totalTokens).toBe(50);
    const summary = summarize({
      mode: "replay",
      corpus: "eval/corpus",
      totalCases: 1,
      scores: [score],
    });
    expect(summary.usage.totalTokens).toBe(50);
    expect(summary.usage.costUsd).toBe(0.2);
  });

  it("aggregates summaries with the documented quality formulas", () => {
    const summary = summarize({
      mode: "replay",
      corpus: "eval/corpus",
      totalCases: 2,
      scores: [
        scoreCase({
          id: "a",
          title: "a",
          groundTruth,
          payload: payload({ verdict: "approve", findings: [], blockingFindingIds: [] }),
          wallMs: 1,
        }),
        scoreCase({
          id: "b",
          title: "b",
          groundTruth: { verdict: "approve", findings: [] },
          payload: payload({ verdict: "approve", findings: [] }),
          wallMs: 3,
        }),
      ],
    });
    expect(summary.cases).toEqual({ total: 2, scored: 2, failed: 0 });
    expect(summary.findings).toEqual({ produced: 0, detected: 0, missed: 1, falsePositives: 0, duplicates: 0 });
    expect(summary.quality.recall).toBe(0);
    // Nothing was produced while ground truth expected findings: precision is 0.
    expect(summary.quality.precision).toBe(0);
    expect(summary.quality.verdictAccuracy).toBe(0.5);
    expect(summary.quality.blockingAccuracy).toBe(0);
    expect(summary.latency.totalMs).toBe(4);
  });
});

describe("thresholds", () => {
  it("rejects rules without a bound, inverted bounds and unknown metrics", () => {
    expectEvalCode(() => parseThresholds(JSON.stringify({ version: 1, rules: [{ metric: "quality.recall" }] })));
    expectEvalCode(() => parseThresholds(JSON.stringify({ version: 1, rules: [{ metric: "nope", min: 1 }] })));
    expectEvalCode(
      () =>
        parseThresholds(
          JSON.stringify({
            version: 1,
            rules: [{ metric: "quality.recall", min: 2, max: 1 }],
          }),
        ),
    );
    expectEvalCode(() => parseThresholds("{not json"));
  });

  it("fails closed on null metrics and rejects an empty threshold file", () => {
    const thresholds = parseThresholds(readFileSync(path.join(repoRoot, "eval", "thresholds.json"), "utf8"));
    expect(thresholds.rules.length).toBeGreaterThan(0);

    const summary = summarize({
      mode: "replay",
      corpus: "eval/corpus",
      totalCases: 0,
      scores: [],
    });
    const violations = evaluateThresholds(summary, thresholds);
    expect(violations.map((violation) => violation.metric)).toEqual([
      "quality.verdictAccuracy",
      "quality.blockingAccuracy",
      "quality.verificationAccuracy",
    ]);
    expect(violations.every((violation) => violation.value === null)).toBe(true);

    expectEvalCode(() => parseThresholds(JSON.stringify({ version: 1, rules: [] })));
    expectEvalCode(() => parseThresholds(JSON.stringify({ version: 1 })));
  });

  it("flags min and max breaches on real values", () => {
    const thresholds = parseThresholds(
      JSON.stringify({
        version: 1,
        rules: [
          { metric: "quality.recall", min: 1 },
          { metric: "findings.falsePositives", max: 0 },
        ],
      }),
    );
    const summary = summarize({
      mode: "replay",
      corpus: "eval/corpus",
      totalCases: 1,
      scores: [
        scoreCase({
          id: "a",
          title: "a",
          groundTruth: { verdict: undefined, findings: [gtFinding({ key: "x", criterion: "correctness", titlePattern: "x" })] },
          payload: payload({ verdict: "approve", findings: [] }),
          wallMs: 1,
        }),
      ],
    });
    const violations = evaluateThresholds(summary, thresholds);
    const metrics = violations.map((violation) => violation.metric);
    expect(metrics).toContain("quality.recall");
    expect(metrics).not.toContain("findings.falsePositives");
  });
});

describe("baseline comparison", () => {
  function summary(): EvalSummary {
    return summarize({
      mode: "replay",
      corpus: "eval/corpus",
      totalCases: 1,
      scores: [],
    });
  }

  it("classifies improved, regressed and unchanged metrics", () => {
    const baseline = summary();
    baseline.quality.recall = 1;
    baseline.quality.falsePositiveRate = 1 / 3;
    baseline.usage.totalTokens = 100;
    baseline.latency.p95Ms = 50;

    const current = summary();
    current.quality.recall = 0.5;
    current.quality.falsePositiveRate = 1 / 6;
    current.usage.totalTokens = 80;
    current.latency.p95Ms = 90;

    const rows = compareSummaries(baseline, current, 0);
    const byMetric = new Map(rows.map((row) => [row.metric, row] as const));
    expect(byMetric.get("quality.recall")!.status).toBe("regressed");
    expect(byMetric.get("quality.falsePositiveRate")!.status).toBe("improved");
    expect(byMetric.get("usage.totalTokens")!.status).toBe("improved");
    // Latency is neutral by design: wall-clock timing is machine noise.
    expect(byMetric.get("latency.p95Ms")!.status).toBe("unchanged");
  });

  it("applies the tolerance band and treats a zero baseline as strict", () => {
    const baseline = summary();
    baseline.quality.recall = 1;
    baseline.findings.duplicates = 0;

    const within = summary();
    within.quality.recall = 0.95;
    expect(compareSummaries(baseline, within, 0.1).find((row) => row.metric === "quality.recall")!.status).toBe(
      "unchanged",
    );
    expect(compareSummaries(baseline, within, 0).find((row) => row.metric === "quality.recall")!.status).toBe(
      "regressed",
    );

    const above = summary();
    above.findings.duplicates = 1;
    // A zero baseline cannot form a relative band, so any movement is flagged.
    expect(
      compareSummaries(baseline, above, 1).find((row) => row.metric === "findings.duplicates")!.status,
    ).toBe("regressed");
  });

  it("treats loss of a previously applicable metric as a regression", () => {
    const baseline = summary();
    baseline.quality.verdictAccuracy = 1;
    baseline.quality.blockingAccuracy = 1;
    const current = summary();
    current.quality.verdictAccuracy = null;
    current.quality.blockingAccuracy = null;
    const rows = compareSummaries(baseline, current, 0);
    expect(rows.find((row) => row.metric === "quality.verdictAccuracy")!.status).toBe("regressed");
    expect(rows.find((row) => row.metric === "quality.blockingAccuracy")!.status).toBe("regressed");

    const regained = summary();
    regained.quality.verdictAccuracy = 1;
    expect(
      compareSummaries(current, regained, 0).find(
        (row) => row.metric === "quality.verdictAccuracy",
      )!.status,
    ).toBe("improved");
  });

  it("rejects a negative tolerance", () => {
    expectEvalCode(() => compareSummaries(summary(), summary(), -1));
  });
});

describe("replay end to end", () => {
  it("scores the seeded corpus exactly as documented", async () => {
    const { summary } = await runEvalCorpus({
      corpusDir,
      mode: "replay",
      cwd: repoRoot,
      env: {},
    });
    expect(summary.mode).toBe("replay");
    expect(summary.cases).toEqual({ total: 4, scored: 4, failed: 0 });
    expect(summary.findings).toMatchObject({
      produced: 3,
      detected: 2,
      missed: 0,
      falsePositives: 1,
      duplicates: 0,
    });
    expect(summary.quality.recall).toBe(1);
    expect(summary.quality.verdictAccuracy).toBe(1);
    expect(summary.quality.blockingAccuracy).toBe(1);
    const perCase = new Map(summary.perCase.map((score) => [score.id, score] as const));
    expect(perCase.get("clean-change")!.produced).toBe(0);
    expect(perCase.get("refuted-noise")!.falsePositives).toBe(1);
    expect(perCase.get("duplicate-drafts")!.duplicates).toBe(0);
  });

  it("keeps replay credential-free when an override names a provider key", async () => {
    const dir = tempRoot();
    const override = path.join(dir, "override.json");
    writeJson(override, { provider: { apiKeyEnv: "ASSAY_EVAL_MISSING_KEY" } });
    const { summary } = await runEvalCorpus({
      corpusDir,
      mode: "replay",
      cwd: repoRoot,
      env: {},
      configOverride: override,
    });
    expect(summary.cases).toEqual({ total: 4, scored: 4, failed: 0 });
  });

  it("runs a filtered subset and rejects unknown filters", async () => {
    const { summary } = await runEvalCorpus({
      corpusDir,
      mode: "replay",
      cwd: repoRoot,
      env: {},
      filter: ["clean-change"],
    });
    expect(summary.cases).toEqual({ total: 1, scored: 1, failed: 0 });
    expect(summary.findings.produced).toBe(0);

    let threw = false;
    try {
      await runEvalCorpus({ corpusDir, mode: "replay", cwd: repoRoot, env: {}, filter: ["nope"] });
    } catch (error) {
      threw = true;
      expect((error as AssayError).code).toBe("EVAL_INVALID");
    }
    expect(threw).toBe(true);
  });

  it("retains one raw payload artifact per case when rawDir is set", async () => {
    const raw = path.join(tempRoot(), "raw");
    const { summary } = await runEvalCorpus({
      corpusDir,
      mode: "replay",
      cwd: repoRoot,
      env: {},
      rawDir: raw,
    });
    expect(summary.cases).toEqual({ total: 4, scored: 4, failed: 0 });
    for (const score of summary.perCase) {
      const artifact = JSON.parse(readFileSync(path.join(raw, `${score.id}.json`), "utf8")) as {
        id: string;
        payload?: unknown;
        failure?: unknown;
      };
      expect(artifact.id).toBe(score.id);
      expect(artifact.payload).toBeDefined();
      expect(artifact.failure).toBeUndefined();
    }
  });

  it("redacts token-like values from retained failure messages", async () => {
    root = mkdtempSync(path.join(tmpdir(), "sk-secret123456-"));
    const corpus = path.join(root, "corpus");
    const caseDir = path.join(corpus, "case-one");
    writeJson(path.join(caseDir, "pr.json"), {
      number: 1,
      title: "t",
      body: "b",
      author: "a",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
    });
    writeJson(path.join(caseDir, "expected", "ground-truth.json"), {
      version: 1,
      findings: [],
    });
    writeJson(path.join(caseDir, "scripted-model.json"), { finder: [] });
    writeFileSync(path.join(caseDir, "assay.json"), "{not json", "utf8");
    const raw = path.join(root, "raw");
    const { summary } = await runEvalCorpus({
      corpusDir: corpus,
      mode: "replay",
      cwd: repoRoot,
      env: {},
      rawDir: raw,
    });
    expect(summary.cases.failed).toBe(1);
    const artifactText = readFileSync(path.join(raw, "case-one.json"), "utf8");
    expect(artifactText).toContain("[redacted]");
    expect(artifactText).not.toContain("sk-secret123456");
  });

  it("records a failure artifact for a case that cannot run", async () => {
    const corpus = path.join(tempRoot(), "corpus");
    // A case whose pr.json fails schema validation fails at run time, not at
    // load time: the raw artifact must retain the bounded failure record.
    writeJson(path.join(corpus, "broken-case", "pr.json"), { number: "not-a-number" });
    writeJson(path.join(corpus, "broken-case", "scripted-model.json"), { finder: [] });
    writeJson(path.join(corpus, "broken-case", "expected", "ground-truth.json"), {
      version: 1,
      findings: [],
    });
    const raw = path.join(tempRoot(), "raw");
    const { summary } = await runEvalCorpus({
      corpusDir: corpus,
      mode: "replay",
      cwd: repoRoot,
      env: {},
      rawDir: raw,
    });
    expect(summary.cases).toEqual({ total: 1, scored: 0, failed: 1 });
    const artifact = JSON.parse(readFileSync(path.join(raw, "broken-case.json"), "utf8")) as {
      id: string;
      payload?: unknown;
      failure?: { code: string; message: string };
    };
    expect(artifact.id).toBe("broken-case");
    expect(artifact.payload).toBeUndefined();
    expect(artifact.failure?.code).toBeTypeOf("string");
    expect(artifact.failure?.message.length).toBeLessThanOrEqual(2_000);
  });
});

describe("eval cli", () => {
  it("runs the replay corpus against the seeded thresholds", async () => {
    const run = capture();
    const code = await runCli(["eval", "run"], run.io);
    expect(code).toBe(0);
    expect(run.stdout()).toContain("replay mode over 4 case(s)");
    expect(run.stdout()).toContain("quality:");
    expect(run.stderr()).toBe("");
  });

  it("skips the baseline comparison for filtered runs", async () => {
    // The repo baseline records the full corpus; a subset aggregates
    // differently and must not be flagged as a regression.
    const run = capture();
    expect(await runCli(["eval", "run", "--filter", "deadline-escape"], run.io)).toBe(0);
    expect(run.stdout()).toContain("replay mode over 1 case(s)");
    expect(run.stderr()).toBe("");
  });

  it("prints help for the eval command", async () => {
    for (const args of [["eval"], ["eval", "help"], ["eval", "--help"], ["eval", "run", "--help"], ["eval", "compare", "--help"]]) {
      const run = capture();
      expect(await runCli(args, run.io)).toBe(0);
      expect(run.stdout()).toContain("assay eval");
      expect(run.stdout()).toContain("assay eval compare");
      expect(run.stdout()).toContain("Run options:");
    }
  });

  it("rejects an empty filter list, duplicate filters and a missing compare config", async () => {
    const run = capture();
    expect(await runCli(["eval", "run", "--filter", ""], run.io)).toBe(2);
    expect(run.stderr()).toContain("--filter requires at least one case id");

    const duplicate = capture();
    expect(
      await runCli(["eval", "run", "--filter", "clean-change,clean-change"], duplicate.io),
    ).toBe(1);
    expect(duplicate.stderr()).toContain("repeats case: clean-change");

    const compare = capture();
    expect(
      await runCli(["eval", "compare", "--config-a", "missing-config.json"], compare.io),
    ).toBe(1);
    expect(compare.stderr()).toContain("[CONFIG_MISSING]");
  });

  it("rejects unknown subcommands and options with a usage error", async () => {
    const subcommand = capture();
    expect(await runCli(["eval", "nope"], subcommand.io)).toBe(2);
    expect(subcommand.stderr()).toContain("[USAGE]");

    const option = capture();
    expect(await runCli(["eval", "run", "--bogus"], option.io)).toBe(2);
    expect(option.stderr()).toContain("[USAGE]");

    const repeated = capture();
    expect(await runCli(["eval", "run", "--filter", "clean-change", "--filter", "clean-change"], repeated.io)).toBe(2);
  });

  it("gates live mode behind ASSAY_LIVE=1", async () => {
    const run = capture({});
    expect(await runCli(["eval", "run", "--mode", "live"], run.io)).toBe(2);
    expect(run.stderr()).toContain("ASSAY_LIVE=1");
  });

  it("fails on unknown filters and threshold breaches", async () => {
    const filter = capture();
    expect(await runCli(["eval", "run", "--filter", "nope"], filter.io)).toBe(1);
    expect(filter.stderr()).toContain("[EVAL_INVALID]");

    const thresholds = capture();
    const file = path.join(tempRoot(), "thresholds.json");
    writeJson(file, { version: 1, rules: [{ metric: "quality.recall", min: 2 }] });
    expect(await runCli(["eval", "run", "--thresholds", file], thresholds.io)).toBe(1);
    expect(thresholds.stderr()).toContain("threshold breached: quality.recall");
  });

  it("retains raw payload artifacts with --raw", async () => {
    const dir = tempRoot();
    const raw = path.join(dir, "raw");
    const run = capture();
    expect(await runCli(["eval", "run", "--raw", raw], run.io)).toBe(0);
    const artifacts = readdirSync(raw)
      .filter((name) => name.endsWith(".json"))
      .sort();
    expect(artifacts).toEqual([
      "clean-change.json",
      "deadline-escape.json",
      "duplicate-drafts.json",
      "refuted-noise.json",
    ]);
    const payload = JSON.parse(readFileSync(path.join(raw, "deadline-escape.json"), "utf8")) as {
      id: string;
      payload: { summary: { verdict: string } };
    };
    expect(payload.id).toBe("deadline-escape");
    expect(payload.payload.summary.verdict).toBe("request_changes");
  });

  it("records a baseline and compares against it", async () => {
    const dir = tempRoot();
    const baseline = path.join(dir, "baseline.json");
    const recorded = capture();
    expect(
      await runCli(["eval", "run", "--record-baseline", "--baseline", baseline, "--out", path.join(dir, "run.json")], recorded.io),
    ).toBe(0);
    const artifact = JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8")) as EvalSummary;
    expect(artifact.cases).toEqual({ total: 4, scored: 4, failed: 0 });
    expect(JSON.parse(readFileSync(baseline, "utf8")).recordedAt).toBeTypeOf("string");

    const compared = capture();
    expect(await runCli(["eval", "run", "--baseline", baseline], compared.io)).toBe(0);
    expect(compared.stderr()).toBe("");
  });

  it("rejects malformed and mismatched baselines", async () => {
    const dir = tempRoot();
    const malformed = path.join(dir, "malformed.json");
    writeJson(malformed, { version: 1 });
    const bad = capture();
    expect(await runCli(["eval", "run", "--baseline", malformed], bad.io)).toBe(1);
    expect(bad.stderr()).toContain("[EVAL_INVALID]");
    expect(bad.stderr()).toContain("not a valid evaluation summary");

    const live = summarize({
      mode: "live",
      corpus: "eval/corpus",
      totalCases: 4,
      scores: [],
    });
    const mismatched = path.join(dir, "live.json");
    writeJson(mismatched, live);
    const mismatch = capture();
    expect(await runCli(["eval", "run", "--baseline", mismatched], mismatch.io)).toBe(1);
    expect(mismatch.stderr()).toContain("[EVAL_INVALID]");
    expect(mismatch.stderr()).toContain("recorded in live mode");
  });

  it("does not record a baseline for a failing run", async () => {
    const dir = tempRoot();
    const baseline = path.join(dir, "baseline.json");
    const thresholds = path.join(dir, "thresholds.json");
    writeJson(thresholds, {
      version: 1,
      rules: [{ metric: "quality.recall", min: 2 }],
    });
    const run = capture();
    expect(
      await runCli(
        [
          "eval",
          "run",
          "--record-baseline",
          "--baseline",
          baseline,
          "--thresholds",
          thresholds,
        ],
        run.io,
      ),
    ).toBe(1);
    expect(run.stderr()).toContain("baseline was not recorded");
    expect(() => readFileSync(baseline)).toThrow();
  });

  it("merges config overrides over case configs for run and compare", async () => {
    const dir = tempRoot();
    const configA = path.join(dir, "config-a.json");
    const configB = path.join(dir, "config-b.json");
    writeJson(configA, {
      version: 1,
      model: { provider: "test", model: "config-a" },
      review: { finders: 1 },
    });
    writeJson(configB, {
      version: 1,
      model: { provider: "test", model: "config-b" },
      review: { finders: 2 },
    });

    const compared = capture();
    const compareCode = await runCli(
      ["eval", "compare", "--config-a", configA, "--config-b", configB],
      compared.io,
    );
    expect(compareCode).toBe(0);
    expect(compared.stdout()).toMatch(/[1-9]\d* metric\(s\) changed/);
    expect(compared.stdout()).toContain("usage.totalTokens");

    const out = path.join(dir, "override.json");
    const overridden = capture();
    expect(
      await runCli(
        [
          "eval",
          "run",
          "--config",
          configB,
          "--filter",
          "clean-change,deadline-escape,duplicate-drafts,refuted-noise",
          "--out",
          out,
        ],
        overridden.io,
      ),
    ).toBe(0);
    const summary = JSON.parse(readFileSync(out, "utf8")) as EvalSummary;
    const baseline = JSON.parse(
      readFileSync(path.join(repoRoot, "eval", "baseline.json"), "utf8"),
    ) as EvalSummary;
    expect(summary.usage.turns).toBeGreaterThan(baseline.usage.turns);
    expect(summary.cases).toEqual({ total: 4, scored: 4, failed: 0 });
  });
});