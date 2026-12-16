import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { limitsSchema } from "../src/config/config.js";
import { loadContext } from "../src/context/context.js";
import { AssayError } from "../src/errors.js";
import { readGitHubEvent } from "../src/github/event.js";

const fixture = fileURLToPath(new URL("../fixtures/pr-basic", import.meta.url));
const limits = limitsSchema.parse({});
let root: string | undefined;

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function temp(): string {
  root = mkdtempSync(path.join(tmpdir(), "assay-context-"));
  return root;
}

function write(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function expectCode(fn: () => unknown, code: AssayError["code"]): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AssayError);
    expect((error as AssayError).code).toBe(code);
    return;
  }
  throw new Error("expected an AssayError");
}

describe("context", () => {
  it("loads a fixture directory", () => {
    const context = loadContext({ fixture, limits });
    expect(context.source).toBe("fixture");
    expect(context.pr.number).toBe(42);
    expect(context.files).toHaveLength(3);
    expect(context.files[2]!.previousPath).toBe("docs/fetch.md");
    expect(context.diff).toContain("fetchWithRetry");
    expect(context.commits).toHaveLength(2);
    expect(context.truncations).toEqual([]);
  });

  it("truncates files and diff to the configured limits", () => {
    const dir = temp();
    write(
      path.join(dir, "pr.json"),
      JSON.stringify({
        number: 1,
        title: "t",
        author: "a",
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
        baseRef: "main",
        headRef: "x",
        draft: false,
        labels: [],
      }),
    );
    write(
      path.join(dir, "files.json"),
      JSON.stringify([
        { path: "a", status: "modified", additions: 1, deletions: 0 },
        { path: "b", status: "modified", additions: 1, deletions: 0 },
        { path: "c", status: "modified", additions: 1, deletions: 0 },
      ]),
    );
    write(path.join(dir, "diff.patch"), "0123456789");

    const context = loadContext({
      fixture: dir,
      limits: { ...limits, maxFiles: 2, maxDiffBytes: 5 },
    });

    expect(context.files.map((file) => file.path)).toEqual(["a", "b"]);
    expect(context.filesSkipped).toBe(1);
    expect(context.diff).toBe("01234");
    expect(context.truncations.sort()).toEqual(["diff", "files:1"]);
  });

  it("loads a GitHub pull_request event and ignores extra payload fields", () => {
    const dir = temp();
    const event = path.join(dir, "event.json");
    write(
      event,
      JSON.stringify({
        action: "opened",
        number: 7,
        pull_request: {
          number: 7,
          title: "Fix",
          body: null,
          user: { login: "octocat" },
          base: { sha: "a".repeat(40), ref: "main" },
          head: { sha: "b".repeat(40), ref: "fix" },
          draft: true,
          labels: [{ name: "bug" }, "docs"],
          html_url: "https://github.com/example/example/pull/7",
          changed_files: 3,
        },
      }),
    );

    const context = loadContext({ event, limits });
    expect(context.source).toBe("event");
    expect(context.pr).toMatchObject({
      number: 7,
      author: "octocat",
      draft: true,
      labels: ["bug", "docs"],
    });
    expect(context.files).toEqual([]);
    expect(context.diff).toBe("");
  });

  it("preserves top-level label data and accepts a null label", () => {
    const dir = temp();
    const event = path.join(dir, "event.json");
    const base = {
      action: "labeled",
      repository: { full_name: "o/r" },
      pull_request: {
        number: 7,
        title: "Fix",
        user: { login: "alice" },
        base: { sha: "a".repeat(40), ref: "main" },
        head: { sha: "b".repeat(40), ref: "fix" },
      },
    };
    write(event, JSON.stringify({ ...base, label: { name: "review:assay" } }));
    expect(readGitHubEvent({ event })?.label).toEqual({ name: "review:assay" });

    write(event, JSON.stringify({ ...base, label: null }));
    expect(readGitHubEvent({ event })?.label).toBeNull();

    write(event, JSON.stringify({ ...base, label: { name: "" } }));
    expectCode(() => readGitHubEvent({ event }), "CONTEXT_INVALID");
  });

  it("uses GITHUB_EVENT_PATH when no source is given", () => {
    const dir = temp();
    const event = path.join(dir, "event.json");
    write(
      event,
      JSON.stringify({
        pull_request: {
          number: 1,
          title: "t",
          user: { login: "a" },
          base: { sha: "a".repeat(40), ref: "main" },
          head: { sha: "b".repeat(40), ref: "x" },
        },
      }),
    );
    const context = loadContext({ limits, env: { GITHUB_EVENT_PATH: event } });
    expect(context.pr.number).toBe(1);
  });

  it("rejects missing sources, ambiguous sources and bad fixture data", () => {
    const dir = temp();
    expectCode(() => loadContext({ limits, env: {} }), "CONTEXT_INVALID");
    expectCode(() => loadContext({ fixture, event: "x", limits }), "CONTEXT_INVALID");
    expectCode(() => loadContext({ fixture: path.join(dir, "nope"), limits }), "CONTEXT_INVALID");

    write(path.join(dir, "pr.json"), "not json");
    expectCode(() => loadContext({ fixture: dir, limits }), "CONTEXT_INVALID");

    write(path.join(dir, "pr.json"), JSON.stringify({ number: 1 }));
    expectCode(() => loadContext({ fixture: dir, limits }), "CONTEXT_INVALID");
  });

  it("rejects traversal paths in changed files", () => {
    const dir = temp();
    write(
      path.join(dir, "pr.json"),
      JSON.stringify({
        number: 1,
        title: "t",
        author: "a",
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
        baseRef: "main",
        headRef: "x",
        draft: false,
        labels: [],
      }),
    );
    write(
      path.join(dir, "files.json"),
      JSON.stringify([
        { path: "../secret", status: "modified", additions: 1, deletions: 0 },
      ]),
    );
    expectCode(() => loadContext({ fixture: dir, limits }), "CONTEXT_INVALID");
  });
});
