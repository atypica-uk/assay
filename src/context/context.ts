import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AssayLimits } from "../config/config.js";
import { formatIssues } from "../zodError.js";
import { AssayError } from "../errors.js";

const shaPattern = /^[0-9a-f]{40}$/;
const relativePosixPath = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => !value.startsWith("/"), "must be a repository-relative path")
  .refine(
    (value) => !value.split("/").includes("..") && !value.includes("\\"),
    "must not contain traversal or backslashes",
  );

/** Pull-request metadata gathered before review. */
export const pullRequestMetaSchema = z.strictObject({
  number: z.number().int().positive(),
  title: z.string().min(1).max(500),
  body: z.string().max(20_000).optional(),
  author: z.string().min(1).max(200),
  baseSha: z.string().regex(shaPattern),
  headSha: z.string().regex(shaPattern),
  baseRef: z.string().min(1).max(300),
  headRef: z.string().min(1).max(300),
  draft: z.boolean(),
  labels: z.array(z.string().min(1).max(100)).max(100),
  url: z.url().optional(),
  mergeable: z.boolean().nullable().optional(),
  mergeableState: z.string().min(1).max(100).optional(),
  additions: z.number().int().min(0).max(10_000_000).optional(),
  deletions: z.number().int().min(0).max(10_000_000).optional(),
  changedFiles: z.number().int().min(0).max(1_000_000).optional(),
});

/** One changed file with bounded diff statistics. */
export const changedFileSchema = z.strictObject({
  path: relativePosixPath,
  previousPath: relativePosixPath.optional(),
  status: z.enum(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]),
  additions: z.number().int().min(0).max(1_000_000),
  deletions: z.number().int().min(0).max(1_000_000),
  changes: z.number().int().min(0).max(2_000_000).optional(),
  binary: z.boolean().default(false),
});

/** One commit in the pull request range. */
export const commitSummarySchema = z.strictObject({
  sha: z.string().regex(shaPattern),
  message: z.string().min(1).max(10_000),
  author: z.string().min(1).max(200).optional(),
  date: z.iso.datetime().optional(),
});

/** Validated pull-request metadata. */
export type PullRequestMeta = z.infer<typeof pullRequestMetaSchema>;
/** One changed file. */
export type ChangedFile = z.infer<typeof changedFileSchema>;
/** One commit summary. */
export type CommitSummary = z.infer<typeof commitSummarySchema>;

const linkedIssueCommentSchema = z.strictObject({
  author: z.string().min(1).max(200),
  body: z.string().max(4_000),
});

/** A linked or closing issue and its bounded comments. */
export const linkedIssueSchema = z.strictObject({
  number: z.number().int().positive(),
  title: z.string().min(1).max(500),
  state: z.enum(["open", "closed"]),
  author: z.string().min(1).max(200),
  body: z.string().max(10_000),
  url: z.url().optional(),
  comments: z.array(linkedIssueCommentSchema).max(50).default([]),
});

/** A repository text file read from the base ref. */
export const fetchedFileSchema = z.strictObject({
  path: relativePosixPath,
  content: z.string().max(100_000),
  truncated: z.boolean().default(false),
});

const priorReviewCommentSchema = z.strictObject({
  author: z.string().min(1).max(200),
  body: z.string().max(4_000),
  createdAt: z.iso.datetime().optional(),
  isBot: z.boolean().default(false),
});

/** One prior inline review thread. */
export const priorReviewThreadSchema = z.strictObject({
  /** Root REST review comment id, when available. */
  commentId: z.number().int().positive().optional(),
  path: relativePosixPath.optional(),
  line: z.number().int().positive().optional(),
  comments: z.array(priorReviewCommentSchema).min(1).max(20),
});

/** One prior review summary. */
export const priorReviewSchema = z.strictObject({
  author: z.string().min(1).max(200),
  state: z.string().min(1).max(30),
  body: z.string().max(20_000),
  submittedAt: z.iso.datetime().optional(),
  isBot: z.boolean().default(false),
});

/** A changed path that may need extra review attention. */
export const sensitiveFileSchema = z.strictObject({
  path: relativePosixPath,
  reason: z.string().min(1).max(200),
});

/** A linked issue. */
export type LinkedIssue = z.infer<typeof linkedIssueSchema>;
/** A fetched repository file. */
export type FetchedFile = z.infer<typeof fetchedFileSchema>;
/** A prior review thread. */
export type PriorReviewThread = z.infer<typeof priorReviewThreadSchema>;
/** A prior review summary. */
export type PriorReview = z.infer<typeof priorReviewSchema>;
/** A sensitive changed path. */
export type SensitiveFile = z.infer<typeof sensitiveFileSchema>;

/** Everything the review workflow may read about one pull request. */
export interface ReviewContext {
  source: "fixture" | "event" | "github";
  pr: PullRequestMeta;
  files: ChangedFile[];
  filesSkipped: number;
  diff: string;
  commits: CommitSummary[];
  truncations: string[];
  /** Optional prefetch results; a failed optional read never erases the context. */
  linkedIssues?: LinkedIssue[];
  policyFiles?: FetchedFile[];
  template?: FetchedFile;
  priorThreads?: PriorReviewThread[];
  priorReviews?: PriorReview[];
  sensitiveFiles?: SensitiveFile[];
  degraded?: string[];
}

/** Where to read review context from. */
export interface LoadContextOptions {
  fixture?: string;
  event?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  limits: AssayLimits;
}

function contextError(message: string, details?: unknown, cause?: unknown): never {
  throw new AssayError({ code: "CONTEXT_INVALID", message, details, cause });
}

function readText(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    contextError(`Review context file could not be read: ${file}`, undefined, error);
  }
}

function readJson(file: string): unknown {
  const text = readText(file);
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    contextError(`Review context file is not valid JSON: ${file}`, undefined, error);
  }
}

function readOptional(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    contextError(`Review context file could not be read: ${file}`, undefined, error);
  }
}

function parseJsonText(text: string, file: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    contextError(`Review context file is not valid JSON: ${file}`, undefined, error);
  }
}

function readOptionalJson(file: string): unknown {
  const text = readOptional(file);
  return text === undefined ? undefined : parseJsonText(text, file);
}

function parseWith<T>(schema: z.ZodType<T>, input: unknown, file: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    contextError(
      `Review context is invalid: ${file}\n${formatIssues(parsed.error)
        .map((line) => `  ${line}`)
        .join("\n")}`,
      formatIssues(parsed.error),
    );
  }
  return parsed.data;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0b1100_0000) === 0b1000_0000) end -= 1;
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

const filesSchema = z.array(changedFileSchema).max(100_000);
const commitsSchema = z.array(commitSummarySchema).max(10_000);

function loadFixture(
  directory: string,
  limits: AssayLimits,
): ReviewContext {
  const prFile = path.join(directory, "pr.json");
  const pr = parseWith(pullRequestMetaSchema, readJson(prFile), prFile);

  const filesFile = path.join(directory, "files.json");
  const rawFiles = readOptionalJson(filesFile);
  const files =
    rawFiles === undefined ? [] : parseWith(filesSchema, rawFiles, filesFile);

  const commitsFile = path.join(directory, "commits.json");
  const rawCommits = readOptionalJson(commitsFile);
  const commits =
    rawCommits === undefined
      ? []
      : parseWith(commitsSchema, rawCommits, commitsFile);

  const diffFile = path.join(directory, "diff.patch");
  const rawDiff = readOptional(diffFile) ?? "";
  const diff = truncateUtf8(rawDiff, limits.maxDiffBytes);
  const truncations: string[] = [];
  const keptFiles = files.slice(0, limits.maxFiles);
  const filesSkipped = files.length - keptFiles.length;
  if (filesSkipped > 0) truncations.push(`files:${filesSkipped}`);
  if (diff.truncated) truncations.push("diff");

  return {
    source: "fixture",
    pr,
    files: keptFiles,
    filesSkipped,
    diff: diff.text,
    commits,
    truncations,
  };
}

const eventPrSchema = z.looseObject({
  number: z.number().int().positive(),
  title: z.string().min(1).max(500),
  body: z.string().nullable().optional(),
  user: z.looseObject({ login: z.string().min(1).max(200) }),
  base: z.looseObject({ sha: z.string().regex(shaPattern), ref: z.string().min(1).max(300) }),
  head: z.looseObject({ sha: z.string().regex(shaPattern), ref: z.string().min(1).max(300) }),
  draft: z.boolean().optional(),
  labels: z
    .array(z.union([z.string(), z.looseObject({ name: z.string() })]))
    .max(100)
    .optional(),
  html_url: z.url().optional(),
});

const eventSchema = z.looseObject({
  number: z.number().int().positive().optional(),
  pull_request: eventPrSchema,
});

function loadEvent(file: string): ReviewContext {
  const parsed = parseWith(eventSchema, readJson(file), file);
  const eventPr = parsed.pull_request;
  const body = eventPr.body ?? undefined;
  const labels = (eventPr.labels ?? [])
    .map((label) => (typeof label === "string" ? label : label.name))
    .filter((label) => label.length > 0 && label.length <= 100);

  return {
    source: "event",
    pr: parseWith(
      pullRequestMetaSchema,
      {
        number: eventPr.number,
        title: eventPr.title,
        ...(body === undefined ? {} : { body: body.slice(0, 20_000) }),
        author: eventPr.user.login,
        baseSha: eventPr.base.sha,
        headSha: eventPr.head.sha,
        baseRef: eventPr.base.ref,
        headRef: eventPr.head.ref,
        draft: eventPr.draft ?? false,
        labels,
        ...(eventPr.html_url === undefined ? {} : { url: eventPr.html_url }),
      },
      file,
    ),
    files: [],
    filesSkipped: 0,
    diff: "",
    commits: [],
    truncations: [],
  };
}

/** Loads a fixture directory or a GitHub pull_request event into one context. */
export function loadContext(options: LoadContextOptions): ReviewContext {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  if (options.fixture !== undefined && options.event !== undefined) {
    contextError("Provide either --fixture or --event, not both");
  }
  if (options.fixture !== undefined) {
    return loadFixture(path.resolve(cwd, options.fixture), options.limits);
  }
  const eventFile = options.event ?? env.GITHUB_EVENT_PATH;
  if (eventFile === undefined || eventFile === "") {
    contextError("Provide --fixture or --event (or set GITHUB_EVENT_PATH)");
  }
  return loadEvent(path.resolve(cwd, eventFile));
}
