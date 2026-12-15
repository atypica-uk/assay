import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assayConfigSchema } from "../src/config/config.js";
import { AssayError } from "../src/errors.js";
import { GitHubClient } from "../src/github/client.js";
import { prefetchGitHubContext, resolveGitHubTarget } from "../src/github/prefetch.js";

const sha = (char: string): string => char.repeat(40);
const token = "ghp_test_token";
let root: string | undefined;

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function temp(): string {
  mkdirSync((root = mkdtempSync(path.join(tmpdir(), "assay-github-"))), { recursive: true });
  return root;
}

interface Route {
  path: string | RegExp;
  search?: RegExp;
  accept?: RegExp;
  status?: number;
  body?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

function response(route: Route): Response {
  const body = route.text ?? JSON.stringify(route.body ?? { message: "not found" });
  return new Response(body, {
    status: route.status ?? 200,
    headers: { "content-type": "application/json", ...route.headers },
  });
}

function makeFetch(routes: Route[]): {
  fetch: typeof fetch;
  calls: Array<{ path: string; search: string; accept: string; authorization: string }>;
} {
  const calls: Array<{ path: string; search: string; accept: string; authorization: string }> = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof URL ? input.toString() : String(input));
    const headers = new Headers(init?.headers);
    const accept = headers.get("accept") ?? "";
    const authorization = headers.get("authorization") ?? "";
    calls.push({ path: url.pathname, search: url.search, accept, authorization });
    const route = routes.find(
      (entry) =>
        (typeof entry.path === "string"
          ? entry.path === url.pathname
          : entry.path.test(url.pathname)) &&
        (entry.search === undefined || entry.search.test(url.search)) &&
        (entry.accept === undefined || entry.accept.test(accept)),
    );
    return response(route ?? { path: url.pathname, status: 404 });
  };
  return { fetch: fetchImpl as typeof fetch, calls };
}

function routes(overrides: Route[] = []): Route[] {
  const issue = {
    number: 5,
    title: "Related issue",
    state: "open",
    user: { login: "bob" },
    body: "Issue body",
    html_url: "https://github.com/o/r/issues/5",
  };
  const comments = [
    { user: { login: "alice" }, body: "Issue comment", created_at: "2026-01-01T00:00:00Z" },
  ];
  const files = [
    {
      filename: "src/a.ts",
      status: "modified",
      additions: 5,
      deletions: 1,
      changes: 6,
    },
    {
      filename: ".env",
      status: "added",
      additions: 1,
      deletions: 0,
      changes: 1,
    },
    {
      filename: ".github/workflows/ci.yml",
      status: "modified",
      additions: 2,
      deletions: 0,
      changes: 2,
    },
    {
      filename: "new-name.ts",
      previous_filename: "old-name.ts",
      status: "renamed",
      additions: 0,
      deletions: 0,
    },
  ];
  const pr = {
    number: 7,
    title: "Improve fetch",
    body: "Closes #5\n\nThis changes fetch.",
    user: { login: "alice" },
    base: { sha: sha("a"), ref: "main" },
    head: { sha: sha("b"), ref: "feature" },
    draft: false,
    labels: [{ name: "bug" }],
    html_url: "https://github.com/o/r/pull/7",
    mergeable: true,
    mergeable_state: "clean",
    additions: 8,
    deletions: 1,
    changed_files: 4,
  };
  return [
    ...overrides,
    { path: "/repos/o/r/pulls/7", accept: /diff/, text: "diff --git a/src/a.ts b/src/a.ts\n" },
    { path: "/repos/o/r/pulls/7", body: pr },
    { path: "/repos/o/r/pulls/7/files", body: files },
    {
      path: "/repos/o/r/pulls/7/commits",
      body: [
        {
          sha: sha("c"),
          commit: {
            message: "Add retry",
            author: { name: "alice", date: "2026-01-01T10:00:00Z" },
          },
        },
      ],
    },
    { path: "/repos/o/r/issues/5", body: issue },
    { path: "/repos/o/r/issues/5/comments", body: comments },
    { path: "/repos/o/r/contents/.github/assay.md", text: "Policy text" },
    { path: "/repos/o/r/contents/.github/pull_request_template.md", text: "Template text" },
    {
      path: "/repos/o/r/pulls/7/reviews",
      body: [
        {
          user: { login: "review-bot[bot]", type: "Bot" },
          state: "COMMENTED",
          body: "Earlier bot review",
          submitted_at: "2026-01-01T11:00:00Z",
        },
      ],
    },
    {
      path: "/repos/o/r/pulls/7/comments",
      body: [
        {
          id: 100,
          user: { login: "review-bot[bot]", type: "Bot" },
          body: "Root comment",
          path: "src/a.ts",
          line: 3,
          created_at: "2026-01-01T11:01:00Z",
        },
        {
          id: 101,
          in_reply_to_id: 100,
          user: { login: "alice" },
          body: "Author reply",
          path: "src/a.ts",
          line: 3,
          created_at: "2026-01-01T11:02:00Z",
        },
      ],
    },
  ];
}

function config(overrides: Record<string, unknown> = {}) {
  return assayConfigSchema.parse({
    version: 1,
    model: { provider: "test", model: "test-model" },
    github: { apiUrl: "https://api.github.test", tokenEnv: "GH_TOKEN" },
    review: { policyFiles: [".github/assay.md"] },
    ...overrides,
  });
}

async function prefetch(
  routeList: Route[] = routes(),
  settings = config(),
  env: NodeJS.ProcessEnv = { GH_TOKEN: token },
) {
  const stub = makeFetch(routeList);
  const context = await prefetchGitHubContext({
    config: settings,
    repository: "o/r",
    number: 7,
    env,
    fetch: stub.fetch,
  });
  return { context, calls: stub.calls };
}

describe("github prefetch", () => {
  it("fetches bounded PR context and optional metadata", async () => {
    const { context, calls } = await prefetch();

    expect(context.source).toBe("github");
    expect(context.pr).toMatchObject({
      number: 7,
      title: "Improve fetch",
      author: "alice",
      baseRef: "main",
      headRef: "feature",
      mergeable: true,
      mergeableState: "clean",
      changedFiles: 4,
    });
    expect(context.files).toHaveLength(4);
    expect(context.files[3]!.previousPath).toBe("old-name.ts");
    expect(context.diff).toContain("diff --git");
    expect(context.commits).toHaveLength(1);
    expect(context.linkedIssues).toEqual([
      expect.objectContaining({ number: 5, state: "open", comments: [expect.objectContaining({ author: "alice" })] }),
    ]);
    expect(context.policyFiles).toEqual([
      expect.objectContaining({ path: ".github/assay.md", content: "Policy text" }),
    ]);
    expect(context.template).toEqual(
      expect.objectContaining({ path: ".github/pull_request_template.md", content: "Template text" }),
    );
    expect(context.priorReviews).toEqual([
      expect.objectContaining({ author: "review-bot[bot]", isBot: true }),
    ]);
    expect(context.priorThreads).toEqual([
      expect.objectContaining({
        path: "src/a.ts",
        line: 3,
        comments: [
          expect.objectContaining({ author: "review-bot[bot]", isBot: true }),
          expect.objectContaining({ author: "alice", body: "Author reply" }),
        ],
      }),
    ]);
    expect(context.sensitiveFiles).toEqual(
      expect.arrayContaining([
        { path: ".env", reason: "environment file" },
        { path: ".github/workflows/ci.yml", reason: "CI workflow" },
      ]),
    );
    expect(context.truncations).toEqual([]);
    expect(JSON.stringify(context)).not.toContain(token);
    expect(calls.every((call) => call.authorization === `Bearer ${token}`)).toBe(true);
  });

  it("truncates files and diff to configured limits", async () => {
    const { context } = await prefetch(
      routes(),
      config({ limits: { maxFiles: 2, maxDiffBytes: 10 } }),
    );
    expect(context.files).toHaveLength(2);
    expect(context.filesSkipped).toBe(2);
    expect(context.diff).toBe("diff --git");
    expect(context.truncations).toEqual(["files:2", "diff"]);
    expect(context.files.map((file) => file.path)).not.toContain(
      ".github/workflows/ci.yml",
    );
  });

  it("degrades optional reads without failing the review", async () => {
    const withFailures = routes([
      { path: "/repos/o/r/pulls/7/commits", status: 500, body: { message: "boom" } },
      { path: "/repos/o/r/issues/5", status: 403, body: { message: "denied" } },
      { path: "/repos/o/r/contents/.github/assay.md", status: 403, body: { message: "denied" } },
      { path: "/repos/o/r/contents/.github/pull_request_template.md", status: 404 },
      { path: "/repos/o/r/pulls/7/reviews", status: 500, body: { message: "boom" } },
      { path: "/repos/o/r/pulls/7/comments", status: 500, body: { message: "boom" } },
    ]);
    const { context } = await prefetch(withFailures);

    expect(context.source).toBe("github");
    expect(context.files).toHaveLength(4);
    expect(context.commits).toEqual([]);
    expect(context.linkedIssues).toEqual([]);
    expect(context.policyFiles).toEqual([]);
    expect(context.template).toBeUndefined();
    expect(context.priorReviews).toEqual([]);
    expect(context.priorThreads).toEqual([]);
    expect(context.degraded?.length).toBeGreaterThanOrEqual(5);
    expect(context.degraded?.join(" ")).toContain("commits");
    expect(context.degraded?.join(" ")).not.toContain(token);
  });

  it("fails clearly when the required PR read is denied", async () => {
    await expect(
      prefetch(routes([
        { path: "/repos/o/r/pulls/7", status: 403, body: { message: "denied" } },
      ])),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      message: expect.stringContaining("contents: read"),
    });

    await expect(prefetch(routes(), config(), {})).rejects.toMatchObject({
      code: "CONTEXT_INVALID",
      message: expect.stringContaining("GH_TOKEN"),
    });
  });

  it("fails clearly on rate limits, malformed required responses and oversized bodies", async () => {
    const rateLimited = await prefetch(
      routes([
        {
          path: "/repos/o/r/pulls/7",
          accept: /json/,
          status: 403,
          headers: { "x-ratelimit-remaining": "0" },
          body: { message: "rate limited" },
        },
      ]),
    ).catch((error: unknown) => error);
    expect(rateLimited).toBeInstanceOf(AssayError);
    expect((rateLimited as AssayError).code).toBe("PERMISSION_DENIED");
    expect((rateLimited as AssayError).message).toContain("rate limited");

    const malformed = await prefetch(
      routes([
        {
          path: "/repos/o/r/pulls/7",
          accept: /json/,
          text: "<html>not json</html>",
        },
      ]),
    ).catch((error: unknown) => error);
    expect(malformed).toBeInstanceOf(AssayError);
    expect((malformed as AssayError).code).toBe("CONTEXT_INVALID");
    expect((malformed as AssayError).message).toContain("malformed JSON");

    const optionalMalformed = await prefetch(
      routes([
        {
          path: "/repos/o/r/pulls/7/commits",
          text: "not json",
        },
      ]),
    );
    expect(optionalMalformed.context.commits).toEqual([]);
    expect(optionalMalformed.context.degraded?.join(" ")).toContain("commits");

    const oversized = new GitHubClient({
      baseUrl: "https://api.github.test",
      token: "ghp_test",
      fetch: async () => new Response("0123456789", { status: 200 }),
    });
    await expect(
      oversized.request("/repos/o/r", { maxBytes: 5 }),
    ).rejects.toThrow(/exceeded 5 bytes/);
  });

  it("bounds request timeouts and fails closed on network errors", async () => {
    const hanging: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("request aborted"));
        });
      });
    const client = new GitHubClient({
      baseUrl: "https://api.github.test",
      token: "ghp_test",
      fetch: hanging,
      timeoutMs: 5,
    });
    await expect(client.request("/repos/o/r", { maxBytes: 100 })).rejects.toThrow(
      /network error/,
    );
  });

  it("aborts an in-flight prefetch with REVIEW_ABORTED", async () => {
    const controller = new AbortController();
    const hanging: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason);
          return;
        }
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const pending = prefetchGitHubContext({
      config: config(),
      repository: "o/r",
      number: 7,
      env: { GH_TOKEN: token },
      fetch: hanging,
      signal: controller.signal,
    });
    controller.abort("SIGINT");
    await expect(pending).rejects.toMatchObject({ code: "REVIEW_ABORTED" });
  });

  it("does not swallow aborts during optional prefetch reads", async () => {
    const optionalPaths = [
      "/repos/o/r/pulls/7/commits",
      "/repos/o/r/contents/.github/pull_request_template.md",
    ];
    for (const optionalPath of optionalPaths) {
      const controller = new AbortController();
      const base = makeFetch(routes());
      const hangingOptional: typeof fetch = (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === optionalPath) {
          controller.abort("SIGINT");
          return new Promise((_resolve, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) {
              reject(signal.reason);
              return;
            }
            signal?.addEventListener("abort", () => reject(signal?.reason));
          });
        }
        return base.fetch(input, init);
      };
      await expect(
        prefetchGitHubContext({
          config: config(),
          repository: "o/r",
          number: 7,
          env: { GH_TOKEN: token },
          fetch: hangingOptional,
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ code: "REVIEW_ABORTED" });
    }
  });

  it("reads the configured policy file from the base ref only", async () => {
    const policyPath = "/repos/o/r/contents/.github/assay-policy.json";
    const basePolicy = JSON.stringify({ version: 1, gate: { comment: { always: true } } });
    const { context: loaded, calls } = await prefetch(
      routes([
        {
          path: policyPath,
          search: /[?&]ref=main(?:&|$)/,
          text: basePolicy,
        },
        {
          path: policyPath,
          search: /[?&]ref=feature(?:&|$)/,
          text: JSON.stringify({
            version: 1,
            gate: { requestChanges: { always: true } },
          }),
        },
      ]),
      config({ review: { policyFile: ".github/assay-policy.json" } }),
    );
    expect(loaded.policyFiles).toEqual([
      expect.objectContaining({
        path: ".github/assay-policy.json",
        content: basePolicy,
      }),
    ]);
    const policyCalls = calls.filter((call) => call.path === policyPath);
    expect(policyCalls).toHaveLength(1);
    expect(policyCalls[0]!.search).toContain("ref=main");
    expect(policyCalls.some((call) => call.search.includes("ref=feature"))).toBe(false);
  });

  it("resolves explicit and event targets", () => {
    expect(
      resolveGitHubTarget({ repository: "o/r", number: 7, env: {} }),
    ).toEqual({ repository: "o/r", number: 7 });

    const dir = temp();
    const event = path.join(dir, "event.json");
    writeFileSync(
      event,
      JSON.stringify({
        repository: { full_name: "o/r" },
        pull_request: {
          number: 9,
          title: "Fix",
          user: { login: "alice" },
          head: { sha: sha("b"), ref: "f", repo: { full_name: "o/r" } },
          base: { sha: sha("a"), ref: "main", repo: { full_name: "o/r" } },
        },
      }),
    );
    expect(resolveGitHubTarget({ event, env: {} })).toEqual({ repository: "o/r", number: 9 });
    expect(() => resolveGitHubTarget({ event, env: {}, repository: "../x" })).toThrow(AssayError);
    expect(() => resolveGitHubTarget({ env: {} })).toThrow(AssayError);
  });
});
