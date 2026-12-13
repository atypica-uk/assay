import type { z } from "zod";

/** Formats zod issues as stable `path: message` lines. */
export function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const location = issue.path.length === 0 ? "<root>" : issue.path.join(".");
    return `${location}: ${issue.message}`;
  });
}
