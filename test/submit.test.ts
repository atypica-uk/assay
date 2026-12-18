import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assayConfigSchema } from "../src/config/config.js";
import { REVIEW_PAYLOAD_EXAMPLE } from "../src/contracts/examples.js";
import type { ReviewPayload } from "../src/contracts/review.js";
import { AssayError } from "../src/errors.js";
import { planSubmission, submitReview } from "../src/github/submit.js";

const token = "ghp_write_token";
const fixtureDiff = readFileSync(
  fileURLToPath(new URL("../fixtures/pr-basic/diff.patch", import.meta.url)),
  "utf8",
);

function config(overrides: {
  submit?: Record<string, unknown>;
  github?: Record<string, unknown>;
} = {}) {
  return assayConfigSchema.parse({
    version: 1,
    model: { provider: "test", model: "test-model" },
    github: {
      apiUrl: "https://api.github.test",
      graphqlUrl: "https://api.github.test/graphql",
      tokenEnv: "GH_TOKEN",
      ...overrides.github,
    },
    ...(overrides.submit === undefined ? {} : { submit: overrides.submit }),
  });
}

function payload(): ReviewPayload {
  return structuredClone(REVIEW_PAYLOAD_EXAMPLE) as ReviewPayload;
}

interface StubState {
  reviews: Array<{ id: number; state: string; body: string; html_url: string }>;
  threads: Array<{
    id: string;
    isResolved: boolean;
    comments: { nodes: Array<{ body: string }> };
  }>;
  requested: { users: Array<{ login: string }>; teams: Array<{ slug: string }> };
  comments: Array<{ id: number; body: string }>;
  replyCalls: Array<{ commentId: number; body: string }>;
  graphqlCalls: Array<{ query: string; variables: Record<string, unknown> }>;
  posts: Array<{ event: string; body: string; comments: unknown[]; commit_id: string }>;
  dismissals: number[];
  labelCalls: unknown[];
  reviewerCalls: Array<{ method: string; body: unknown }>;
  nextFail: "none" | "review-after-store" | "review-403" | "graphql" | "labels-403";
}

function makeApi(initial?: Partial<StubState>): {
  fetch: typeof fetch;
  state: StubState;
  auth: string[];
} {
  const state: StubState = {
    reviews: initial?.reviews ?? [],
    threads: initial?.threads ?? [],
    requested: initial?.requested ?? { users: [], teams: [] },
    comments: initial?.comments ?? [],
    replyCalls: [],
    graphqlCalls: [],
    posts: [],
    dismissals: [],
    labelCalls: [],
    reviewerCalls: [],
    nextFail: "none",
  };
  let nextReviewId = 900;
  const auth: string[] = [];
  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(input instanceof URL ? input.toString() : String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    auth.push(headers.get("authorization") ?? "");
    const body =
      init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as Record<string, unknown>);
    const json = (value: unknown, status = 200): Response =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (url.pathname === "/graphql" && method === "POST") {
      const query = String(body?.query ?? "");
      const variables = (body?.variables ?? {}) as Record<string, unknown>;
      state.graphqlCalls.push({ query, variables });
      if (state.nextFail === "graphql") {
        return json({ errors: [{ message: "Resource not accessible by integration" }] });
      }
      if (query.includes("reviewThreads")) {
        return json({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: state.threads,
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        });
      }
      const threadId = String(variables.threadId);
      const thread = state.threads.find((entry) => entry.id === threadId);
      if (thread !== undefined) thread.isResolved = true;
      return json({ data: { resolveReviewThread: { thread: { id: threadId, isResolved: true } } } });
    }

    if (url.pathname === "/repos/o/r/pulls/7/reviews" && method === "GET") {
      return json(state.reviews);
    }
    if (url.pathname === "/repos/o/r/pulls/7/reviews" && method === "POST") {
      const payloadBody = body as unknown as {
        event: string;
        body: string;
        comments: unknown[];
        commit_id: string;
      };
      state.posts.push(payloadBody);
      if (state.nextFail === "review-403") {
        return json({ message: "forbidden" }, 403);
      }
      const review = {
        id: nextReviewId,
        state: payloadBody.event === "APPROVE" ? "APPROVED" : payloadBody.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED",
        body: payloadBody.body,
        html_url: `https://github.com/o/r/pull/7#pullrequestreview-${nextReviewId}`,
      };
      nextReviewId += 1;
      state.reviews.push(review);
      if (state.nextFail === "review-after-store") {
        return json({ message: "boom" }, 500);
      }
      return json(review, 201);
    }
    const dismissal = /^\/repos\/o\/r\/pulls\/7\/reviews\/(\d+)\/dismissals$/.exec(url.pathname);
    if (dismissal !== null && method === "PUT") {
      const id = Number(dismissal[1]);
      state.dismissals.push(id);
      const review = state.reviews.find((entry) => entry.id === id);
      if (review !== undefined) review.state = "DISMISSED";
      return json({ id });
    }
    if (url.pathname === "/repos/o/r/issues/7/labels" && method === "POST") {
      if (state.nextFail === "labels-403") return json({ message: "forbidden" }, 403);
      state.labelCalls.push(body);
      return json([]);
    }
    if (url.pathname === "/repos/o/r/pulls/7/comments" && method === "GET") {
      return json(state.comments);
    }
    const reply = /^\/repos\/o\/r\/pulls\/7\/comments\/(\d+)\/replies$/.exec(url.pathname);
    if (reply !== null && method === "POST") {
      const commentId = Number(reply[1]);
      const replyBody = String((body as { body?: unknown } | undefined)?.body ?? "");
      state.replyCalls.push({ commentId, body: replyBody });
      const comment = { id: 2000 + state.replyCalls.length, body: replyBody };
      state.comments.push(comment);
      return json({ id: comment.id }, 201);
    }
    if (url.pathname === "/repos/o/r/pulls/7/requested_reviewers") {
      if (method === "GET") return json(state.requested);
      state.reviewerCalls.push({ method, body });
      return json({});
    }
    return json({ message: "not found" }, 404);
  };
  return { fetch: fetchImpl as typeof fetch, state, auth };
}

describe("submission plan", () => {
  it("shows the policy outcome on the verdict line and keeps policy notes out of the body", () => {
    const source = payload();
    source.summary.verdict = "comment";
    source.summary.blockingFindingIds = [];
    source.summary.policy = {
      verdict: "comment",
      rule: "comment",
      ungatedVerdict: "approve",
      hostVerdict: "approve",
    };
    source.summary.coverage.notes = ["policy gate: comment"];
    const plan = planSubmission(source, config());
    expect(plan.event).toBe("COMMENT");
    expect(plan.body).toContain(
      "**Verdict:** comment (policy gate; would have been: approve)",
    );
    expect(plan.body).not.toContain("### Coverage");
    expect(plan.body).not.toContain("policy gate: comment");

    const clamped = payload();
    clamped.summary.verdict = "comment";
    clamped.summary.blockingFindingIds = [];
    clamped.summary.policy = {
      verdict: "comment",
      rule: "comment",
      ungatedVerdict: "comment",
      hostVerdict: "approve",
    };
    clamped.summary.coverage.notes = [
      "policy gate: comment",
      "policy clamp: self-authored review cannot approve",
    ];
    const clampedPlan = planSubmission(clamped, config());
    expect(clampedPlan.body).toContain(
      "**Verdict:** comment (policy clamp; would have been: approve)",
    );
    expect(clampedPlan.body).not.toContain("### Coverage");
    expect(clampedPlan.body).not.toContain("policy clamp: self-authored review cannot approve");
  });

  it("maps verdicts, builds inline comments and excludes unconfirmed findings from the body", () => {
    const settings = config({
      submit: { labels: ["reviewed"], reviewers: ["bob"], teams: ["reviewers"] },
    });
    const source = payload();
    const plan = planSubmission(source, settings);

    expect(plan.event).toBe("REQUEST_CHANGES");
    expect(plan.comments).toHaveLength(1);
    expect(plan.comments[0]).toMatchObject({
      path: "src/fetch.ts",
      line: 27,
      startLine: 24,
      side: "RIGHT",
    });
    expect(plan.comments[0]!.body).toContain("Suggested change");
    expect(plan.comments[0]!.body).toContain("assay-finding:");
    expect(plan.body).toBe(
      `One confirmed major finding: the retry loop can outlive the configured deadline.\n\n1 major finding (1 blocking): Retry loop can exceed the configured deadline\n\n**Verdict:** request changes\n\n${plan.marker}`,
    );
    expect(plan.body).toContain("Retry loop can exceed the configured deadline");
    expect(plan.body).not.toContain("### Findings");
    expect(plan.body).not.toContain("### Coverage");
    expect(plan.body).not.toContain("### Residual risks");
    expect(plan.body).not.toContain("No test covers cancelled retries");
    expect(plan.body).not.toContain("Cancellation is exercised");
    expect(plan.body).not.toContain("refuted");
    expect(plan.body).not.toContain("Unanchored; not posted as an inline comment.");
    expect(plan.body).not.toContain("Fixture review.");
    expect(plan.comments[0]!.body).not.toContain("Verification:");
    expect(plan.comments[0]!.body).toContain(
      `<details><summary>Why</summary>\n\n${payload().verifications[0]!.reason}\n\n</details>`,
    );
    expect(plan.comments[0]!.body).not.toContain(
      payload().findings[0]!.suggestion!.rationale,
    );
    expect(plan.labels).toEqual(["reviewed"]);
    expect(plan.reviewers).toEqual(["bob"]);
    expect(plan.teams).toEqual(["reviewers"]);

    const approve = payload();
    approve.summary.verdict = "approve";
    approve.summary.blockingFindingIds = [];
    expect(planSubmission(approve, settings).event).toBe("APPROVE");

    const comment = payload();
    comment.summary.verdict = "comment";
    comment.summary.blockingFindingIds = [];
    expect(planSubmission(comment, settings).event).toBe("COMMENT");
  });

  it("publishes confirmed unanchored findings and discloses unknown candidates once", () => {
    const source = payload();
    const confirmed = source.findings[0]!;
    const refuted = source.findings[1]!;
    const unknown = structuredClone(refuted);
    unknown.id = "F-bbbbbbbbbbbb";
    unknown.title = "Unverified low confidence issue";
    unknown.body = "This candidate body must not be published.";
    source.findings.push(unknown);
    source.verifications.push({
      findingId: unknown.id,
      status: "unknown",
      reason: "Low confidence (0.20 below 0.50).",
      evidence: [],
    });
    source.summary.overview = "One confirmed issue and some candidates.";
    const plan = planSubmission(source, config());

    expect(plan.body.split(confirmed.title).length - 1).toBe(1);
    expect(plan.body).toContain("1 major finding (1 blocking): Retry loop can exceed the configured deadline");
    expect(plan.body).not.toContain("### Findings");
    expect(plan.body).not.toContain(refuted.title);
    expect(plan.body).not.toContain("Cancellation is exercised");
    expect(plan.body).not.toContain(unknown.title);
    expect(plan.body).not.toContain("This candidate body must not be published.");
    expect(plan.body).toContain(
      "1 candidate finding could not be verified and was not published.",
    );
    expect(plan.body.split("could not be verified").length - 1).toBe(1);
    expect(plan.comments).toHaveLength(1);
    expect(source.findings).toHaveLength(3);
    expect(source.verifications).toHaveLength(3);

    const unanchored = payload();
    const unanchoredFinding = unanchored.findings[1]!;
    unanchored.verifications.find((entry) => entry.findingId === unanchoredFinding.id)!.status =
      "confirmed";
    const unanchoredPlan = planSubmission(unanchored, config());
    expect(unanchoredPlan.body).not.toContain(unanchored.findings[0]!.title);
    expect(unanchoredPlan.body).toContain(unanchoredFinding.title);
    expect(unanchoredPlan.body).toContain("Unanchored; not posted as an inline comment.");
    expect(unanchoredPlan.body).toContain("Cancellation is exercised");
    expect(unanchoredPlan.body).toContain("### Findings");
    expect(unanchoredPlan.comments).toHaveLength(1);
  });

  it("discloses low-confidence confirmation separately from verification failure", () => {
    const source = payload();
    const candidate = source.findings[1]!;
    source.verifications = source.verifications.map((entry) =>
      entry.findingId === candidate.id
        ? {
            ...entry,
            status: "low_confidence" as const,
            reason: "Low confidence confirmation (0.20 below 0.50).",
          }
        : entry,
    );
    source.summary.overview = "Review complete.";
    const plan = planSubmission(source, config());
    expect(plan.body).not.toContain(candidate.title);
    expect(plan.body).not.toContain("could not be verified");
    expect(plan.body).toContain(
      "1 candidate finding had low-confidence confirmation and was not published.",
    );
    expect(plan.comments).toHaveLength(1);
  });

  it("discloses plural unknown and low-confidence candidates on separate lines", () => {
    const source = payload();
    const baseFinding = source.findings[1]!;
    const addCandidate = (
      id: string,
      title: string,
      status: "unknown" | "low_confidence",
    ) => {
      source.findings.push({ ...structuredClone(baseFinding), id, title });
      source.verifications.push({
        findingId: id,
        status,
        reason: status === "unknown" ? "verifier failed" : "Low confidence confirmation.",
        evidence: [],
      });
    };
    addCandidate("F-bbbbbbbbbbbb", "Unknown candidate two", "unknown");
    addCandidate("F-eeeeeeeeeeee", "Unknown candidate three", "unknown");
    addCandidate("F-cccccccccccc", "Low confidence candidate one", "low_confidence");
    addCandidate("F-dddddddddddd", "Low confidence candidate two", "low_confidence");
    source.summary.overview = "Review complete.";
    const plan = planSubmission(source, config());
    expect(plan.body).toContain(
      "2 candidate findings could not be verified and were not published.",
    );
    expect(plan.body).toContain(
      "2 candidate findings had low-confidence confirmation and were not published.",
    );
    expect(plan.body).not.toContain("Unknown candidate two");
    expect(plan.body).not.toContain("Low confidence candidate one");
    expect(plan.body).not.toContain("Low confidence candidate two");
    expect(plan.body).not.toContain("### Findings");
    expect(plan.body.indexOf("could not be verified")).toBeLessThan(
      plan.body.indexOf(plan.marker),
    );
    expect(plan.body.indexOf("low-confidence confirmation")).toBeLessThan(
      plan.body.indexOf(plan.marker),
    );
  });

  it("lists confirmed findings that could not be posted inline", () => {
    const plan = planSubmission(
      payload(),
      config({ submit: { inlineComments: false } }),
    );
    expect(plan.comments).toEqual([]);
    expect(plan.body).toContain("### Findings");
    expect(plan.body).toContain(payload().findings[0]!.title);
    expect(plan.body).toContain(payload().findings[0]!.body);
  });

  it("discloses only reduced coverage and omits residual risks", () => {
    const source = payload();
    source.summary.coverage.filesSkipped = 2;
    source.summary.coverage.notes = [
      "context truncated: files:2",
      "prefetch degraded: optional template read failed",
      "context truncated: diff",
      "suggestions: 1 accepted (0 authored), 0 rejected, 0 none",
      "verification failed: finder-2:0",
    ];
    const plan = planSubmission(source, config());
    expect(plan.body).toContain("### Coverage");
    expect(plan.body).toContain("2 changed file(s) were skipped");
    expect(plan.body).not.toContain("context truncated: files:2");
    expect(plan.body).toContain("prefetch degraded: optional template read failed");
    expect(plan.body).toContain("context truncated: diff");
    expect(plan.body).not.toContain("suggestions:");
    expect(plan.body).not.toContain("verification failed:");
    expect(plan.body).not.toContain("### Residual risks");
    expect(plan.body).not.toContain(source.summary.residualRisks[0]!);
  });

  it("omits repetitive evidence and verifier reasoning from inline comments", () => {
    const source = payload();
    const finding = source.findings[0]!;
    const repetitive = finding.body.slice(0, 80);
    finding.evidence = [
      { kind: "code", detail: repetitive, path: "src/fetch.ts", line: 24 },
      { kind: "test", detail: "A distinct missing assertion covers timeout overflow.", path: "src/fetch.test.ts" },
    ];
    source.verifications[0]!.reason = "Verifier reasoning that should not be repeated.";
    const plan = planSubmission(source, config());
    const comment = plan.comments[0]!.body;
    expect(comment).toContain("<details><summary>Evidence (1)</summary>");
    expect(comment.split(repetitive).length - 1).toBe(1);
    expect(comment).toContain("<details><summary>Why</summary>");
    expect(comment).toContain("Verifier reasoning that should not be repeated.");
    expect(comment).toContain("**Suggested change**");
    expect(comment.indexOf("</details>")).toBeLessThan(comment.indexOf("**Suggested change**"));
    expect(comment).toContain(
      "- *test* (src/fetch.test.ts): A distinct missing assertion covers timeout overflow.",
    );
    expect(comment).not.toContain("Verification:");
    expect(comment).not.toContain("Check the deadline at the top of each retry.");
  });

  it("bounds a long overview in the posted body", () => {
    const source = payload();
    source.summary.overview = Array.from(
      { length: 6 },
      (_, index) => `Sentence ${index + 1} contains more narrative than needed.`,
    ).join(" ");
    const plan = planSubmission(source, config());
    expect(plan.body).not.toContain("Sentence 4");
    expect(plan.body.length).toBeLessThan(600);
  });

  it("omits the standalone no-confirmed-findings line when the overview states the outcome", () => {
    const refutedOnly = payload();
    const confirmedId = refutedOnly.findings[0]!.id;
    refutedOnly.findings = refutedOnly.findings.filter((finding) => finding.id !== confirmedId);
    refutedOnly.verifications = refutedOnly.verifications.filter(
      (entry) => entry.findingId !== confirmedId,
    );
    refutedOnly.summary.verdict = "approve";
    refutedOnly.summary.blockingFindingIds = [];
    refutedOnly.summary.overview = "The review reported no confirmed findings.";
    const refutedPlan = planSubmission(refutedOnly, config());
    expect(refutedPlan.body).toBe(
      `The review reported no confirmed findings.\n\n**Verdict:** approve\n\n${refutedPlan.marker}`,
    );
    expect(refutedPlan.body).not.toContain("could not be verified");
    expect(refutedPlan.body).not.toContain("No test covers cancelled retries");
    expect(refutedPlan.comments).toEqual([]);

    const unverifiedOnly = structuredClone(refutedOnly);
    unverifiedOnly.verifications = unverifiedOnly.verifications.map((entry) => ({
      ...entry,
      status: "unknown" as const,
      reason: "Verifier failed.",
    }));
    unverifiedOnly.summary.verdict = "comment";
    const unverifiedPlan = planSubmission(unverifiedOnly, config());
    expect(unverifiedPlan.body).toContain(
      "The review reported no confirmed findings.\n\n**Verdict:** comment\n\n1 candidate finding could not be verified and was not published.",
    );
    expect(unverifiedPlan.body).not.toContain("No confirmed findings.");
    expect(unverifiedPlan.body).not.toContain("No test covers cancelled retries");
    expect(unverifiedPlan.comments).toEqual([]);
  });

  it("keeps the no-confirmed-findings outcome line for the deterministic fallback overview", () => {
    const fallback = payload();
    const confirmedId = fallback.findings[0]!.id;
    fallback.findings = fallback.findings.filter((finding) => finding.id !== confirmedId);
    fallback.verifications = fallback.verifications.filter(
      (entry) => entry.findingId !== confirmedId,
    );
    fallback.summary.verdict = "approve";
    fallback.summary.blockingFindingIds = [];
    fallback.summary.overview = "Reviewed 2 file(s) with 1 finder(s).";
    fallback.summary.coverage.notes = ["summary step failed; used deterministic overview"];
    const plan = planSubmission(fallback, config());
    expect(plan.body).toContain(
      "Reviewed 2 file(s) with 1 finder(s).\n\nNo confirmed findings.\n\n**Verdict:** approve",
    );
  });

  it("keeps the disclosure line before truncated findings and hides internal failure notes", () => {
    const source = payload();
    source.findings = [];
    source.verifications = [];
    source.summary.overview = "Review complete.";
    source.summary.blockingFindingIds = [];
    source.summary.verdict = "comment";
    source.summary.coverage.notes = [
      "verification failed: finder-1:0",
      "low-confidence findings: 2",
      "prefetch degraded: issues",
    ];
    source.findings.push({
      id: "F-aaaaaaaaaaaa",
      criterion: "correctness",
      severity: "minor",
      title: "Refuted candidate",
      body: "Refuted candidate body.",
      confidence: 0.9,
      anchor: null,
      evidence: [],
      suggestion: null,
    });
    source.verifications.push({
      findingId: "F-aaaaaaaaaaaa",
      status: "unknown",
      reason: "verifier timed out",
      evidence: [],
    });
    for (let index = 0; index < 160; index += 1) {
      const id = `F-${String(index + 1).padStart(12, "0")}`;
      source.findings.push({
        id,
        criterion: "correctness",
        severity: "minor",
        title: `Confirmed finding ${index}`,
        body: `Confirmed body ${index} ${"x".repeat(900)}`,
        confidence: 0.9,
        anchor: null,
        evidence: [],
        suggestion: null,
      });
      source.verifications.push({
        findingId: id,
        status: "confirmed",
        reason: "confirmed",
        evidence: [],
      });
    }
    const plan = planSubmission(source, config());
    expect(plan.body).toContain(
      "1 candidate finding could not be verified and was not published.",
    );
    expect(plan.body).toContain("Confirmed finding 0");
    expect(plan.body).not.toContain("verification failed: finder-1:0");
    expect(plan.body).not.toContain("low-confidence findings: 2");
    expect(plan.body).toContain("[truncated]");
    expect(source.summary.coverage.notes).toContain("verification failed: finder-1:0");

    const compact = payload();
    compact.summary.coverage.notes = [
      "verification failed: finder-1:0",
      "low-confidence findings: 2",
      "prefetch degraded: issues",
    ];
    const compactPlan = planSubmission(compact, config());
    expect(compactPlan.body).not.toContain("verification failed: finder-1:0");
    expect(compactPlan.body).not.toContain("low-confidence findings: 2");
    expect(compactPlan.body).toContain("prefetch degraded: issues");
  });

  it("posts accepted suggestions as committable suggestion blocks on the suggestion range", () => {
    const source = payload();
    const suggestion = source.findings[0]!.suggestion!;
    const plan = planSubmission(source, config(), { diff: fixtureDiff });
    expect(plan.comments[0]).toMatchObject({
      path: "src/fetch.ts",
      line: 27,
      startLine: 24,
      startSide: "RIGHT",
      side: "RIGHT",
    });
    expect(plan.comments[0]!.body).toContain(
      `\`\`\`suggestion\n${suggestion.replacement}\n\`\`\``,
    );

    const differing = payload();
    const finding = differing.findings[0]!;
    finding.suggestion = { ...finding.suggestion!, startLine: 25, endLine: 26 };
    const differingPlan = planSubmission(differing, config(), { diff: fixtureDiff });
    expect(differingPlan.comments[0]).toMatchObject({
      line: 26,
      startLine: 25,
      startSide: "RIGHT",
      side: "RIGHT",
    });
    expect(differingPlan.comments[0]!.body).toContain("```suggestion");

    const singleLine = payload();
    const singleFinding = singleLine.findings[0]!;
    singleFinding.suggestion = { ...singleFinding.suggestion!, startLine: 24, endLine: 24 };
    const singlePlan = planSubmission(singleLine, config(), { diff: fixtureDiff });
    expect(singlePlan.comments[0]).toMatchObject({ line: 24, side: "RIGHT" });
    expect(singlePlan.comments[0]!.startLine).toBeUndefined();
    expect(singlePlan.comments[0]!.body).toContain("```suggestion");
  });

  it("uses a fence longer than backtick runs and preserves indentation and deletion blocks", () => {
    const backticks = payload();
    const replacement = "```\n  const marker = `tick`;\n  return marker;\n```";
    backticks.findings[0]!.suggestion = {
      ...backticks.findings[0]!.suggestion!,
      replacement,
    };
    const backtickPlan = planSubmission(backticks, config(), { diff: fixtureDiff });
    expect(backtickPlan.comments[0]!.body).toContain(
      `\`\`\`\`suggestion\n${replacement}\n\`\`\`\``,
    );

    const indented = payload();
    const indentedReplacement = "    if (retry) {\n      return wait();\n    }";
    indented.findings[0]!.suggestion = {
      ...indented.findings[0]!.suggestion!,
      replacement: indentedReplacement,
    };
    const indentedPlan = planSubmission(indented, config(), { diff: fixtureDiff });
    expect(indentedPlan.comments[0]!.body).toContain(
      `\`\`\`suggestion\n${indentedReplacement}\n\`\`\``,
    );

    const deletion = payload();
    deletion.findings[0]!.suggestion = {
      ...deletion.findings[0]!.suggestion!,
      startLine: 24,
      endLine: 25,
      replacement: "",
    };
    const deletionPlan = planSubmission(deletion, config(), { diff: fixtureDiff });
    expect(deletionPlan.comments[0]).toMatchObject({
      line: 25,
      startLine: 24,
      startSide: "RIGHT",
      side: "RIGHT",
    });
    expect(deletionPlan.comments[0]!.body).toContain("```suggestion\n```");
  });

  it("falls back to a non-committable block when a suggestion cannot be posted verbatim", () => {
    const invalidRange = payload();
    invalidRange.findings[0]!.suggestion = {
      ...invalidRange.findings[0]!.suggestion!,
      startLine: 900,
      endLine: 901,
    };
    const invalidPlan = planSubmission(invalidRange, config(), { diff: fixtureDiff });
    expect(invalidPlan.comments[0]).toMatchObject({
      line: 27,
      startLine: 24,
      side: "RIGHT",
    });
    expect(invalidPlan.comments[0]!.body).not.toContain("```suggestion");
    expect(invalidPlan.comments[0]!.body).toContain("**Suggested change**");
    expect(invalidPlan.comments[0]!.body).toContain(
      invalidRange.findings[0]!.suggestion!.replacement,
    );

    const markerText = "  const spoof = '<!-- assay-finding:fake -->';";
    const marker = payload();
    marker.findings[0]!.suggestion = {
      ...marker.findings[0]!.suggestion!,
      startLine: 25,
      endLine: 26,
      replacement: markerText,
    };
    const markerPlan = planSubmission(marker, config(), { diff: fixtureDiff });
    expect(markerPlan.comments[0]).toMatchObject({ line: 27, startLine: 24 });
    expect(markerPlan.comments[0]!.body).not.toContain("```suggestion");
    expect(markerPlan.comments[0]!.body).not.toContain("<!-- assay-finding:fake -->");
    expect(markerPlan.comments[0]!.body).toContain("&lt;!-- assay-finding:fake -->");

    const noContext = planSubmission(payload(), config());
    expect(noContext.comments[0]!.body).not.toContain("```suggestion");
    expect(noContext.comments[0]!.body).toContain("**Suggested change**");
  });

  it("never leaves a partial suggestion block in a truncated comment", () => {
    const source = payload();
    const finding = source.findings[0]!;
    finding.body = "x".repeat(20_000);
    finding.evidence = Array.from({ length: 16 }, (_, index) => ({
      kind: "code" as const,
      detail: `evidence-${index}-${"y".repeat(4_000)}`,
      path: "src/fetch.ts",
      line: 24,
    }));
    const plan = planSubmission(source, config(), { diff: fixtureDiff });
    const comment = plan.comments[0]!;
    expect(comment.body).toContain("[truncated]");
    expect(comment.body).toContain("<!-- assay-finding:");
    expect(comment.body).not.toContain("```suggestion");
    expect(comment.body).not.toContain("**Suggested change**");
    expect(comment.body).not.toContain("```");
    expect(comment.line).toBe(27);
    expect(comment.body.length).toBeLessThanOrEqual(60_000);

    const tight = payload();
    const tightFinding = tight.findings[0]!;
    tightFinding.body = "b".repeat(20_000);
    tightFinding.evidence = Array.from({ length: 9 }, (_, index) => ({
      kind: "code" as const,
      detail: `tight-${index}-${"n".repeat(4_000)}`,
      path: "src/fetch.ts",
      line: 24,
    }));
    tightFinding.suggestion = {
      ...tightFinding.suggestion!,
      replacement: "z".repeat(4_000),
    };
    const tightPlan = planSubmission(tight, config(), { diff: fixtureDiff });
    expect(tightPlan.comments[0]!.body).not.toContain("```suggestion");
    expect(tightPlan.comments[0]!.body).not.toContain("**Suggested change**");
    expect(tightPlan.comments[0]!.body).not.toContain("```");
    expect(tightPlan.comments[0]!.body).not.toContain("[truncated]");
    expect(tightPlan.comments[0]!.body).toContain("<!-- assay-finding:");
  });

  it("shows display options for findings, evidence, confidence and review details", () => {
    const source = payload();
    source.findings[0]!.criterion = "custom-check";
    source.summary.coverage.notes = [
      "context truncated: diff",
      "prefetch degraded: issues",
      "policy gate: comment",
    ];
    source.summary.coverage.finders = 2;

    const custom = planSubmission(
      source,
      config({
        submit: {
          display: {
            cost: true,
            models: true,
            pipeline: true,
            refuted: true,
            confidence: true,
            evidence: "open",
          },
        },
      }),
      undefined,
      {
        costUsd: 0.1234,
        modelsByStage: { find: { "anthropic/claude-opus": 2 }, verify: {}, summarize: {} },
        modelFallbacks: { verify: ["anthropic/claude-sonnet"], summarize: ["anthropic/claude-haiku"] },
      },
    );
    expect(custom.comments[0]!.body).toContain("**major** · custom check · Retry loop");
    expect(custom.comments[0]!.body).toContain("· confidence 86%");
    expect(custom.comments[0]!.body).toContain("**Evidence (1)**");
    expect(custom.comments[0]!.body).not.toContain("<summary>Evidence");
    expect(custom.body).toContain("<details><summary>Review details</summary>");
    expect(custom.body).toContain("- **Cost:** $0.1234");
    expect(custom.body).toContain(
      "- **Models:** find=anthropic/claude-opus, verify=anthropic/claude-sonnet, summarize=anthropic/claude-haiku",
    );
    expect(custom.body).toContain(
      "- **Pipeline:** 2 finders, 2 candidates, 1 confirmed, 0 low-confidence, 0 unverified, 1 refuted, 0 reconciliation duplicates",
    );
    expect(custom.body).toContain("**Refuted candidates (1):**");
    expect(custom.body).toContain("<details><summary>Show 1 title</summary>");
    expect(custom.body).toContain("  - No test covers cancelled retries · finder 2");
    expect(custom.body).not.toContain("Cancellation is exercised");
    expect(custom.body.indexOf("### Coverage")).toBeLessThan(
      custom.body.indexOf("<details><summary>Review details</summary>"),
    );

    const plain = planSubmission(source, config());
    expect(plain.body).not.toContain("Review details");
    expect(plain.body).not.toContain("Cost:");
    expect(plain.body).not.toContain("Refuted candidates");
    expect(plain.comments[0]!.body).not.toContain("confidence");
    expect(plain.comments[0]!.body).toContain("<details><summary>Evidence (1)</summary>");
    expect(plain.comments[0]!.body).toContain("<summary>Evidence (1)</summary>");
  });

  it("supports hiding categories and evidence and moving coverage notes to the summary", () => {
    const source = payload();
    source.summary.coverage.notes = [
      "context truncated: diff",
      "prefetch degraded: issues",
      "policy gate: comment",
    ];
    const hidden = planSubmission(
      source,
      config({
        submit: {
          display: { category: false, evidence: "hidden", coverageNotes: "summaryOnly" },
        },
      }),
    );
    expect(
      hidden.comments[0]!.body.startsWith(
        "**major** · Retry loop can exceed the configured deadline\n",
      ),
    ).toBe(true);
    expect(hidden.comments[0]!.body).not.toContain("Evidence");
    expect(hidden.comments[0]!.body).not.toContain("correctness");
    expect(hidden.body).not.toContain("### Coverage");
    expect(hidden.body).not.toContain("context truncated: diff");
    expect(hidden.body).not.toContain("prefetch degraded: issues");
    expect(source.summary.coverage.notes).toContain("context truncated: diff");
  });

  it("escapes untrusted HTML inside details blocks and truncates without leaving open tags", () => {
    const source = payload();
    const finding = source.findings[0]!;
    finding.title = "Loop </summary><b> escapes </details>";
    finding.body = "Body with </details> and <script>alert(1)</script>.";
    finding.evidence = [
      { kind: "code", detail: "Evidence </details> detail", path: "src/fetch.ts", line: 24 },
    ];
    source.verifications[0]!.reason = "Reason </summary> </details>";
    source.summary.overview = "Adds retry handling. Narrative tail that stays in the payload.";
    source.findings[1]!.title = "Refuted </details> title";
    const plan = planSubmission(
      source,
      config({ submit: { display: { refuted: true, pipeline: true } } }),
    );
    const comment = plan.comments[0]!.body;
    expect(comment).not.toContain("</summary><b>");
    expect(comment).not.toContain("<script>");
    expect(comment).not.toContain("Reason </summary>");
    expect(comment).not.toContain("Evidence </details>");
    expect(comment).toContain("&lt;/details&gt;");
    expect(plan.body.split("<details>").length).toBe(plan.body.split("</details>").length);
    expect(plan.body).not.toContain("Refuted </details> title");
    expect(plan.body).not.toContain("Narrative tail.");

    const abbreviation = payload();
    abbreviation.summary.overview = "Fixes retries, e.g. backoff timing. Another sentence.";
    expect(planSubmission(abbreviation, config()).body).toContain("Fixes retries, e.g. backoff timing.");

    const long = payload();
    long.findings[0]!.body = "y".repeat(70_000);
    long.findings[0]!.suggestion = null;
    const truncated = planSubmission(long, config()).comments[0]!.body;
    expect(truncated).toContain("[truncated]");
    expect(truncated).toContain("<!-- assay-finding:");
    const openDetails = (truncated.match(/<details>/g) ?? []).length;
    const closeDetails = (truncated.match(/<\/details>/g) ?? []).length;
    expect(closeDetails).toBeGreaterThanOrEqual(openDetails);

    const held = payload();
    held.findings[0]!.title = "Held </details> title";
    held.verifications[0]!.status = "low_confidence";
    held.verifications[0]!.confidence = 0.4;
    held.summary.verdict = "comment";
    held.summary.blockingFindingIds = [];
    const heldPlan = planSubmission(held, config({ submit: { display: { held: true } } }));
    expect(heldPlan.body).toContain("**Low-confidence candidates (1):**");
    expect(heldPlan.body).toContain("Held &lt;/details&gt; title");
    expect(heldPlan.body).not.toContain("**Unverified candidates");
    expect(heldPlan.body.split("<details>").length).toBe(
      heldPlan.body.split("</details>").length,
    );

    const emptyHeld = planSubmission(payload(), config({ submit: { display: { held: true } } }));
    expect(emptyHeld.body).not.toContain("**Low-confidence candidates");
    expect(emptyHeld.body).not.toContain("**Unverified candidates");
  });

  it("lists multiple held candidates with plural summaries and neutral unverified confidence", () => {
    const source = payload();
    source.verifications[0] = {
      ...source.verifications[0]!,
      status: "low_confidence",
      confidence: 0.42,
    };
    source.verifications[1] = {
      ...source.verifications[1]!,
      status: "low_confidence",
      confidence: 0.22,
    };
    delete source.findings[1]!.sources;
    const unknown = {
      ...structuredClone(source.findings[1]!),
      id: "F-bbbbbbbbbbbb",
      title: "Unverified candidate",
      sources: [{ finder: 1, findingId: "F-cccccccccccc" }],
    };
    source.findings.push(unknown);
    source.verifications.push({
      findingId: unknown.id,
      status: "unknown",
      confidence: 0.3,
      reason: "Verifier was uncertain.",
      evidence: [],
    });
    source.summary.verdict = "comment";
    source.summary.blockingFindingIds = [];
    const plan = planSubmission(source, config({ submit: { display: { held: true } } }));
    expect(plan.body).toContain("**Low-confidence candidates (2):**");
    expect(plan.body).toContain("<details><summary>Show 2 titles</summary>");
    expect(plan.body).toContain(
      "  - Retry loop can exceed the configured deadline · finder 1 · verified 42%",
    );
    expect(plan.body).toContain(
      "  - No test covers cancelled retries · verified 22%",
    );
    expect(plan.body).toContain("**Unverified candidates (1):**");
    expect(plan.body).toContain("  - Unverified candidate · finder 1 · confidence 30%");
    expect(plan.body).not.toContain("verified 30%");
  });

  it("shows blocking counts and excludes deduplicated candidates from pipeline unverified", () => {
    const source = payload();
    const confirmed = source.findings[0]!;
    const minor = structuredClone(confirmed);
    minor.id = "F-cccccccccccc";
    minor.severity = "minor";
    minor.title = "Minor follow-up";
    source.findings.push(minor);
    source.verifications.push({
      findingId: minor.id,
      status: "confirmed",
      reason: "confirmed",
      evidence: [],
    });
    source.reconciliation = {
      outcomes: [
        {
          threadIndex: 0,
          findingId: "F-dddddddddddd",
          status: "duplicate",
          action: "keep",
          reason: "same as prior thread",
        },
      ],
    };
    source.findings.push({ ...structuredClone(minor), id: "F-dddddddddddd", title: "Duplicate" });
    source.verifications.push({
      findingId: "F-dddddddddddd",
      status: "unknown",
      reason: "duplicate",
      evidence: [],
    });
    const plan = planSubmission(source, config({ submit: { display: { pipeline: true } } }));
    expect(plan.body).toContain("2 findings: 1 major, 1 minor (1 blocking)");
    expect(plan.body).toContain(
      "- **Pipeline:** 2 finders, 4 candidates, 2 confirmed, 0 low-confidence, 0 unverified, 1 refuted, 1 reconciliation duplicate",
    );
    expect(plan.body).not.toContain("could not be verified");
    const heldPlan = planSubmission(
      source,
      config({ submit: { display: { pipeline: true, held: true } } }),
    );
    expect(heldPlan.body).not.toContain("**Unverified candidates");

    source.verifications[source.verifications.length - 1] = {
      ...source.verifications[source.verifications.length - 1]!,
      status: "low_confidence",
      confidence: 0.2,
    };
    const duplicateLow = planSubmission(
      source,
      config({ submit: { display: { pipeline: true, held: true } } }),
    );
    expect(duplicateLow.body).not.toContain("had low-confidence confirmation");
    expect(duplicateLow.body).not.toContain("**Low-confidence candidates");
    expect(duplicateLow.body).toContain(
      "2 confirmed, 0 low-confidence, 0 unverified, 1 refuted, 1 reconciliation duplicate",
    );
    source.verifications[source.verifications.length - 1] = {
      ...source.verifications[source.verifications.length - 1]!,
      status: "unknown",
    };

    source.findings[source.findings.length - 1]!.sources = [
      { finder: 1, findingId: "F-dddddddddddd" },
      { finder: 2, findingId: "F-eeeeeeeeeeee" },
    ];
    const mergedDuplicate = planSubmission(
      source,
      config({ submit: { display: { pipeline: true } } }),
    );
    expect(mergedDuplicate.body).toContain(
      "- **Pipeline:** 2 finders, 5 candidates → 4 after dedupe (1 merged), 2 confirmed, 0 low-confidence, 0 unverified, 1 refuted, 1 reconciliation duplicate",
    );
  });

  it("separates low-confidence and unverified counts and lists held-back candidates", () => {
    const source = payload();
    source.verifications[0] = {
      ...source.verifications[0]!,
      status: "low_confidence",
      reason: "Low confidence confirmation (0.42 below 0.50): supported.",
      confidence: 0.42,
    };
    source.findings[1]!.title = "Refuted candidate";
    const unknown = structuredClone(source.findings[1]!);
    unknown.id = "F-bbbbbbbbbbbb";
    unknown.title = "Unverified candidate";
    source.findings.push(unknown);
    source.verifications.push({
      findingId: unknown.id,
      status: "unknown",
      reason: "Verifier failed.",
      evidence: [],
    });
    source.summary.verdict = "comment";
    source.summary.blockingFindingIds = [];

    const settings = config({
      submit: { display: { pipeline: true, refuted: true, held: true } },
    });
    const plan = planSubmission(source, settings);
    expect(plan.body).toContain(
      "1 candidate finding had low-confidence confirmation and was not published.",
    );
    expect(plan.body).toContain(
      "1 candidate finding could not be verified and was not published.",
    );
    expect(plan.body).toContain(
      "- **Pipeline:** 2 finders, 3 candidates, 0 confirmed, 1 low-confidence, 1 unverified, 1 refuted, 0 reconciliation duplicates",
    );
    expect(plan.body).toContain("**Refuted candidates (1):**");
    expect(plan.body).toContain("  - Refuted candidate · finder 2");
    expect(plan.body).toContain("**Low-confidence candidates (1):**");
    expect(plan.body).toContain(
      "  - Retry loop can exceed the configured deadline · finder 1 · verified 42%",
    );
    expect(plan.body).toContain("**Unverified candidates (1):**");
    expect(plan.body).toContain("  - Unverified candidate · finder 2");
    expect(plan.body).not.toContain("Low confidence confirmation (0.42");
    expect(plan.body.split("<details>").length).toBe(plan.body.split("</details>").length);

    const defaultPlan = planSubmission(
      source,
      config({ submit: { display: { pipeline: true, refuted: true } } }),
    );
    expect(defaultPlan.body).toContain(
      "- **Pipeline:** 2 finders, 3 candidates, 0 confirmed, 1 low-confidence, 1 unverified, 1 refuted, 0 reconciliation duplicates",
    );
    expect(defaultPlan.body).not.toContain("**Low-confidence candidates");
    expect(defaultPlan.body).not.toContain("**Unverified candidates");
  });

  it("shows merged sources and agreement in review details and findings", () => {
    const source = payload();
    const anchored = source.findings[0]!;
    anchored.sources = [
      { finder: 1, findingId: anchored.id },
      { finder: 2, findingId: "F-aaaaaaaaaaaa" },
    ];
    const plan = planSubmission(
      source,
      config({ submit: { display: { pipeline: true, refuted: true } } }),
    );
    expect(plan.comments[0]!.body).toContain("· raised by 2 of 2 finders");
    expect(plan.body).toContain(
      "- **Pipeline:** 2 finders, 3 candidates → 2 after dedupe (1 merged), 1 confirmed, 0 low-confidence, 0 unverified, 1 refuted, 0 reconciliation duplicates",
    );
    expect(plan.body).toContain("  - No test covers cancelled retries · finder 2");

    const unanchored = payload();
    unanchored.findings[1]!.sources = [
      { finder: 1, findingId: unanchored.findings[1]!.id },
      { finder: 2, findingId: "F-bbbbbbbbbbbb" },
    ];
    unanchored.verifications[1]!.status = "confirmed";
    const unanchoredPlan = planSubmission(unanchored, config());
    expect(unanchoredPlan.body).toContain(
      "- **minor** · tests · No test covers cancelled retries — unanchored · confirmed · raised by 2 of 2 finders",
    );

    const legacy = payload();
    for (const finding of legacy.findings) delete finding.sources;
    const legacyPlan = planSubmission(
      legacy,
      config({ submit: { display: { pipeline: true, refuted: true } } }),
    );
    expect(legacyPlan.body).toContain(
      "- **Pipeline:** 2 finders, 2 candidates, 1 confirmed, 0 low-confidence, 0 unverified, 1 refuted, 0 reconciliation duplicates",
    );
    expect(legacyPlan.body).toContain("  - No test covers cancelled retries\n");
    expect(legacyPlan.body).not.toContain("· finder ");
  });

  it("omits inline comments when disabled and only posts confirmed anchored findings", () => {
    const settings = config({ submit: { inlineComments: false } });
    expect(planSubmission(payload(), settings).comments).toEqual([]);

    const source = payload();
    source.verifications = source.verifications.map((entry) => ({
      ...entry,
      status: "unknown" as const,
    }));
    const withComments = planSubmission(payload(), config());
    expect(withComments.comments).toHaveLength(1);
    expect(
      planSubmission(source, config()).comments,
    ).toEqual([]);
  });
});

describe("submitReview", () => {
  it("submits one review, reconciles threads, labels and reviewers", async () => {
    const activeId = payload().findings[0]!.id;
    const api = makeApi({
      reviews: [
        {
          id: 1,
          state: "APPROVED",
          body: "old\n<!-- assay-review:old -->",
          html_url: "https://github.com/o/r/pull/7#pullrequestreview-1",
        },
        {
          id: 2,
          state: "COMMENTED",
          body: "human review",
          html_url: "https://github.com/o/r/pull/7#pullrequestreview-2",
        },
      ],
      threads: [
        {
          id: "T-stale",
          isResolved: false,
          comments: { nodes: [{ body: "old\n<!-- assay-finding:F-111111111111 -->" }] },
        },
        {
          id: "T-active",
          isResolved: false,
          comments: { nodes: [{ body: `active\n<!-- assay-finding:${activeId} -->` }] },
        },
        {
          id: "T-human",
          isResolved: false,
          comments: { nodes: [{ body: "human thread" }] },
        },
      ],
    });
    const settings = config({
      submit: { labels: ["reviewed"], reviewers: ["bob"], teams: ["reviewers"] },
    });

    const result = await submitReview({
      payload: payload(),
      config: settings,
      repository: "o/r",
      number: 7,
      env: { GH_TOKEN: token },
      fetch: api.fetch,
    });

    expect(result).toMatchObject({
      created: true,
      event: "REQUEST_CHANGES",
      inlineComments: 1,
      dismissedReviewIds: [1],
      resolvedThreadIds: ["T-stale"],
      labelsApplied: ["reviewed"],
      requestedReviewers: { reviewers: ["bob"], teams: ["reviewers"] },
    });
    const plan = planSubmission(payload(), settings);
    expect(api.state.posts).toHaveLength(1);
    expect(api.state.posts[0]).toMatchObject({
      event: "REQUEST_CHANGES",
      commit_id: payload().pr.headSha,
      body: plan.body,
    });
    expect(api.state.posts[0]!.comments).toHaveLength(1);
    expect(api.state.dismissals).toEqual([1]);
    expect(api.state.labelCalls).toEqual([{ labels: ["reviewed"] }]);
    expect(api.auth.every((header) => header === `Bearer ${token}`)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(token);

    const replay = await submitReview({
      payload: payload(),
      config: settings,
      repository: "o/r",
      number: 7,
      env: { GH_TOKEN: token },
      fetch: api.fetch,
    });
    expect(replay.created).toBe(false);
    expect(replay.reviewId).toBe(result.reviewId);
    expect(api.state.posts).toHaveLength(1);
  });

  it("submits committable suggestions on the suggestion range", async () => {
    const api = makeApi();
    const source = payload();
    source.findings[0]!.suggestion = {
      ...source.findings[0]!.suggestion!,
      startLine: 25,
      endLine: 26,
    };
    await submitReview({
      payload: source,
      config: config({ submit: { labels: [], reviewers: [], teams: [], resolveThreads: false } }),
      repository: "o/r",
      number: 7,
      context: { diff: fixtureDiff } as never,
      env: { GH_TOKEN: token },
      fetch: api.fetch,
    });
    const posted = api.state.posts[0]!.comments[0] as Record<string, unknown>;
    expect(posted).toMatchObject({
      path: "src/fetch.ts",
      line: 26,
      side: "RIGHT",
      start_line: 25,
      start_side: "RIGHT",
    });
    expect(String(posted.body)).toContain("```suggestion");
  });

  it("skips duplicate inline comments and posts resolved thread replies idempotently", async () => {
    const source = payload();
    const anchoredId = source.findings[0]!.id;
    source.reconciliation = {
      outcomes: [
        {
          threadIndex: 0,
          findingId: anchoredId,
          path: "src/fetch.ts",
          line: 27,
          status: "unresolved",
          action: "reply",
          reason: "author replied but new evidence exists",
          reply: "Still reproducible with new evidence: failing timeout input.",
        },
        {
          threadIndex: 1,
          findingId: null,
          path: "src/fetch.ts",
          line: 24,
          status: "fixed",
          action: "reply_resolve",
          reason: "no matching finding",
          reply: "Resolved: no matching finding was reproduced in the latest review.",
        },
      ],
    };
    const settings = config({
      submit: { labels: [], reviewers: [], teams: [], resolveThreads: false },
    });
    const plan = planSubmission(source, settings);
    expect(plan.comments).toEqual([]);
    expect(plan.replies).toHaveLength(2);
    expect(plan.replies[0]!.body).toContain("Still reproducible");
    expect(plan.replies[0]!.body).toContain("assay-reply:");

    const api = makeApi();
    const priorThreads = [
      { commentId: 55, path: "src/fetch.ts", line: 24, comments: [{ author: "bot", body: "old" }] },
      { commentId: 56, path: "src/fetch.ts", line: 24, comments: [{ author: "bot", body: "old" }] },
    ];
    const first = await submitReview({
      payload: source,
      config: settings,
      repository: "o/r",
      number: 7,
      context: { ...structuredClone({ pr: source.pr, files: [], filesSkipped: 0, diff: "", commits: [], truncations: [], source: "fixture" }), priorThreads } as never,
      env: { GH_TOKEN: token },
      fetch: api.fetch,
    });
    expect(first.replies).toEqual([
      { threadIndex: 0, commentId: 55, status: "created" },
      { threadIndex: 1, commentId: 56, status: "created" },
    ]);
    expect(api.state.replyCalls.map((call) => call.commentId)).toEqual([55, 56]);

    const replay = await submitReview({
      payload: source,
      config: settings,
      repository: "o/r",
      number: 7,
      context: { ...structuredClone({ pr: source.pr, files: [], filesSkipped: 0, diff: "", commits: [], truncations: [], source: "fixture" }), priorThreads } as never,
      env: { GH_TOKEN: token },
      fetch: api.fetch,
    });
    expect(replay.replies.map((entry) => entry.status)).toEqual(["existing", "existing"]);
    expect(api.state.replyCalls).toHaveLength(2);
  });

  it("skips replies when the prior thread has no root comment id", async () => {
    const source = payload();
    source.reconciliation = {
      outcomes: [
        {
          threadIndex: 0,
          findingId: null,
          status: "fixed",
          action: "reply_resolve",
          reason: "no matching finding",
          reply: "Resolved: no matching finding.",
        },
      ],
    };
    const api = makeApi();
    const result = await submitReview({
      payload: source,
      config: config({ submit: { labels: [], reviewers: [], teams: [], resolveThreads: false } }),
      repository: "o/r",
      number: 7,
      context: {
        ...structuredClone({ pr: source.pr, files: [], filesSkipped: 0, diff: "", commits: [], truncations: [], source: "fixture" }),
        priorThreads: [{ path: "src/fetch.ts", comments: [{ author: "bot", body: "old" }] }],
      } as never,
      env: { GH_TOKEN: token },
      fetch: api.fetch,
    });
    expect(result.replies).toEqual([
      { threadIndex: 0, commentId: null, status: "skipped" },
    ]);
    expect(api.state.replyCalls).toEqual([]);
  });

  it("does not duplicate a review when a retry follows a lost response", async () => {
    const api = makeApi();
    api.state.nextFail = "review-after-store";
    const settings = config({ submit: { labels: [], reviewers: [], teams: [], resolveThreads: false } });

    await expect(
      submitReview({
        payload: payload(),
        config: settings,
        repository: "o/r",
        number: 7,
        env: { GH_TOKEN: token },
        fetch: api.fetch,
      }),
    ).rejects.toMatchObject({ code: "SUBMISSION_FAILED" });
    expect(api.state.posts).toHaveLength(1);

    api.state.nextFail = "none";
    const retry = await submitReview({
      payload: payload(),
      config: settings,
      repository: "o/r",
      number: 7,
      env: { GH_TOKEN: token },
      fetch: api.fetch,
    });
    expect(retry.created).toBe(false);
    expect(api.state.posts).toHaveLength(1);
  });

  it("fails clearly on missing token and missing write permission", async () => {
    await expect(
      submitReview({
        payload: payload(),
        config: config(),
        repository: "o/r",
        number: 7,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      message: expect.stringContaining("GH_TOKEN"),
    });

    const denied = makeApi();
    denied.state.nextFail = "review-403";
    await expect(
      submitReview({
        payload: payload(),
        config: config({ submit: { resolveThreads: false } }),
        repository: "o/r",
        number: 7,
        env: { GH_TOKEN: token },
        fetch: denied.fetch,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      message: expect.stringContaining("pull-requests: write"),
    });
  });

  it("maps label and GraphQL permission failures to PERMISSION_DENIED", async () => {
    const labelsDenied = makeApi();
    labelsDenied.state.nextFail = "labels-403";
    await expect(
      submitReview({
        payload: payload(),
        config: config({ submit: { labels: ["x"], resolveThreads: false } }),
        repository: "o/r",
        number: 7,
        env: { GH_TOKEN: token },
        fetch: labelsDenied.fetch,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      message: expect.stringContaining("issues: write"),
    });

    const graphqlDenied = makeApi();
    graphqlDenied.state.nextFail = "graphql";
    await expect(
      submitReview({
        payload: payload(),
        config: config(),
        repository: "o/r",
        number: 7,
        env: { GH_TOKEN: token },
        fetch: graphqlDenied.fetch,
      }),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
  });

  it("replaces requested reviewers only when explicitly configured", async () => {
    const api = makeApi({
      requested: {
        users: [{ login: "alice" }, { login: "bob" }],
        teams: [{ slug: "old-team" }],
      },
    });
    const result = await submitReview({
      payload: payload(),
      config: config({
        submit: {
          reviewers: ["bob"],
          teams: ["reviewers"],
          replaceRequestedReviewers: true,
          resolveThreads: false,
        },
      }),
      repository: "o/r",
      number: 7,
      env: { GH_TOKEN: token },
      fetch: api.fetch,
    });
    expect(result.removedReviewers).toEqual({ reviewers: ["alice"], teams: ["old-team"] });
    expect(api.state.reviewerCalls).toEqual([
      { method: "DELETE", body: { reviewers: ["alice"], team_reviewers: ["old-team"] } },
      { method: "POST", body: { reviewers: ["bob"], team_reviewers: ["reviewers"] } },
    ]);
  });
});
