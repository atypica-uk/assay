import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "tsup";
import { describe, expect, it } from "vitest";
import { exitCli, flushStream, type FlushableStream } from "../src/cli/exit.js";
import { parseReviewPayload } from "../src/contracts/review.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

describe("cli exit", () => {
  it("waits for stdout and stderr writes before exiting", async () => {
    const order: string[] = [];
    const stream = (name: string): FlushableStream => ({
      write(_chunk, callback) {
        order.push(`${name}:write`);
        setTimeout(() => {
          order.push(`${name}:flushed`);
          callback?.();
        }, 5);
        return true;
      },
    });
    const exits: number[] = [];
    await exitCli(20, {
      stdout: stream("stdout"),
      stderr: stream("stderr"),
      exit: ((code: number): never => {
        exits.push(code);
        order.push("exit");
        return undefined as never;
      }) as (code: number) => never,
    });
    expect(exits).toEqual([20]);
    expect(order.indexOf("exit")).toBeGreaterThan(order.indexOf("stdout:flushed"));
    expect(order.indexOf("exit")).toBeGreaterThan(order.indexOf("stderr:flushed"));
    expect(process.exitCode).toBe(20);
    process.exitCode = 0;
  });

  it("resolves immediately for ended streams", async () => {
    await expect(flushStream({ writableEnded: true, write: () => true })).resolves.toBeUndefined();
  });

  it("exits promptly after a completed run despite lingering handles", async () => {
    const outDir = mkdtempSync(path.join(repoRoot, "node_modules", ".tmp-cli-smoke-"));
    const supportDir = mkdtempSync(path.join(tmpdir(), "assay-cli-smoke-"));
    try {
      await build({
        config: false,
        entry: ["src/cli.ts"],
        outDir,
        format: ["esm"],
        platform: "node",
        target: "node22",
        dts: false,
        clean: false,
        silent: true,
        splitting: false,
        sourcemap: false,
        minify: false,
      });
      const preload = path.join(supportDir, "linger.mjs");
      writeFileSync(preload, "setInterval(() => {}, 60_000);\n");
      const output = path.join(supportDir, "payload.json");
      const metrics = path.join(supportDir, "metrics.prom");
      const summary = path.join(supportDir, "summary.md");
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          pathToFileURL(preload).href,
          path.join(outDir, "cli.js"),
          "review",
          "--config",
          "assay.example.json",
          "--fixture",
          "fixtures/pr-basic",
          "--engine",
          "noop",
          "--dry-run",
          "--output",
          output,
          "--metrics",
          metrics,
        ],
        {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: 5_000,
          env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(10);
      const payload = parseReviewPayload(JSON.parse(result.stdout));
      expect(payload.summary.verdict).toBe("comment");
      expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(payload);
      expect(readFileSync(metrics, "utf8")).toContain(
        'assay_review_info{verdict="comment"} 1',
      );
      expect(readFileSync(summary, "utf8")).toContain("## Assay review: comment");
      expect(result.stderr).toContain("nothing submitted");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(supportDir, { recursive: true, force: true });
    }
  }, 30_000);
});
