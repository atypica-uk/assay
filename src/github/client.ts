import { AssayError } from "../errors.js";

/** A bounded GitHub REST response. */
export interface GitHubResponse {
  status: number;
  text: string;
  truncated: boolean;
  headers: Headers;
}

/** A GitHub REST failure with the HTTP status preserved for prefetch policy. */
export class GitHubApiError extends AssayError {
  readonly status?: number;

  constructor(options: { message: string; status?: number; cause?: unknown }) {
    super({ code: "CONTEXT_INVALID", message: options.message, cause: options.cause });
    this.name = "GitHubApiError";
    if (options.status !== undefined) this.status = options.status;
  }
}

export interface GitHubClientOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  /** Per-request timeout; defaults to 60 seconds. */
  timeoutMs?: number;
  /** Caller abort signal combined with the per-request timeout. */
  signal?: AbortSignal;
}

const REQUEST_TIMEOUT_MS = 60_000;

export interface GitHubRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  accept?: string;
  maxBytes: number;
  /** Keep a bounded prefix instead of failing when the response is larger. */
  truncate?: boolean;
  /** Return these non-2xx statuses instead of throwing. */
  allowStatuses?: readonly number[];
}

function joinUrl(baseUrl: string, path: string): URL {
  const base = new URL(baseUrl);
  const url = new URL(`${base.toString().replace(/\/$/, "")}${path}`);
  if (url.origin !== base.origin) {
    throw new GitHubApiError({ message: "GitHub API request escaped the configured origin" });
  }
  return url;
}

async function readBounded(
  response: Response,
  maxBytes: number,
  truncate: boolean,
): Promise<{ text: string; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (reader === undefined) return { text: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    const remaining = maxBytes - total;
    if (value.byteLength > remaining) {
      if (!truncate) {
        await reader.cancel();
        throw new GitHubApiError({
          message: `GitHub API response exceeded ${maxBytes} bytes`,
        });
      }
      if (remaining > 0) chunks.push(value.subarray(0, remaining));
      total += Math.max(0, remaining);
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(bytes), truncated };
}

/** A minimal authenticated client for the fixed GitHub REST origin. */
export class GitHubClient {
  readonly #baseUrl: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #signal: AbortSignal | undefined;

  constructor(options: GitHubClientOptions) {
    this.#baseUrl = options.baseUrl;
    this.#token = options.token;
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.#signal = options.signal;
  }

  async request(path: string, options: GitHubRequestOptions): Promise<GitHubResponse> {
    const url = joinUrl(this.#baseUrl, path);
    let response: Response;
    const method = options.method ?? "GET";
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = this.#signal === undefined ? timeout : AbortSignal.any([timeout, this.#signal]);
    try {
      response = await this.#fetch(url, {
        method,
        redirect: "manual",
        signal,
        headers: {
          Accept: options.accept ?? "application/vnd.github+json",
          Authorization: `Bearer ${this.#token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "assay",
          ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
    } catch (error) {
      if (this.#signal?.aborted) {
        throw new AssayError({ code: "REVIEW_ABORTED", message: "Review was aborted" });
      }
      throw new GitHubApiError({
        message: `GitHub API GET ${url.pathname} failed: network error`,
        cause: error,
      });
    }
    if (response.status >= 300 && response.status < 400) {
      throw new GitHubApiError({
        message: `GitHub API GET ${url.pathname} refused a redirect`,
        status: response.status,
      });
    }
    let body: { text: string; truncated: boolean };
    try {
      body = await readBounded(response, options.maxBytes, options.truncate === true);
    } catch (error) {
      if (this.#signal?.aborted) {
        throw new AssayError({ code: "REVIEW_ABORTED", message: "Review was aborted" });
      }
      if (error instanceof GitHubApiError) throw error;
      throw new GitHubApiError({
        message: `GitHub API GET ${url.pathname} failed while reading the response`,
        cause: error,
      });
    }
    if (!response.ok && !(options.allowStatuses?.includes(response.status) ?? false)) {
      const rate = response.headers.get("x-ratelimit-remaining");
      const suffix = rate === "0" ? " (rate limited)" : "";
      throw new GitHubApiError({
        message: `GitHub API GET ${url.pathname} failed: HTTP ${response.status}${suffix}`,
        status: response.status,
      });
    }
    return {
      status: response.status,
      text: body.text,
      truncated: body.truncated,
      headers: response.headers,
    };
  }
}
