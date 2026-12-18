import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FoundryError,
  type AgentDescriptor,
  type Foundry,
  type FoundryConfig,
  type FoundryEvent,
  type RunInput,
} from "@atypica/foundry";
import { afterEach, describe, expect, it } from "vitest";
import { assayConfigSchema, limitsSchema, loadConfig } from "../src/config/config.js";
import {
  findingSchema,
  parseReviewPayload,
  type Finding,
} from "../src/contracts/review.js";
import { loadContext, type ReviewContext } from "../src/context/context.js";
import { AssayError } from "../src/errors.js";
import { createFoundryReviewEngine } from "../src/review/foundry/engine.js";
import {
  contextForPrompt,
  finderPrompt,
  suggestionPrompt,
  verifierPrompt,
} from "../src/review/foundry/prompts.js";
import { buildAgents } from "../src/review/foundry/workflow.js";
import type { ResolvedAssayConfig } from "../src/review/profile.js";
import {
  assertIsolatedHost,
  filterCredentialDiff,
  findCredentialFiles,
  findCredentialPaths,
  findCredentialPathsInDiff,
  hiddenCredentialsWarning,
  prepareIsolatedWorkspace,
} from "../src/review/preflight.js";
import { runGit } from "./helpers/git.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const fixture = path.join(repoRoot, "fixtures/pr-basic");
const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    try {
      chmodSync(root, 0o755);
    } catch {
      // Best effort for tests that made a directory unreadable.
    }
    rmSync(root, { recursive: true, force: true });
  }
});

function temp(): string {
  const root = mkdtempSync(path.join(tmpdir(), "assay-preflight-"));
  roots.push(root);
  return root;
}

function write(file: string, content = "secret-value"): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

function git(cwd: string, ...args: string[]): string {
  return runGit(
    cwd,
    {
      ...process.env,
      GIT_AUTHOR_NAME: "Assay Test",
      GIT_AUTHOR_EMAIL: "assay@example.test",
      GIT_COMMITTER_NAME: "Assay Test",
      GIT_COMMITTER_EMAIL: "assay@example.test",
    },
    ...args,
  );
}

function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (directory: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      const relative = path.relative(root, full);
      if (entry.isSymbolicLink()) {
        result[relative] = `symlink:${readlinkSync(full)}`;
      } else if (entry.isDirectory()) {
        result[relative] = "directory";
        walk(full);
      } else if (entry.isFile()) {
        result[relative] = `file:${readFileSync(full, "utf8")}`;
      } else {
        result[relative] = "other";
      }
    }
  };
  walk(root);
  return result;
}

async function onLinux<T>(action: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  try {
    return await action();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

function isolatedConfig(review: Record<string, unknown> = {}) {
  return assayConfigSchema.parse({
    version: 1,
    model: { provider: "test", model: "test-model" },
    runtime: { mode: "isolated" },
    review: { finders: 1, ...review },
  });
}

function engineContext(diff: string, files: ReviewContext["files"]): ReviewContext {
  return {
    ...loadContext({ fixture, limits: limitsSchema.parse({}) }),
    diff,
    files,
  };
}

function fakeFoundry(
  resolved: ResolvedAssayConfig,
  outputs: { finder: unknown; verifier?: unknown; suggester?: unknown; summarizer: unknown },
  prompts: Record<string, string[]>,
  state: { closed: boolean },
): Foundry {
  const agents = new Map(
    buildAgents(resolved).map((entry) => [entry.id, entry]),
  );
  const foundry: Foundry = {
    mode: "embedded",
    instanceID: undefined,
    agents,
    run: async () => {
      throw new Error("not used");
    },
    runCommand: async () => {
      throw new Error("not used");
    },
    subscribeExecutor: () => () => {},
    stream: (agent: AgentDescriptor | string, input: RunInput) =>
      (async function* (): AsyncGenerator<FoundryEvent> {
        const id = String(agent);
        (prompts[id] ??= []).push(input.prompt);
        let output: unknown;
        if (id === "assay-finder") output = outputs.finder;
        else if (id === "assay-verifier") output = outputs.verifier;
        else if (id === "assay-suggester") output = outputs.suggester;
        else if (id === "assay-summarizer") output = outputs.summarizer;
        if (output === undefined) {
          yield {
            type: "run.failed",
            error: new FoundryError({
              code: "RUN_FAILED",
              message: `missing output for ${id}`,
            }),
          };
          return;
        }
        yield {
          type: "run.completed",
          result: {
            runID: "run",
            sessionID: "session",
            output: JSON.stringify(output),
            status: "completed",
          },
        };
      })() as never,
    close: async () => {
      state.closed = true;
    },
  };
  return foundry;
}

describe("credential preflight", () => {
  it("flags credential-shaped files by name and leaves ordinary files alone", () => {
    const dir = temp();
    write(path.join(dir, ".env"));
    write(path.join(dir, ".env.local"));
    write(path.join(dir, ".env.example"));
    write(path.join(dir, ".env.sample"));
    write(path.join(dir, ".git-credentials"));
    write(path.join(dir, ".netrc"));
    write(path.join(dir, "application_default_credentials.json"));
    write(path.join(dir, "client_secret_web.json"));
    write(path.join(dir, "service-account-key.json"));
    write(path.join(dir, "gcp-service-account.json"));
    write(path.join(dir, "google_credentials.json"));
    write(path.join(dir, "gha-creds-test.json"));
    write(path.join(dir, "src", "index.ts"));
    write(path.join(dir, "docs", "notes.md"));

    const findings = findCredentialFiles(dir);
    const flagged = new Set(findings.map((entry) => entry.path));
    expect(flagged).toEqual(
      new Set([
        ".env",
        ".env.local",
        ".git-credentials",
        ".netrc",
        "application_default_credentials.json",
        "client_secret_web.json",
        "service-account-key.json",
        "gcp-service-account.json",
        "google_credentials.json",
        "gha-creds-test.json",
      ]),
    );
    // Conventional placeholder env files are safe by convention.
    expect(flagged.has(".env.example")).toBe(false);
    expect(flagged.has(".env.sample")).toBe(false);
    expect(flagged.has(path.join("src", "index.ts"))).toBe(false);
    for (const finding of findings) {
      expect(finding.reason).not.toBe("");
    }
  });

  it("finds credential files in nested directories and skips dependency trees", () => {
    const dir = temp();
    write(path.join(dir, "packages", "app", ".env.production"));
    write(path.join(dir, "node_modules", "pkg", ".env"));
    write(path.join(dir, ".venv", "pyvenv.cfg"));

    const findings = findCredentialFiles(dir);
    expect(findings.map((entry) => entry.path)).toEqual([
      path.join("packages", "app", ".env.production"),
    ]);
  });

  it("never follows symlinks out of the workspace", () => {
    const dir = temp();
    const outside = temp();
    write(path.join(outside, ".env"));
    write(path.join(dir, "keep.txt"));
    symlinkSync(outside, path.join(dir, "linked"), "dir");
    expect(findCredentialFiles(dir)).toEqual([]);
  });
});

describe("isolated workspace masking", () => {
  it("hides tracked, untracked, nested, hard-linked and symlinked credential files", () => {
    const dir = temp();
    write(path.join(dir, ".env.development"), "TRACKED_SECRET=tracked-value");
    write(path.join(dir, ".env"), "UNTRACKED_SECRET=untracked-value");
    write(path.join(dir, "packages", "app", ".env.production"), "PROD_SECRET=prod-value");
    write(path.join(dir, ".env.example"), "EXAMPLE=1");
    write(path.join(dir, ".env.sample"), "SAMPLE=1");
    write(path.join(dir, "src", "index.ts"), "export const ok = true;\n");
    write(path.join(dir, "docs", "notes.md"), "# Notes\n");
    write(path.join(dir, "gcp-service-account.json"), '{"type":"service_account"}');
    write(path.join(dir, "node_modules", "pkg", ".env"), "MODULE_SECRET=module-value");
    symlinkSync(".env.development", path.join(dir, "alias-env"));
    symlinkSync("docs/notes.md", path.join(dir, ".env.staging"));
    symlinkSync("src/index.ts", path.join(dir, "alias-src"));
    linkSync(path.join(dir, ".env.development"), path.join(dir, "hardlink-env"));
    const before = snapshot(dir);

    const view = prepareIsolatedWorkspace(dir);
    try {
      const hidden = new Map(view.hidden.map((entry) => [entry.path, entry.reason]));
      expect([...hidden.keys()]).toEqual(
        [
          ".env",
          ".env.development",
          ".env.staging",
          "alias-env",
          "hardlink-env",
          "gcp-service-account.json",
          path.join("packages", "app", ".env.production"),
        ].sort(),
      );
      expect(hidden.get("hardlink-env")).toContain("hard link");
      expect(hidden.get("alias-env")).toContain("symlink");
      for (const relative of hidden.keys()) {
        expect(existsSync(path.join(view.workspace, relative))).toBe(false);
      }
      expect(view.workspace).not.toBe(dir);
      expect(readFileSync(path.join(view.workspace, ".env.example"), "utf8")).toBe(
        "EXAMPLE=1",
      );
      expect(readFileSync(path.join(view.workspace, ".env.sample"), "utf8")).toBe(
        "SAMPLE=1",
      );
      expect(readFileSync(path.join(view.workspace, "src", "index.ts"), "utf8")).toBe(
        "export const ok = true;\n",
      );
      expect(readFileSync(path.join(view.workspace, "docs", "notes.md"), "utf8")).toBe(
        "# Notes\n",
      );
      expect(readlinkSync(path.join(view.workspace, "alias-src"))).toBe("src/index.ts");
      expect(existsSync(path.join(view.workspace, "node_modules"))).toBe(false);

      const warning = hiddenCredentialsWarning(view.hidden);
      expect(warning).toBeDefined();
      expect(warning).toContain(".env.development");
      expect(warning).toContain("hardlink-env");
      expect(warning).toContain("alias-env");
      expect(warning).not.toContain("tracked-value");
      expect(warning).not.toContain("service_account");
      expect(warning).not.toContain("untracked-value");
      expect(warning).not.toContain("prod-value");

      expect(snapshot(dir)).toEqual(before);
      const viewPath = view.workspace;
      view.cleanup();
      expect(existsSync(viewPath)).toBe(false);
      view.cleanup();
    } finally {
      view.cleanup();
    }
  });

  it("hides gha-creds files and files referenced by Google credential env vars", () => {
    const dir = temp();
    write(path.join(dir, "gha-creds-test.json"), "GHA_SECRET=gha-secret-value");
    write(path.join(dir, "ordinary-creds.json"), "ORDINARY_SECRET=ordinary-secret-value");
    write(path.join(dir, "linked-target.json"), "LINK_SECRET=link-secret-value");
    symlinkSync("linked-target.json", path.join(dir, "linked-creds.json"));
    const variables = [
      "GOOGLE_APPLICATION_CREDENTIALS",
      "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
      "GOOGLE_GHA_CREDS_PATH",
    ] as const;
    for (const variable of variables) {
      const before = snapshot(dir);
      const view = prepareIsolatedWorkspace(dir, {
        env: { [variable]: path.join(dir, "ordinary-creds.json") },
      });
      try {
        const hidden = new Map(view.hidden.map((entry) => [entry.path, entry.reason]));
        expect(hidden.has("gha-creds-test.json")).toBe(true);
        expect(hidden.get("ordinary-creds.json")).toContain(variable);
        expect(existsSync(path.join(view.workspace, "gha-creds-test.json"))).toBe(false);
        expect(existsSync(path.join(view.workspace, "ordinary-creds.json"))).toBe(false);
        expect(readFileSync(path.join(dir, "gha-creds-test.json"), "utf8")).toBe(
          "GHA_SECRET=gha-secret-value",
        );
        expect(readFileSync(path.join(dir, "ordinary-creds.json"), "utf8")).toBe(
          "ORDINARY_SECRET=ordinary-secret-value",
        );
        const warning = hiddenCredentialsWarning(view.hidden);
        expect(warning).toContain("gha-creds-test.json");
        expect(warning).toContain("ordinary-creds.json");
        expect(warning).not.toContain("gha-secret-value");
        expect(warning).not.toContain("ordinary-secret-value");
        expect(snapshot(dir)).toEqual(before);
      } finally {
        view.cleanup();
      }
    }

    const symlinkView = prepareIsolatedWorkspace(dir, {
      env: { GOOGLE_GHA_CREDS_PATH: path.join(dir, "linked-creds.json") },
    });
    try {
      const hidden = new Map(symlinkView.hidden.map((entry) => [entry.path, entry.reason]));
      expect(hidden.has("linked-creds.json")).toBe(true);
      expect(hidden.has("linked-target.json")).toBe(true);
      expect(existsSync(path.join(symlinkView.workspace, "linked-creds.json"))).toBe(false);
      expect(existsSync(path.join(symlinkView.workspace, "linked-target.json"))).toBe(false);
      expect(JSON.stringify(snapshot(symlinkView.workspace))).not.toContain("LINK_SECRET");
    } finally {
      symlinkView.cleanup();
    }
  });

  it("omits symlinks that point at hidden files or outside the workspace", () => {
    const dir = temp();
    const outside = temp();
    write(path.join(dir, ".env.development"), "SECRET=hidden-value");
    write(path.join(dir, "src", "index.ts"), "export const ok = true;\n");
    write(path.join(outside, "outside.txt"), "outside");
    symlinkSync(".env.development", path.join(dir, "relative-alias"));
    symlinkSync(path.join(dir, ".env.development"), path.join(dir, "absolute-alias"));
    symlinkSync(path.join(outside, "outside.txt"), path.join(dir, "outside-alias"));
    symlinkSync("missing.txt", path.join(dir, "dangling"));

    const view = prepareIsolatedWorkspace(dir);
    try {
      for (const relative of [
        ".env.development",
        "relative-alias",
        "absolute-alias",
        "outside-alias",
        "dangling",
      ]) {
        expect(existsSync(path.join(view.workspace, relative))).toBe(false);
      }
      expect(readFileSync(path.join(view.workspace, "src", "index.ts"), "utf8")).toBe(
        "export const ok = true;\n",
      );
      const listing = snapshot(view.workspace);
      expect(JSON.stringify(listing)).not.toContain("hidden-value");
      expect(JSON.stringify(listing)).not.toContain("outside");
    } finally {
      view.cleanup();
    }
  });

  it("handles relative, symlink, hardlink and external env credential targets", () => {
    const base = temp();
    const dir = path.join(base, "workspace");
    const outside = path.join(base, "outside");
    mkdirSync(dir);
    mkdirSync(outside);
    write(path.join(dir, "real-creds.json"), "REAL_SECRET=real-secret-value");
    write(path.join(dir, "hard-target.json"), "HARD_SECRET=hard-secret-value");
    write(path.join(dir, "confdir", "note.txt"), "ordinary");
    write(path.join(dir, "node_modules", "pkg", "creds.json"), "SKIP_SECRET=skip-secret-value");
    write(path.join(dir, "src", "index.ts"), "export const ok = true;\n");
    const hostBefore = snapshot(dir);
    const alias = path.join(base, "workspace-link");
    symlinkSync(dir, alias, "dir");

    const checkHidden = (
      workspace: string,
      env: NodeJS.ProcessEnv,
      expected: string,
      absent = true,
    ): void => {
      const view = prepareIsolatedWorkspace(workspace, { env });
      try {
        const hidden = new Set(view.hidden.map((entry) => entry.path));
        expect(hidden.has(expected)).toBe(true);
        expect(existsSync(path.join(view.workspace, expected))).toBe(
          absent ? false : true,
        );
        expect(snapshot(dir)).toEqual(hostBefore);
      } finally {
        view.cleanup();
      }
    };

    checkHidden(
      dir,
      { GOOGLE_APPLICATION_CREDENTIALS: "real-creds.json" },
      "real-creds.json",
    );
    checkHidden(
      alias,
      { GOOGLE_APPLICATION_CREDENTIALS: path.join(dir, "real-creds.json") },
      "real-creds.json",
    );
    checkHidden(
      dir,
      { GOOGLE_GHA_CREDS_PATH: path.join(alias, "real-creds.json") },
      "real-creds.json",
    );

    const missing = prepareIsolatedWorkspace(dir, {
      env: { GOOGLE_APPLICATION_CREDENTIALS: path.join(dir, "missing.json") },
    });
    expect(existsSync(path.join(missing.workspace, "real-creds.json"))).toBe(true);
    missing.cleanup();

    const outsideTarget = path.join(outside, "outside-creds.json");
    write(outsideTarget, "OUTSIDE_SECRET=outside-secret-value");
    const outsideView = prepareIsolatedWorkspace(dir, {
      env: { GOOGLE_APPLICATION_CREDENTIALS: outsideTarget },
    });
    expect(outsideView.hidden.some((entry) => entry.path.includes("outside-creds"))).toBe(
      false,
    );
    expect(existsSync(path.join(outsideView.workspace, "real-creds.json"))).toBe(true);
    outsideView.cleanup();

    const dirView = prepareIsolatedWorkspace(dir, {
      env: { CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: path.join(dir, "confdir") },
    });
    expect(dirView.hidden.some((entry) => entry.path === "confdir")).toBe(false);
    expect(readFileSync(path.join(dirView.workspace, "confdir", "note.txt"), "utf8")).toBe(
      "ordinary",
    );
    dirView.cleanup();

    const externalLink = path.join(outside, "external-link.json");
    symlinkSync(path.join(dir, "real-creds.json"), externalLink);
    checkHidden(
      dir,
      { GOOGLE_APPLICATION_CREDENTIALS: externalLink },
      "real-creds.json",
    );

    const externalHardlink = path.join(outside, "external-hardlink.json");
    linkSync(path.join(dir, "hard-target.json"), externalHardlink);
    checkHidden(
      dir,
      { GOOGLE_APPLICATION_CREDENTIALS: externalHardlink },
      "hard-target.json",
    );

    checkHidden(
      dir,
      { GOOGLE_GHA_CREDS_PATH: path.join(dir, "node_modules", "pkg", "creds.json") },
      path.join("node_modules", "pkg", "creds.json"),
    );
  });

  it("fails closed when the scan cannot complete", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const dir = temp();
    write(path.join(dir, "src", "index.ts"));
    const blocked = path.join(dir, "blocked");
    mkdirSync(blocked);
    write(path.join(blocked, ".env"), "BLOCKED_SECRET=blocked-value");
    chmodSync(blocked, 0o000);
    let thrown: unknown;
    try {
      prepareIsolatedWorkspace(dir);
    } catch (error) {
      thrown = error;
    } finally {
      chmodSync(blocked, 0o755);
    }
    expect(thrown).toBeInstanceOf(AssayError);
    expect((thrown as AssayError).code).toBe("CONFIG_INVALID");
    expect((thrown as AssayError).message).not.toContain("blocked-value");
  });

  it("fails closed and removes the partial view when masking fails", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const dir = temp();
    const tempRoot = temp();
    write(path.join(dir, "src", "index.ts"));
    const unreadable = path.join(dir, "unreadable.txt");
    write(unreadable, "content");
    chmodSync(unreadable, 0o000);
    let thrown: unknown;
    try {
      prepareIsolatedWorkspace(dir, { tempRoot });
    } catch (error) {
      thrown = error;
    } finally {
      chmodSync(unreadable, 0o644);
    }
    expect(thrown).toBeInstanceOf(AssayError);
    expect((thrown as AssayError).code).toBe("CONFIG_INVALID");
    expect(readdirSync(tempRoot)).toEqual([]);

    const rootFile = path.join(dir, "not-a-directory");
    write(rootFile, "x");
    expect(() => prepareIsolatedWorkspace(dir, { tempRoot: rootFile })).toThrow(AssayError);
    try {
      prepareIsolatedWorkspace(dir, { tempRoot: rootFile });
    } catch (error) {
      expect((error as AssayError).code).toBe("CONFIG_INVALID");
    }
  });

  it("filters credential-shaped diff blocks and keeps placeholders", () => {
    const diff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1 +1,2 @@",
      " baseline",
      "+const ok = true;",
      "diff --git a/.env.development b/.env.development",
      "--- /dev/null",
      "+++ b/.env.development",
      "@@ -0,0 +1,2 @@",
      "+ASSAY_SECRET=must-not-reach-model",
      "diff --git a/.env.example b/.env.example",
      "--- a/.env.example",
      "+++ b/.env.example",
      "@@ -1 +1,2 @@",
      "-OLD=1",
      "+NEW=1",
      "+++ b/.env.development",
    ].join("\n");
    const filtered = filterCredentialDiff(diff);
    expect(filtered).toContain("diff --git a/src/app.ts b/src/app.ts");
    expect(filtered).toContain("const ok = true;");
    expect(filtered).toContain("diff --git a/.env.example b/.env.example");
    expect(filtered).toContain("+++ b/.env.development");
    expect(filtered).not.toContain("diff --git a/.env.development b/.env.development");
    expect(filtered).not.toContain("ASSAY_SECRET");
    expect(filtered).not.toContain("must-not-reach-model");
    expect(findCredentialPathsInDiff(diff).map((entry) => entry.path)).toEqual([
      ".env.development",
    ]);

    const quoted = [
      'diff --git "a/.env.development" "b/.env.development"',
      '--- "a/.env.development"',
      '+++ "b/.env.development"',
      "@@ -1 +1 @@",
      "-SECRET=1",
      "+SECRET=2",
    ].join("\n");
    expect(filterCredentialDiff(quoted)).toBe("");
    expect(findCredentialPathsInDiff(quoted).map((entry) => entry.path)).toEqual([
      ".env.development",
    ]);

    const quotedEscape = [
      'diff --git "a/.env.\\303\\251" "b/.env.\\303\\251"',
      "--- /dev/null",
      '+++ "b/.env.\\303\\251"',
      "@@ -0,0 +1 @@",
      "+SECRET=escaped",
    ].join("\n");
    expect(filterCredentialDiff(quotedEscape)).toBe("");
    expect(findCredentialPathsInDiff(quotedEscape).map((entry) => entry.path)).toEqual([
      ".env.é",
    ]);

    const quotedSecond = [
      'diff --git a/notes.txt "b/.env.\\303\\251"',
      "--- a/notes.txt",
      '+++ "b/.env.\\303\\251"',
      "@@ -1 +1 @@",
      "-OLD=1",
      "+SECRET=escaped",
    ].join("\n");
    expect(filterCredentialDiff(quotedSecond)).toBe("");
    expect(findCredentialPathsInDiff(quotedSecond).map((entry) => entry.path)).toEqual([
      ".env.é",
    ]);

    const quotedDiffOnly = [
      'diff --git a/notes.txt "b/.env.\\303\\251"',
      "Binary files a/notes.txt and b/.env.é differ",
    ].join("\n");
    expect(filterCredentialDiff(quotedDiffOnly)).toBe("");
    expect(findCredentialPathsInDiff(quotedDiffOnly).map((entry) => entry.path)).toEqual([
      ".env.é",
    ]);

    const quotedAstral = [
      'diff --git "a/.env.😀" "b/.env.😀"',
      "--- /dev/null",
      '+++ "b/.env.😀"',
      "@@ -0,0 +1 @@",
      "+SECRET=astral",
    ].join("\n");
    expect(filterCredentialDiff(quotedAstral)).toBe("");
    expect(findCredentialPathsInDiff(quotedAstral).map((entry) => entry.path)).toEqual([
      ".env.😀",
    ]);
  });
});

describe("tracked files in dependency directories", () => {
  it("keeps tracked files under skipped directory names and hides tracked credentials", () => {
    const dir = temp();
    write(path.join(dir, "src", "index.ts"), "export const app = true;\n");
    write(path.join(dir, "vendor", "lib.js"), "export const vendor = true;\n");
    write(path.join(dir, "vendor", ".env"), "VENDOR_SECRET=vendor-secret-value\n");
    write(path.join(dir, "vendor", "env-creds.json"), "ENV_SECRET=env-secret-value\n");
    write(path.join(dir, "target", "generated.txt"), "tracked target\n");
    write(path.join(dir, "src", "vendor", "nested.js"), "export const nested = true;\n");
    write(path.join(dir, "target", "node_modules", "tracked.js"), "export const tracked = true;\n");
    git(dir, "init", "-q");
    git(
      dir,
      "add",
      "src/index.ts",
      "vendor/lib.js",
      "vendor/.env",
      "vendor/env-creds.json",
      "target/generated.txt",
      "src/vendor/nested.js",
      "target/node_modules/tracked.js",
    );
    git(dir, "commit", "-qm", "commit tracked dependency files");
    const before = snapshot(dir);

    expect(findCredentialFiles(dir).map((entry) => entry.path)).toEqual([
      path.join("vendor", ".env"),
    ]);
    const view = prepareIsolatedWorkspace(dir, {
      env: { GOOGLE_APPLICATION_CREDENTIALS: path.join(dir, "vendor", "env-creds.json") },
    });
    try {
      expect(readFileSync(path.join(view.workspace, "vendor", "lib.js"), "utf8")).toBe(
        "export const vendor = true;\n",
      );
      expect(readFileSync(path.join(view.workspace, "src", "vendor", "nested.js"), "utf8")).toBe(
        "export const nested = true;\n",
      );
      expect(readFileSync(path.join(view.workspace, "target", "generated.txt"), "utf8")).toBe(
        "tracked target\n",
      );
      expect(
        readFileSync(
          path.join(view.workspace, "target", "node_modules", "tracked.js"),
          "utf8",
        ),
      ).toBe("export const tracked = true;\n");
      expect(existsSync(path.join(view.workspace, "vendor", ".env"))).toBe(false);
      expect(existsSync(path.join(view.workspace, "vendor", "env-creds.json"))).toBe(false);
      const hidden = new Map(view.hidden.map((entry) => [entry.path, entry.reason]));
      expect(hidden.get(path.join("vendor", ".env"))).toBe("environment file");
      expect(hidden.get(path.join("vendor", "env-creds.json"))).toContain(
        "GOOGLE_APPLICATION_CREDENTIALS",
      );
      expect(view.omittedDirectories).toEqual([]);
      expect(snapshot(dir)).toEqual(before);
    } finally {
      view.cleanup();
    }
  });

  it("leaves untracked dependency content out and names omitted directories", () => {
    const dir = temp();
    write(path.join(dir, "src", "index.ts"), "export const app = true;\n");
    write(path.join(dir, "vendor", "lib.js"), "export const vendor = true;\n");
    write(path.join(dir, "vendor", "untracked.js"), "untracked vendor\n");
    write(path.join(dir, "node_modules", "pkg", "index.js"), "untracked module\n");
    write(path.join(dir, ".venv", "pyvenv.cfg"), "untracked venv\n");
    write(path.join(dir, "target", "untracked.txt"), "untracked target\n");
    git(dir, "init", "-q");
    git(dir, "add", "src/index.ts", "vendor/lib.js");
    git(dir, "commit", "-qm", "commit tracked files");
    const before = snapshot(dir);

    const view = prepareIsolatedWorkspace(dir, { env: {} });
    try {
      expect(readFileSync(path.join(view.workspace, "vendor", "lib.js"), "utf8")).toBe(
        "export const vendor = true;\n",
      );
      expect(existsSync(path.join(view.workspace, "vendor", "untracked.js"))).toBe(false);
      expect(existsSync(path.join(view.workspace, "node_modules"))).toBe(false);
      expect(existsSync(path.join(view.workspace, ".venv"))).toBe(false);
      expect(existsSync(path.join(view.workspace, "target"))).toBe(false);
      expect(new Set(view.omittedDirectories)).toEqual(
        new Set([".venv", "node_modules", "target", "vendor"]),
      );
      const warning = hiddenCredentialsWarning(view.hidden, view.omittedDirectories);
      expect(warning).toBeDefined();
      expect(warning).toContain("omitted or filtered dependency/cache directories");
      for (const omitted of [".venv", "node_modules", "target", "vendor"]) {
        expect(warning).toContain(omitted);
      }
      expect(snapshot(dir)).toEqual(before);
    } finally {
      view.cleanup();
    }
  });

  it("omits skipped directories entirely in non-git workspaces", () => {
    const dir = temp();
    write(path.join(dir, "src", "index.ts"), "export const app = true;\n");
    write(path.join(dir, "vendor", "lib.js"), "vendored\n");
    const view = prepareIsolatedWorkspace(dir, { env: {} });
    try {
      expect(existsSync(path.join(view.workspace, "src", "index.ts"))).toBe(true);
      expect(existsSync(path.join(view.workspace, "vendor"))).toBe(false);
      expect(view.omittedDirectories).toContain("vendor");
      const warning = hiddenCredentialsWarning(view.hidden, view.omittedDirectories);
      expect(warning).toContain("vendor");
    } finally {
      view.cleanup();
    }
  });

  it("keeps tracked skipped files for workspace subdirectories and symlinked roots", () => {
    const repo = temp();
    write(path.join(repo, "src", "root.ts"), "root\n");
    write(path.join(repo, "packages", "app", "src", "index.ts"), "app\n");
    write(path.join(repo, "packages", "app", "vendor", "lib.js"), "tracked vendor\n");
    write(path.join(repo, "packages", "app", "vendor", "untracked.js"), "untracked vendor\n");
    git(repo, "init", "-q");
    git(
      repo,
      "add",
      "src/root.ts",
      "packages/app/src/index.ts",
      "packages/app/vendor/lib.js",
    );
    git(repo, "commit", "-qm", "commit nested workspace files");
    const workspace = path.join(repo, "packages", "app");
    const before = snapshot(workspace);

    const view = prepareIsolatedWorkspace(workspace, { env: {} });
    try {
      expect(readFileSync(path.join(view.workspace, "vendor", "lib.js"), "utf8")).toBe(
        "tracked vendor\n",
      );
      expect(existsSync(path.join(view.workspace, "vendor", "untracked.js"))).toBe(false);
      expect(view.omittedDirectories).toContain("vendor");
      expect(snapshot(workspace)).toEqual(before);
    } finally {
      view.cleanup();
    }

    const alias = path.join(repo, "workspace-link");
    symlinkSync(workspace, alias, "dir");
    const aliasView = prepareIsolatedWorkspace(alias, { env: {} });
    try {
      expect(readFileSync(path.join(aliasView.workspace, "vendor", "lib.js"), "utf8")).toBe(
        "tracked vendor\n",
      );
      expect(aliasView.omittedDirectories).toContain("vendor");
    } finally {
      aliasView.cleanup();
    }
  });

  it("does not charge untracked skipped entries against the scan limit", () => {
    const repo = temp();
    const workspace = path.join(repo, "packages", "app");
    write(path.join(workspace, "src", "index.ts"), "app\n");
    write(path.join(workspace, "vendor", "lib.js"), "tracked vendor\n");
    for (let index = 0; index < 20; index += 1) {
      write(path.join(workspace, "vendor", `untracked-${index}.js`), "untracked\n");
    }
    git(repo, "init", "-q");
    git(
      repo,
      "add",
      "packages/app/src/index.ts",
      "packages/app/vendor/lib.js",
    );
    git(repo, "commit", "-qm", "commit tracked files with untracked siblings");
    const before = snapshot(workspace);
    const view = prepareIsolatedWorkspace(workspace, { env: {}, maxScanEntries: 4 });
    try {
      expect(readFileSync(path.join(view.workspace, "vendor", "lib.js"), "utf8")).toBe(
        "tracked vendor\n",
      );
      expect(existsSync(path.join(view.workspace, "vendor", "untracked-0.js"))).toBe(false);
      expect(view.omittedDirectories).toContain("vendor");
      expect(snapshot(workspace)).toEqual(before);
    } finally {
      view.cleanup();
    }
  });

  it("runs Git commands with auto-maintenance disabled", () => {
    const dir = temp();
    git(dir, "init", "-q");
    expect(git(dir, "config", "--type=int", "--get", "gc.auto")).toBe("0");
    expect(git(dir, "config", "--type=bool", "--get", "maintenance.auto")).toBe("false");
  });

  it("reports tracked symlinks omitted from skipped directories", () => {
    const dir = temp();
    write(path.join(dir, "src", "index.ts"), "app\n");
    write(path.join(dir, "vendor", "lib.js"), "tracked vendor\n");
    symlinkSync("/outside/absolute-target", path.join(dir, "vendor", "absolute-link"));
    symlinkSync("missing-target", path.join(dir, "vendor", "dangling-link"));
    git(dir, "init", "-q");
    git(
      dir,
      "add",
      "src/index.ts",
      "vendor/lib.js",
      "vendor/absolute-link",
      "vendor/dangling-link",
    );
    git(dir, "commit", "-qm", "commit tracked symlinks");
    const before = snapshot(dir);

    const view = prepareIsolatedWorkspace(dir, { env: {} });
    try {
      expect(readFileSync(path.join(view.workspace, "vendor", "lib.js"), "utf8")).toBe(
        "tracked vendor\n",
      );
      expect(existsSync(path.join(view.workspace, "vendor", "absolute-link"))).toBe(false);
      expect(existsSync(path.join(view.workspace, "vendor", "dangling-link"))).toBe(false);
      expect(view.omittedDirectories).toContain("vendor");
      const warning = hiddenCredentialsWarning(view.hidden, view.omittedDirectories);
      expect(warning).toContain("vendor");
      expect(snapshot(dir)).toEqual(before);
    } finally {
      view.cleanup();
    }
  });
});

describe("known hidden diff paths", () => {
  it("filters ordinary-named paths from changed files and diffs", () => {
    const diff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/vertex-creds.json b/vertex-creds.json",
      "--- /dev/null",
      "+++ b/vertex-creds.json",
      "@@ -0,0 +1 @@",
      "+VERTEX_SECRET=must-not-leak",
    ].join("\n");
    const filtered = filterCredentialDiff(diff, ["vertex-creds.json"]);
    expect(filtered).toContain("src/app.ts");
    expect(filtered).not.toContain("vertex-creds.json");
    expect(filtered).not.toContain("must-not-leak");
    expect(findCredentialPathsInDiff(diff, ["vertex-creds.json"]).map((entry) => entry.path)).toEqual([
      "vertex-creds.json",
    ]);
    expect(
      findCredentialPaths(["vertex-creds.json"], ["vertex-creds.json"])[0]?.reason,
    ).toContain("hidden workspace credential file");
  });
});

describe("isolated host requirement", () => {
  it("rejects non-Linux hosts with the documented fallback", () => {
    for (const platform of ["darwin", "win32", "freebsd"] as NodeJS.Platform[]) {
      expect(() => assertIsolatedHost(platform)).toThrow(AssayError);
      try {
        assertIsolatedHost(platform);
      } catch (error) {
        expect((error as AssayError).code).toBe("CONFIG_INVALID");
        expect((error as AssayError).message).toContain("embedded");
      }
    }
    expect(() => assertIsolatedHost("linux")).not.toThrow();
  });
});

describe("engine integration", () => {
  it("mounts a filtered view, warns with paths only, and tells every reading stage", async () => {
    const dir = temp();
    write(path.join(dir, ".env.development"), "ASSAY_SECRET=must-not-reach-model");
    write(path.join(dir, ".env.example"), "EXAMPLE=1");
    write(path.join(dir, "vertex-creds.json"), "VERTEX_SECRET=vertex-secret-value");
    write(path.join(dir, "node_modules", "pkg", "index.js"), "untracked module\n");
    write(path.join(dir, "src", "app.ts"), "const ok = true;\n");
    const before = snapshot(dir);
    const diff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -0,0 +1 @@",
      "+const ok = true;",
      "diff --git a/.env.development b/.env.development",
      "--- /dev/null",
      "+++ b/.env.development",
      "@@ -0,0 +1 @@",
      "+ASSAY_SECRET=must-not-reach-model",
      "diff --git a/vertex-creds.json b/vertex-creds.json",
      "--- /dev/null",
      "+++ b/vertex-creds.json",
      "@@ -0,0 +1 @@",
      "+VERTEX_SECRET=vertex-secret-value",
    ].join("\n");
    const context = engineContext(diff, [
      { path: "src/app.ts", status: "added", additions: 1, deletions: 0, binary: false },
      {
        path: ".env.development",
        status: "added",
        additions: 1,
        deletions: 0,
        binary: false,
      },
      {
        path: "vertex-creds.json",
        status: "added",
        additions: 1,
        deletions: 0,
        binary: false,
      },
    ]);
    const config = isolatedConfig({ suggestions: { enabled: true } });
    const draft = {
      criterion: "correctness",
      severity: "major",
      title: "Changed line needs attention",
      body: "The changed line is suspicious.",
      confidence: 0.9,
      anchor: { path: "src/app.ts", startLine: 1, endLine: 1, side: "RIGHT" },
      evidence: [],
      suggestion: null,
    };
    const prompts: Record<string, string[]> = {};
    const state = { closed: false };
    const outputs = {
      finder: [draft],
      verifier: {
        verdict: "confirmed",
        reason: "confirmed by code",
        confidence: 0.9,
        evidence: [],
      },
      suggester: { decision: "none", reason: "no safe replacement", suggestion: null },
      summarizer: { overview: "One issue found.", residualRisks: [] },
    };
    let seenConfig: FoundryConfig | undefined;
    let shadow: string | undefined;
    const warnings: string[] = [];
    const engine = createFoundryReviewEngine({
      create: async (resolved, foundryConfig) => {
        seenConfig = foundryConfig;
        const runtime = foundryConfig.runtime as {
          mode?: string;
          workspace?: { path?: string; readOnly?: boolean };
        };
        shadow = runtime.workspace?.path;
        expect(runtime.mode).toBe("isolated");
        expect(runtime.workspace?.readOnly).toBe(true);
        expect(shadow).toBeDefined();
        expect(shadow).not.toBe(dir);
        expect(existsSync(path.join(shadow!, ".env.development"))).toBe(false);
        expect(existsSync(path.join(shadow!, "vertex-creds.json"))).toBe(false);
        expect(existsSync(path.join(shadow!, "node_modules"))).toBe(false);
        expect(existsSync(path.join(shadow!, ".env.example"))).toBe(true);
        return fakeFoundry(resolved, outputs, prompts, state);
      },
    });

    const payload = parseReviewPayload(
      await onLinux(() =>
        engine.review(context, config, {
          workspace: dir,
          env: { GOOGLE_APPLICATION_CREDENTIALS: path.join(dir, "vertex-creds.json") },
          onWarning: (message) => warnings.push(message),
        }),
      ),
    );
    expect(seenConfig).toBeDefined();
    expect(payload.findings).toHaveLength(1);
    expect(state.closed).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(".env.development");
    expect(warnings[0]).toContain("vertex-creds.json");
    expect(warnings[0]).toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(warnings[0]).toContain("credential-shaped");
    expect(warnings[0]).toContain("node_modules");
    expect(warnings[0]).toContain("omitted or filtered dependency/cache directories");
    expect(warnings[0]).not.toContain("must-not-reach-model");
    expect(warnings[0]).not.toContain("vertex-secret-value");
    expect(shadow).toBeDefined();
    expect(existsSync(shadow!)).toBe(false);
    expect(snapshot(dir)).toEqual(before);

    for (const agent of ["assay-finder", "assay-verifier", "assay-suggester"]) {
      const prompt = prompts[agent]?.[0] ?? "";
      expect(prompt).toContain(".env.development");
      expect(prompt).toContain("vertex-creds.json");
      expect(prompt).toContain("node_modules");
      expect(prompt).toContain("intentionally hidden");
      expect(prompt).toContain("omitted from the workspace view");
      expect(prompt).not.toContain("must-not-reach-model");
      expect(prompt).not.toContain("vertex-secret-value");
      expect(prompt).not.toContain("VERTEX_SECRET");
      expect(prompt).not.toContain("ASSAY_SECRET");
    }
    expect(prompts["assay-finder"]?.[0]).toContain("src/app.ts");
    expect(prompts["assay-summarizer"]).toHaveLength(1);
  });

  it("cleans up the filtered view and fails closed before any model call", async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const dir = temp();
    write(path.join(dir, ".env.development"), "SECRET=secret-value");
    write(path.join(dir, "src", "app.ts"), "const ok = true;\n");
    const config = isolatedConfig({ suggestions: { enabled: false } });
    const context = engineContext("", []);

    let created = false;
    let shadow: string | undefined;
    const bootFailure = createFoundryReviewEngine({
      create: async (_resolved, foundryConfig) => {
        created = true;
        shadow = (foundryConfig.runtime as { workspace?: { path?: string } }).workspace
          ?.path;
        expect(existsSync(shadow!)).toBe(true);
        throw new Error("container boot failed");
      },
    });
    await expect(
      onLinux(() => bootFailure.review(context, config, { workspace: dir, env: {} })),
    ).rejects.toMatchObject({ code: "REVIEW_FAILED" });
    expect(created).toBe(true);
    expect(shadow).toBeDefined();
    expect(existsSync(shadow!)).toBe(false);

    const unreadable = path.join(dir, "unreadable.txt");
    write(unreadable, "content");
    chmodSync(unreadable, 0o000);
    let scanCreated = false;
    const maskingFailure = createFoundryReviewEngine({
      create: async () => {
        scanCreated = true;
        throw new Error("must not create");
      },
    });
    try {
      await expect(
        onLinux(() =>
          maskingFailure.review(context, config, { workspace: dir, env: {} }),
        ),
      ).rejects.toMatchObject({ code: "CONFIG_INVALID" });
      expect(scanCreated).toBe(false);
    } finally {
      chmodSync(unreadable, 0o644);
    }
  });

  it("tells verifier and suggester prompts which paths are hidden", () => {
    const hidden = [{ path: ".env.development", reason: "environment file" }];
    const config = isolatedConfig();
    const context = loadContext({ fixture, limits: limitsSchema.parse({}) });
    const finder = finderPrompt(contextForPrompt(context, hidden), config, 1, 1);
    expect(finder).toContain(".env.development");
    const draft = {
      criterion: "correctness",
      severity: "major" as const,
      title: "Issue",
      body: "Body",
      confidence: 0.9,
      anchor: { path: "src/fetch.ts", startLine: 24, endLine: 24, side: "RIGHT" as const },
      evidence: [],
      suggestion: null,
    };
    const verifier = verifierPrompt(draft, "verify", config, hidden);
    expect(verifier).toContain(".env.development");
    const finding: Finding = findingSchema.parse({ ...draft, id: "F-0123456789ab" });
    const suggestion = suggestionPrompt({
      finding,
      candidate: null,
      diffExcerpt: "",
      styleContext: "",
      config,
      hiddenFiles: hidden,
    });
    expect(suggestion).toContain(".env.development");
  });
});

describe("runtime.containerCommand configuration", () => {
  it("requires isolated mode", () => {
    const dir = temp();
    const file = path.join(dir, "config.json");
    write(
      file,
      JSON.stringify({
        version: 1,
        model: { provider: "test", model: "test-model" },
        runtime: { containerCommand: "podman" },
      }),
    );
    expect(() => loadConfig(file, dir)).toThrow(AssayError);
  });

  it("accepts containerCommand in isolated mode", () => {
    const dir = temp();
    const file = path.join(dir, "config.json");
    write(
      file,
      JSON.stringify({
        version: 1,
        model: { provider: "test", model: "test-model" },
        runtime: { mode: "isolated", containerCommand: "podman" },
      }),
    );
    const loaded = loadConfig(file, dir);
    expect(loaded.config.runtime.containerCommand).toBe("podman");
  });
});
