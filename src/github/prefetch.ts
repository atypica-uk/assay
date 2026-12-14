import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AssayConfig } from "../config/config.js";
import {
  changedFileSchema,
  commitSummarySchema,
  fetchedFileSchema,
  linkedIssueSchema,
  priorReviewSchema,
  priorReviewThreadSchema,
  pullRequestMetaSchema,
  sensitiveFileSchema,
  type ChangedFile,
  type CommitSummary,
  type FetchedFile,
  type LinkedIssue,
  type PriorReview,
  type PriorReviewThread,
  type ReviewContext,
  type SensitiveFile,
} from "../context/context.js";
import { AssayError } from "../errors.js";
import { GitHubApiError, GitHubClient } from "./client.js";

const PAGE_SIZE = 100;
const MAX_FILE_PAGES = 50;
const MAX_COMMITS = 100;
const MAX_LINKED_ISSUES = 10;
const MAX_LINKED_COMMENTS = 20;
const MAX_PRIOR_REVIEWS = 50;
const MAX_PRIOR_THREADS = 30;
const MAX_THREAD_COMMENTS = 10;
const MAX_JSON_BYTES = 16_000_000;
const MAX_FILE_BYTES = 64_000;
const MAX_BODY_CHARS = 20_000;
const MAX_ISSUE_BODY_CHARS = 10_000;
const MAX_COMMENT_CHARS = 4_000;
const MAX_REVIEW_BODY_CHARS = 20_000;
const MAX_DEGRADED = 20;

const TEMPLATE_CANDIDATES = [
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE/pull_request_template.md",
] as const;

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function validRepository(value: string): boolean {
  if (!repositoryPattern.test(value)) return false;
  const [owner, name] = value.split("/");
  return (
    owner !== undefined &&
    name !== undefined &&
    owner !== "." &&
    owner !== ".." &&
    name !== "." &&
    name !== ".."
  );
}

const shaPattern = /^[0-9a-f]{40}$/;

const apiPullRequest = z.looseObject({
  number: z.number().int().positive(),
  title: z.string().min(1),
  body: z.string().nullable().optional(),
  user: z.looseObject({ login: z.string().min(1) }),
  base: z.looseObject({ sha: z.string().regex(shaPattern), ref: z.string().min(1) }),
  head: z.looseObject({
    sha: z.string().regex(shaPattern),
    ref: z.string().min(1),
  }),
  draft: z.boolean().optional(),
  labels: z.array(z.looseObject({ name: z.string().min(1) })).optional(),
  html_url: z.url().optional(),
  mergeable: z.boolean().nullable().optional(),
  mergeable_state: z.string().nullable().optional(),
  additions: z.number().int().min(0).nullable().optional(),
  deletions: z.number().int().min(0).nullable().optional(),
  changed_files: z.number().int().min(0).nullable().optional(),
});

const apiFile = z.looseObject({
  filename: z.string().min(1),
  previous_filename: z.string().min(1).nullable().optional(),
  status: z.string().min(1),
  additions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  changes: z.number().int().min(0).nullable().optional(),
  patch: z.string().optional(),
});

const apiCommit = z.looseObject({
  sha: z.string().regex(shaPattern),
  commit: z.looseObject({
    message: z.string().min(1),
    author: z
      .looseObject({ name: z.string().optional(), date: z.iso.datetime().optional() })
      .nullable()
      .optional(),
  }),
});

const apiIssue = z.looseObject({
  number: z.number().int().positive(),
  title: z.string().min(1),
  state: z.string(),
  user: z.looseObject({ login: z.string().min(1) }),
  body: z.string().nullable().optional(),
  html_url: z.url().optional(),
});

const apiComment = z.looseObject({
  user: z.looseObject({ login: z.string().min(1), type: z.string().optional() }),
  body: z.string().nullable().optional(),
  created_at: z.iso.datetime().nullable().optional(),
});

const apiReview = z.looseObject({
  user: z.looseObject({ login: z.string().min(1), type: z.string().optional() }),
  state: z.string().min(1),
  body: z.string().nullable().optional(),
  submitted_at: z.iso.datetime().nullable().optional(),
});

const apiReviewComment = z.looseObject({
  id: z.number().int().positive(),
  in_reply_to_id: z.number().int().positive().nullable().optional(),
  user: z.looseObject({ login: z.string().min(1), type: z.string().optional() }),
  body: z.string().nullable().optional(),
  path: z.string().min(1),
  line: z.number().int().positive().nullable().optional(),
  original_line: z.number().int().positive().nullable().optional(),
  created_at: z.iso.datetime().nullable().optional(),
});

const eventSchema = z.looseObject({
  number: z.number().int().positive().optional(),
  repository: z.looseObject({ full_name: z.string().min(1) }).optional(),
  pull_request: z
    .looseObject({ number: z.number().int().positive() })
    .optional(),
});

export interface GitHubTarget {
  repository: string;
  number: number;
}

export interface ResolveTargetOptions {
  event?: string;
  repository?: string;
  number?: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface GitHubPrefetchOptions {
  config: AssayConfig;
  repository: string;
  number: number;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}

function invalid(message: string, cause?: unknown): never {
  throw new AssayError({ code: "CONTEXT_INVALID", message, cause });
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    invalid(`GitHub API returned malformed JSON for ${label}`, error);
  }
}

async function requestJson(
  client: GitHubClient,
  path: string,
  label: string,
): Promise<unknown> {
  const response = await client.request(path, { maxBytes: MAX_JSON_BYTES });
  return parseJson(response.text, label);
}

function parseWith<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    invalid(`GitHub API returned an unexpected ${label} response`);
  }
  return parsed.data;
}

function bounded(text: string | null | undefined, max: number): string {
  return (text ?? "").slice(0, max);
}

function isBot(user: { login: string; type?: string }): boolean {
  return user.type === "Bot" || user.login.endsWith("[bot]");
}

function changedStatus(value: string): ChangedFile["status"] {
  switch (value) {
    case "added":
    case "removed":
    case "modified":
    case "renamed":
    case "copied":
    case "changed":
    case "unchanged":
      return value;
    default:
      return "modified";
  }
}

function mapFile(entry: z.infer<typeof apiFile>): ChangedFile {
  return {
    path: entry.filename,
    ...(entry.previous_filename === undefined || entry.previous_filename === null
      ? {}
      : { previousPath: entry.previous_filename }),
    status: changedStatus(entry.status),
    additions: entry.additions,
    deletions: entry.deletions,
    ...(entry.changes === undefined || entry.changes === null
      ? {}
      : { changes: entry.changes }),
    binary: false,
  };
}

function sensitiveFiles(files: readonly ChangedFile[]): SensitiveFile[] {
  const seen = new Set<string>();
  const found: SensitiveFile[] = [];
  const checks: Array<[RegExp, string]> = [
    [/(^|\/)\.env(\..*)?$/i, "environment file"],
    [/(^|\/)(secrets?|credentials?)(\/|$)/i, "secret-bearing path"],
    [/(^|\/)(id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p12|pfx))$/i, "key material"],
    [/^\.github\/workflows\//i, "CI workflow"],
    [/(^|\/)(Dockerfile|docker-compose\.[^/]+)$/i, "container build"],
  ];
  for (const file of files) {
    for (const candidate of [file.path, file.previousPath]) {
      if (candidate === undefined || seen.has(candidate)) continue;
      const check = checks.find(([pattern]) => pattern.test(candidate));
      if (check === undefined) continue;
      seen.add(candidate);
      found.push({ path: candidate, reason: check[1] });
    }
  }
  return found.slice(0, 200);
}

function referencedIssues(body: string, repository: string, number: number): number[] {
  const found = new Set<number>();
  const pattern =
    /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:(?<repo>[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(?<number>\d+)\b/gi;
  for (const match of body.matchAll(pattern)) {
    const repo = match.groups?.repo;
    const issue = Number(match.groups?.number);
    if (!Number.isSafeInteger(issue) || issue <= 0 || issue === number) continue;
    if (repo !== undefined && repo.toLowerCase() !== repository.toLowerCase()) continue;
    found.add(issue);
    if (found.size >= MAX_LINKED_ISSUES) break;
  }
  return [...found];
}

async function optional<T>(
  degraded: string[],
  label: string,
  load: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof GitHubApiError && error.status === 404) {
      degraded.push(`${label}: not found`);
    } else {
      const message = error instanceof Error ? error.message : String(error);
      degraded.push(`${label}: ${message}`.slice(0, 300));
    }
    return undefined;
  }
}

async function fetchCommits(
  client: GitHubClient,
  repository: string,
  number: number,
  degraded: string[],
): Promise<CommitSummary[]> {
  const commits = await optional(degraded, "commits", async () => {
    const raw = await requestJson(
      client,
      `/repos/${repository}/pulls/${number}/commits?per_page=${PAGE_SIZE}`,
      "commits",
    );
    const parsed = z.array(apiCommit).max(PAGE_SIZE).safeParse(raw);
    if (!parsed.success) invalid("GitHub API returned an unexpected commits response");
    return parsed.data.slice(0, MAX_COMMITS).flatMap((entry) => {
      const summary = {
        sha: entry.sha,
        message: entry.commit.message.slice(0, 10_000),
        ...(entry.commit.author?.name === undefined
          ? {}
          : { author: entry.commit.author.name.slice(0, 200) }),
        ...(entry.commit.author?.date === undefined
          ? {}
          : { date: entry.commit.author.date }),
      };
      const checked = commitSummarySchema.safeParse(summary);
      return checked.success ? [checked.data] : [];
    });
  });
  return commits ?? [];
}

async function fetchLinkedIssues(
  client: GitHubClient,
  repository: string,
  number: number,
  body: string,
  enabled: boolean,
  degraded: string[],
): Promise<LinkedIssue[]> {
  if (!enabled) return [];
  const issues: LinkedIssue[] = [];
  for (const issueNumber of referencedIssues(body, repository, number)) {
    const issue = await optional(degraded, `linked issue #${issueNumber}`, async () => {
      const raw = await requestJson(
        client,
        `/repos/${repository}/issues/${issueNumber}`,
        `issue #${issueNumber}`,
      );
      return parseWith(apiIssue, raw, `issue #${issueNumber}`);
    });
    if (issue === undefined) continue;
    const comments = await optional(
      degraded,
      `linked issue #${issueNumber} comments`,
      async () => {
        const raw = await requestJson(
          client,
          `/repos/${repository}/issues/${issueNumber}/comments?per_page=${MAX_LINKED_COMMENTS}`,
          `issue #${issueNumber} comments`,
        );
        const parsed = z.array(apiComment).max(MAX_LINKED_COMMENTS).safeParse(raw);
        if (!parsed.success) {
          invalid(`GitHub API returned an unexpected comments response for #${issueNumber}`);
        }
        return parsed.data.map((comment) => ({
          author: comment.user.login.slice(0, 200),
          body: bounded(comment.body, MAX_COMMENT_CHARS),
        }));
      },
    );
    const candidate = {
      number: issue.number,
      title: issue.title.slice(0, 500),
      state: issue.state === "closed" ? "closed" : "open",
      author: issue.user.login.slice(0, 200),
      body: bounded(issue.body, MAX_ISSUE_BODY_CHARS),
      ...(issue.html_url === undefined ? {} : { url: issue.html_url }),
      comments: comments ?? [],
    };
    const checked = linkedIssueSchema.safeParse(candidate);
    if (checked.success) issues.push(checked.data);
  }
  return issues;
}

function encodeRepoPath(repositoryPath: string): string {
  return repositoryPath.split("/").map(encodeURIComponent).join("/");
}

async function fetchFile(
  client: GitHubClient,
  repository: string,
  filePath: string,
  ref: string,
): Promise<FetchedFile | undefined> {
  const response = await client.request(
    `/repos/${repository}/contents/${encodeRepoPath(filePath)}?ref=${encodeURIComponent(ref)}`,
    {
      accept: "application/vnd.github.raw+json",
      maxBytes: MAX_FILE_BYTES,
      truncate: true,
    },
  );
  const candidate = {
    path: filePath,
    content: response.text,
    truncated: response.truncated,
  };
  const checked = fetchedFileSchema.safeParse(candidate);
  return checked.success ? checked.data : undefined;
}

async function fetchPolicyFiles(
  client: GitHubClient,
  repository: string,
  ref: string,
  paths: readonly string[],
  degraded: string[],
): Promise<FetchedFile[]> {
  const files: FetchedFile[] = [];
  for (const filePath of paths) {
    const file = await optional(degraded, `policy file ${filePath}`, () =>
      fetchFile(client, repository, filePath, ref),
    );
    if (file !== undefined) files.push(file);
  }
  return files;
}

async function fetchTemplate(
  client: GitHubClient,
  repository: string,
  ref: string,
  enabled: boolean,
  degraded: string[],
): Promise<FetchedFile | undefined> {
  if (!enabled) return undefined;
  for (const candidate of TEMPLATE_CANDIDATES) {
    try {
      const file = await fetchFile(client, repository, candidate, ref);
      if (file !== undefined) return { ...file, path: candidate };
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) continue;
      const message = error instanceof Error ? error.message : String(error);
      degraded.push(`pull request template: ${message}`.slice(0, 300));
      return undefined;
    }
  }
  return undefined;
}

async function fetchPriorReviewData(
  client: GitHubClient,
  repository: string,
  number: number,
  enabled: boolean,
  degraded: string[],
): Promise<{ reviews: PriorReview[]; threads: PriorReviewThread[] }> {
  if (!enabled) return { reviews: [], threads: [] };
  const reviews =
    (await optional(degraded, "prior reviews", async () => {
      const raw = await requestJson(
        client,
        `/repos/${repository}/pulls/${number}/reviews?per_page=${PAGE_SIZE}`,
        "prior reviews",
      );
      const parsed = z.array(apiReview).max(PAGE_SIZE).safeParse(raw);
      if (!parsed.success) invalid("GitHub API returned an unexpected reviews response");
      return parsed.data.slice(0, MAX_PRIOR_REVIEWS).flatMap((review) => {
        const candidate = {
          author: review.user.login.slice(0, 200),
          state: review.state.slice(0, 30),
          body: bounded(review.body, MAX_REVIEW_BODY_CHARS),
          ...(review.submitted_at === undefined || review.submitted_at === null
            ? {}
            : { submittedAt: review.submitted_at }),
          isBot: isBot(review.user),
        };
        const checked = priorReviewSchema.safeParse(candidate);
        return checked.success ? [checked.data] : [];
      });
    })) ?? [];

  const threads =
    (await optional(degraded, "prior review threads", async () => {
      const raw = await requestJson(
        client,
        `/repos/${repository}/pulls/${number}/comments?per_page=${PAGE_SIZE}`,
        "prior review threads",
      );
      const parsed = z.array(apiReviewComment).max(PAGE_SIZE).safeParse(raw);
      if (!parsed.success) {
        invalid("GitHub API returned an unexpected review comments response");
      }
      const groups = new Map<number, z.infer<typeof apiReviewComment>[]>();
      for (const comment of parsed.data) {
        const root = comment.in_reply_to_id ?? comment.id;
        const group = groups.get(root) ?? [];
        group.push(comment);
        groups.set(root, group);
      }
      return [...groups.values()]
        .sort((left, right) => (left[0]?.id ?? 0) - (right[0]?.id ?? 0))
        .slice(0, MAX_PRIOR_THREADS)
        .flatMap((group) => {
          const first = group[0];
          if (first === undefined) return [];
          const candidate = {
            ...(first.path === undefined ? {} : { path: first.path }),
            ...(first.line ?? first.original_line
              ? { line: first.line ?? first.original_line }
              : {}),
            comments: group.slice(0, MAX_THREAD_COMMENTS).map((comment) => ({
              author: comment.user.login.slice(0, 200),
              body: bounded(comment.body, MAX_COMMENT_CHARS),
              ...(comment.created_at === undefined || comment.created_at === null
                ? {}
                : { createdAt: comment.created_at }),
              isBot: isBot(comment.user),
            })),
          };
          const checked = priorReviewThreadSchema.safeParse(candidate);
          return checked.success ? [checked.data] : [];
        });
    })) ?? [];

  return { reviews, threads };
}

/** Parses and validates a repository and pull-request target. */
export function resolveGitHubTarget(options: ResolveTargetOptions): GitHubTarget {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const eventFile = options.event ?? env.GITHUB_EVENT_PATH;
  const needEvent = options.repository === undefined || options.number === undefined;
  let event: z.infer<typeof eventSchema> | undefined;
  if (needEvent && eventFile !== undefined && eventFile !== "") {
    let text: string;
    try {
      text = readFileSync(path.resolve(cwd, eventFile), "utf8");
    } catch (error) {
      invalid(`GitHub event file could not be read: ${eventFile}`, error);
    }
    try {
      event = parseWith(eventSchema, JSON.parse(text), "GitHub event");
    } catch (error) {
      if (error instanceof SyntaxError) invalid(`GitHub event is not valid JSON: ${eventFile}`);
      throw error;
    }
  }

  const repository =
    options.repository ?? event?.repository?.full_name ?? env.GITHUB_REPOSITORY;
  if (repository === undefined || !validRepository(repository)) {
    invalid("Provide --repo <owner/name> or set GITHUB_REPOSITORY");
  }
  const number = options.number ?? event?.pull_request?.number ?? event?.number;
  if (number === undefined || !Number.isInteger(number) || number <= 0) {
    invalid("Provide --pr <number> or run from a pull_request event");
  }
  return { repository, number };
}

/** Fetches and bounds PR context from the GitHub REST API. */
export async function prefetchGitHubContext(
  options: GitHubPrefetchOptions,
): Promise<ReviewContext> {
  const env = options.env ?? process.env;
  const token = env[options.config.github.tokenEnv];
  if (token === undefined || token.trim() === "") {
    invalid(`Missing GitHub token: set ${options.config.github.tokenEnv}`);
  }
  if (!validRepository(options.repository)) {
    invalid(`Invalid repository name: ${options.repository}`);
  }
  if (!Number.isInteger(options.number) || options.number <= 0) {
    invalid("Invalid pull request number");
  }

  const client = new GitHubClient({
    baseUrl: options.config.github.apiUrl,
    token,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const repository = options.repository;
  const number = options.number;
  const prPath = `/repos/${repository}/pulls/${number}`;
  const rawPr = await requestJson(client, prPath, "pull request");
  const pr = parseWith(apiPullRequest, rawPr, "pull request");
  const labels = (pr.labels ?? [])
    .map((label) => label.name.slice(0, 100))
    .filter((label) => label.length > 0)
    .slice(0, 100);
  const meta = {
    number: pr.number,
    title: pr.title.slice(0, 500),
    ...(pr.body === null || pr.body === undefined
      ? {}
      : { body: pr.body.slice(0, MAX_BODY_CHARS) }),
    author: pr.user.login.slice(0, 200),
    baseSha: pr.base.sha,
    headSha: pr.head.sha,
    baseRef: pr.base.ref.slice(0, 300),
    headRef: pr.head.ref.slice(0, 300),
    draft: pr.draft ?? false,
    labels,
    ...(pr.html_url === undefined ? {} : { url: pr.html_url }),
    ...(pr.mergeable === undefined ? {} : { mergeable: pr.mergeable }),
    ...(pr.mergeable_state === undefined || pr.mergeable_state === null
      ? {}
      : { mergeableState: pr.mergeable_state }),
    ...(pr.additions === undefined || pr.additions === null
      ? {}
      : { additions: pr.additions }),
    ...(pr.deletions === undefined || pr.deletions === null
      ? {}
      : { deletions: pr.deletions }),
    ...(pr.changed_files === undefined || pr.changed_files === null
      ? {}
      : { changedFiles: pr.changed_files }),
  };
  const checkedMeta = pullRequestMetaSchema.safeParse(meta);
  if (!checkedMeta.success) invalid("GitHub API returned incomplete pull-request metadata");

  const files: ChangedFile[] = [];
  let page = 1;
  let filesTruncated = false;
  while (files.length < options.config.limits.maxFiles && page <= MAX_FILE_PAGES) {
    const raw = await requestJson(
      client,
      `${prPath}/files?per_page=${PAGE_SIZE}&page=${page}`,
      "changed files",
    );
    const parsed = z.array(apiFile).max(PAGE_SIZE).safeParse(raw);
    if (!parsed.success) invalid("GitHub API returned an unexpected changed-files response");
    for (const entry of parsed.data) {
      if (files.length >= options.config.limits.maxFiles) {
        filesTruncated = true;
        break;
      }
      const candidate = mapFile(entry);
      const checked = changedFileSchema.safeParse(candidate);
      if (!checked.success) invalid(`GitHub API returned an invalid changed file: ${entry.filename}`);
      files.push(checked.data);
    }
    if (parsed.data.length < PAGE_SIZE) break;
    page += 1;
  }
  const changedTotal = meta.changedFiles ?? files.length;
  const filesSkipped = Math.max(0, changedTotal - files.length, filesTruncated ? 1 : 0);
  const truncations: string[] = [];
  if (filesSkipped > 0) truncations.push(`files:${filesSkipped}`);

  const diffResponse = await client.request(prPath, {
    accept: "application/vnd.github.v3.diff",
    maxBytes: options.config.limits.maxDiffBytes,
    truncate: true,
  });
  if (diffResponse.truncated) truncations.push("diff");

  const degraded: string[] = [];
  const commits = await fetchCommits(client, repository, number, degraded);
  const linkedIssues = await fetchLinkedIssues(
    client,
    repository,
    number,
    meta.body ?? "",
    options.config.github.prefetch.linkedIssues,
    degraded,
  );
  const [policyFiles, template, prior] = await Promise.all([
    fetchPolicyFiles(
      client,
      repository,
      meta.baseRef,
      options.config.review.policyFiles,
      degraded,
    ),
    fetchTemplate(
      client,
      repository,
      meta.baseRef,
      options.config.github.prefetch.template,
      degraded,
    ),
    fetchPriorReviewData(
      client,
      repository,
      number,
      options.config.github.prefetch.priorThreads,
      degraded,
    ),
  ]);

  const context: ReviewContext = {
    source: "github",
    pr: checkedMeta.data,
    files,
    filesSkipped,
    diff: diffResponse.text,
    commits,
    truncations: [...new Set(truncations)].slice(0, MAX_DEGRADED),
    linkedIssues,
    policyFiles,
    ...(template === undefined ? {} : { template }),
    priorThreads: prior.threads,
    priorReviews: prior.reviews,
    sensitiveFiles: sensitiveFiles(files),
    ...(degraded.length === 0
      ? {}
      : { degraded: [...new Set(degraded)].slice(0, MAX_DEGRADED) }),
  };
  return context;
}
