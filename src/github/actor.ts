import { z } from "zod";
import type { AssayConfig } from "../config/config.js";
import { GitHubClient } from "./client.js";

export interface ResolveReviewActorOptions {
  config: AssayConfig;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

const authenticatedUserSchema = z.looseObject({
  login: z.string().min(1).max(200),
});

/**
 * Resolves the login of the account that submits the review from the
 * configured GitHub token via GET /user. Installation tokens (the GitHub
 * Actions GITHUB_TOKEN and GitHub App tokens) cannot read /user and act as a
 * bot, not a user, so they resolve to undefined. Missing tokens and lookup
 * failures also resolve to undefined.
 */
export async function resolveReviewActor(
  options: ResolveReviewActorOptions,
): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const token = env[options.config.github.tokenEnv];
  if (token === undefined || token.trim() === "") return undefined;
  const client = new GitHubClient({
    baseUrl: options.config.github.apiUrl,
    token,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  try {
    const response = await client.request("/user", { maxBytes: 64_000 });
    const parsed = authenticatedUserSchema.safeParse(JSON.parse(response.text));
    return parsed.success ? parsed.data.login : undefined;
  } catch {
    return undefined;
  }
}
