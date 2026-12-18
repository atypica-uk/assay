import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assayConfigSchema, limitsSchema } from "../src/config/config.js";
import {
  parseReviewPayload,
  type Finding,
  type FindingDraft,
} from "../src/contracts/review.js";
import {
  loadContext,
  type PriorReviewThread,
  type ReviewContext,
} from "../src/context/context.js";
import { buildPayload, compileFindings } from "../src/review/foundry/compile.js";
import { reconcileCompiled } from "../src/review/reconcile.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const baseContext = loadContext({
  fixture: path.join(repoRoot, "fixtures/pr-basic"),
  limits: limitsSchema.parse({}),
});

function config(reconcilePriorThreads = true) {
  return assayConfigSchema.parse({
    version: 1,
    model: { provider: "test", model: "test-model" },
    review: { finders: 1, reconcilePriorThreads },
  });
}

function draft(
  title: string,
  options: {
    criterion?: string;
    path?: string;
    line?: number;
    evidence?: string;
  } = {},
): FindingDraft {
  const line = options.line ?? 24;
  const evidence = options.evidence ?? "line 24 ignores deadline";
  return {
    criterion: options.criterion ?? "correctness",
    severity: "major",
    title,
    body: `${title} body`,
    confidence: 0.85,
    anchor: {
      path: options.path ?? "src/fetch.ts",
      startLine: line,
      endLine: line,
      side: "RIGHT",
    },
    evidence: [
      {
        kind: "code",
        detail: evidence,
        path: options.path ?? "src/fetch.ts",
        line,
      },
    ],
    suggestion: null,
  };
}

function compiledWith(drafts: FindingDraft[], settings = config()) {
  const verifications = new Map(
    drafts.map((entry, index) => [
      `finder-1:${index}`,
      { status: "confirmed" as const, reason: "confirmed", evidence: [], confidence: 0.9 },
    ]),
  );
  return compileFindings(
    baseContext,
    settings,
    [{ id: "finder-1", drafts }],
    { verifications },
  );
}

function findingOf(compiled: ReturnType<typeof compiledWith>): Finding {
  return compiled.findings[0]!;
}

function assayThread(
  finding: Finding,
  options: {
    authorReplies?: string[];
    bodyOverride?: string;
    path?: string;
    line?: number;
    commentId?: number;
  } = {},
): PriorReviewThread {
  return {
    commentId: options.commentId ?? 100,
    path: options.path ?? finding.anchor?.path,
    line: options.line ?? finding.anchor?.startLine,
    comments: [
      {
        author: "review-bot[bot]",
        isBot: true,
        body:
          options.bodyOverride ??
          `**major** · ${finding.criterion} — ${finding.title}\n\n${finding.body}\n\n**Evidence**\n\n- *code*: ${finding.evidence[0]?.detail ?? ""}\n\n<!-- assay-finding:${finding.id} -->`,
      },
      ...(options.authorReplies ?? []).map((body) => ({
        author: "alice",
        body,
        isBot: false,
      })),
    ],
  };
}

function contextWith(threads: PriorReviewThread[] | undefined): ReviewContext {
  return {
    ...baseContext,
    ...(threads === undefined ? {} : { priorThreads: threads }),
  };
}

describe("prior-thread reconciliation", () => {
  it("degrades gracefully with missing prior data or when disabled", () => {
    const compiled = compiledWith([draft("Deadline ignored")]);
    expect(reconcileCompiled(contextWith(undefined), config(), compiled)).toBe(compiled);
    expect(reconcileCompiled(contextWith([]), config(), compiled)).toBe(compiled);

    const thread = assayThread(findingOf(compiled));
    const disabled = reconcileCompiled(contextWith([thread]), config(false), compiled);
    expect(disabled.reconciliation).toBeUndefined();
    expect(disabled.findings).toHaveLength(1);
  });

  it("keeps a duplicate finding tied to an existing unresolved thread", () => {
    const compiled = compiledWith([draft("Deadline ignored")]);
    const finding = findingOf(compiled);
    const reconciled = reconcileCompiled(
      contextWith([assayThread(finding, { authorReplies: [] })]),
      config(),
      compiled,
    );

    expect(reconciled.findings).toHaveLength(1);
    expect(reconciled.findings[0]!.sources).toEqual([
      { finder: 1, findingId: finding.id },
    ]);
    expect(reconciled.reconciliation).toEqual([
      expect.objectContaining({
        threadIndex: 0,
        findingId: finding.id,
        status: "duplicate",
        action: "keep",
      }),
    ]);
    expect(reconciled.notes.join(" ")).toContain("reconciliation: 0 fixed, 0 rebutted, 0 unresolved, 1 duplicate");
    const payload = parseReviewPayload(buildPayload(baseContext, reconciled, undefined));
    expect(payload.reconciliation?.outcomes).toHaveLength(1);
  });

  it("suppresses a rebutted finding only when no new evidence appears", () => {
    const compiled = compiledWith([draft("Deadline ignored")]);
    const finding = findingOf(compiled);
    const reconciled = reconcileCompiled(
      contextWith([
        assayThread(finding, { authorReplies: ["This is intentional because the caller aborts."] }),
      ]),
      config(),
      compiled,
    );

    expect(reconciled.findings).toEqual([]);
    expect(reconciled.verifications).toEqual([]);
    expect(reconciled.verdict).toBe("approve");
    expect(reconciled.reconciliation).toEqual([
      expect.objectContaining({
        status: "rebutted",
        action: "reply_resolve",
        findingId: finding.id,
        reply: expect.stringContaining("previous rebuttal stands"),
      }),
    ]);
    expect(parseReviewPayload(buildPayload(baseContext, reconciled, undefined)).summary.verdict).toBe("approve");
  });

  it("recognises a fixed reply and suppresses the resurfaced finding", () => {
    const compiled = compiledWith([draft("Deadline ignored")]);
    const finding = findingOf(compiled);
    const reconciled = reconcileCompiled(
      contextWith([assayThread(finding, { authorReplies: ["Fixed in commit abc123."] })]),
      config(),
      compiled,
    );
    expect(reconciled.findings).toEqual([]);
    expect(reconciled.reconciliation?.[0]).toMatchObject({
      status: "fixed",
      action: "reply_resolve",
    });
  });

  it("keeps an unresolved finding when the new review has new evidence", () => {
    const compiled = compiledWith([
      draft("Deadline ignored", { evidence: "new failing input exceeds deadline" }),
    ]);
    const finding = findingOf(compiled);
    const prior = assayThread(finding, {
      bodyOverride: `**major** · correctness — Deadline ignored\n\nOld body\n\n<!-- assay-finding:${finding.id} -->`,
      authorReplies: ["Please check the retry branch."],
    });
    const reconciled = reconcileCompiled(contextWith([prior]), config(), compiled);

    expect(reconciled.findings).toHaveLength(1);
    expect(reconciled.findings[0]!.evidence[0]!.detail).toBe("new failing input exceeds deadline");
    expect(reconciled.reconciliation).toEqual([
      expect.objectContaining({
        status: "unresolved",
        action: "reply",
        reply: expect.stringContaining("new failing input exceeds deadline"),
      }),
    ]);
  });

  it("replies to and resolves prior Assay threads that no longer have a finding", () => {
    const oldCompiled = compiledWith([draft("Already fixed issue")]);
    const oldFinding = findingOf(oldCompiled);
    const current = compiledWith([draft("Different issue", { line: 30 })]);
    const reconciled = reconcileCompiled(
      contextWith([assayThread(oldFinding)]),
      config(),
      current,
    );

    expect(reconciled.findings).toHaveLength(1);
    expect(reconciled.reconciliation).toEqual([
      expect.objectContaining({
        threadIndex: 0,
        findingId: null,
        status: "fixed",
        action: "reply_resolve",
        reply: expect.stringContaining("no matching finding"),
      }),
    ]);
  });

  it("matches prior threads by location and criterion when no marker exists", () => {
    const compiled = compiledWith([draft("Same location issue")]);
    const finding = findingOf(compiled);
    const prior: PriorReviewThread = {
      commentId: 50,
      path: "src/fetch.ts",
      line: 24,
      comments: [
        {
          author: "review-bot",
          isBot: true,
          body: "**major** · correctness — Same location issue\n\nbody",
        },
      ],
    };
    const reconciled = reconcileCompiled(contextWith([prior]), config(), compiled);
    expect(reconciled.findings).toHaveLength(1);
    expect(reconciled.reconciliation).toEqual([
      expect.objectContaining({
        status: "duplicate",
        action: "keep",
        findingId: finding.id,
      }),
    ]);
  });

  it("ignores unrelated human threads and malformed threads without failing", () => {
    const compiled = compiledWith([draft("Deadline ignored")]);
    const unrelated: PriorReviewThread = {
      path: "docs/http.md",
      line: 2,
      comments: [{ author: "bob", isBot: false, body: "Please rename this section." }],
    };
    const malformed = {
      path: "src/fetch.ts",
      comments: [{ author: "bob", isBot: false, body: null as unknown as string }],
    } as PriorReviewThread;
    const reconciled = reconcileCompiled(
      contextWith([unrelated, malformed]),
      config(),
      compiled,
    );
    expect(reconciled.reconciliation).toBeUndefined();
    expect(reconciled.findings).toHaveLength(1);
  });
});
