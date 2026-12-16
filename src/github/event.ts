import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { AssayError } from "../errors.js";

const eventSchema = z.looseObject({
  action: z.string().optional(),
  number: z.number().int().positive().optional(),
  repository: z
    .looseObject({
      full_name: z.string().min(1),
      private: z.boolean().optional(),
      fork: z.boolean().optional(),
    })
    .optional(),
  label: z
    .looseObject({
      name: z.string().min(1).max(100),
    })
    .nullable()
    .optional(),
  pull_request: z
    .looseObject({
      number: z.number().int().positive(),
      title: z.string().min(1),
      body: z.string().nullable().optional(),
      user: z.looseObject({ login: z.string().min(1), type: z.string().optional() }),
      author_association: z.string().optional(),
      draft: z.boolean().optional(),
      labels: z
        .array(z.union([z.string(), z.looseObject({ name: z.string() })]))
        .optional(),
      head: z.looseObject({
        sha: z.string(),
        ref: z.string(),
        repo: z
          .looseObject({ full_name: z.string().min(1), fork: z.boolean().optional() })
          .nullable()
          .optional(),
      }),
      base: z.looseObject({
        sha: z.string(),
        ref: z.string(),
        repo: z.looseObject({ full_name: z.string().min(1) }).nullable().optional(),
      }),
      html_url: z.url().optional(),
    })
    .optional(),
});

/** A parsed GitHub event payload with the fields Assay reads. */
export type GitHubEventPayload = z.infer<typeof eventSchema>;

export interface ReadEventOptions {
  event?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

/** Reads and validates GITHUB_EVENT_PATH (or an explicit path) when present. */
export function readGitHubEvent(options: ReadEventOptions = {}): GitHubEventPayload | undefined {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const eventFile = options.event ?? env.GITHUB_EVENT_PATH;
  if (eventFile === undefined || eventFile === "") return undefined;
  const resolved = path.resolve(cwd, eventFile);
  let text: string;
  try {
    text = readFileSync(resolved, "utf8");
  } catch (error) {
    throw new AssayError({
      code: "CONTEXT_INVALID",
      message: `GitHub event file could not be read: ${eventFile}`,
      cause: error,
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    throw new AssayError({
      code: "CONTEXT_INVALID",
      message: `GitHub event is not valid JSON: ${eventFile}`,
      cause: error,
    });
  }
  const parsed = eventSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AssayError({
      code: "CONTEXT_INVALID",
      message: `GitHub event has an unexpected shape: ${eventFile}`,
    });
  }
  return parsed.data;
}

/** Extracts the base repository and pull-request number from an event payload. */
export function eventTarget(event: GitHubEventPayload): {
  repository?: string;
  number?: number;
} {
  return {
    ...(event.repository?.full_name === undefined
      ? {}
      : { repository: event.repository.full_name }),
    ...(event.pull_request?.number === undefined
      ? event.number === undefined
        ? {}
        : { number: event.number }
      : { number: event.pull_request.number }),
  };
}
