import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assayConfigSchema, loadConfig } from "../src/config/config.js";
import { AssayError } from "../src/errors.js";
import { createFoundryReviewEngine } from "../src/review/foundry/engine.js";
import {
  assertCleanWorkspace,
  assertIsolatedHost,
  findCredentialFiles,
} from "../src/review/preflight.js";

let root: string | undefined;

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function temp(): string {
  root = mkdtempSync(path.join(tmpdir(), "assay-preflight-"));
  return root;
}

function write(file: string, content = "secret-value"): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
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
    write(path.join(dir, "google_credentials.json"));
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
        "google_credentials.json",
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
    const outside = mkdtempSync(path.join(tmpdir(), "assay-preflight-outside-"));
    try {
      write(path.join(outside, ".env"));
      write(path.join(dir, "keep.txt"));
      symlinkSync(outside, path.join(dir, "linked"), "dir");
      expect(findCredentialFiles(dir)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses a dirty workspace before the agent starts, listing paths only", () => {
    const dir = temp();
    write(path.join(dir, ".env"), "ANTHROPIC_API_KEY=sk-super-secret-value");
    let thrown: unknown;
    try {
      assertCleanWorkspace(dir);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AssayError);
    const message = (thrown as AssayError).message;
    expect(message).toContain(".env");
    expect(message).toContain("environment file");
    // Contents never leak into the error.
    expect(message).not.toContain("sk-super-secret-value");
    expect((thrown as AssayError).code).toBe("CONFIG_INVALID");
  });

  it("accepts a clean workspace", () => {
    const dir = temp();
    write(path.join(dir, "src", "index.ts"));
    write(path.join(dir, ".env.example"));
    expect(() => assertCleanWorkspace(dir)).not.toThrow();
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
  it("fails closed on a credential-bearing workspace in isolated mode", async () => {
    const dir = temp();
    const config = assayConfigSchema.parse({
      version: 1,
      model: { provider: "test", model: "test-model" },
      runtime: { mode: "isolated" },
    });
    write(path.join(dir, ".env"));
    const engine = createFoundryReviewEngine({ skipProviderChecks: true });
    // On a non-Linux host the platform check rejects first; on Linux the
    // credential scan rejects. Both fail closed with CONFIG_INVALID before
    // any container or model work.
    await expect(
      engine.review(
        { pr: {} } as never,
        config,
        { workspace: dir, env: {} } as never,
      ),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID" });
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
