import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/config.js";
import type { ReviewPayload } from "../src/contracts/review.js";
import { createFoundryReviewEngine } from "../src/review/foundry/engine.js";
import { buildAgents } from "../src/review/foundry/workflow.js";
import { resolveReviewProfile } from "../src/review/profile.js";
import { runReview } from "../src/review/run.js";
import type { TelemetrySnapshot } from "../src/telemetry/collector.js";
import { createScriptedFoundry, type ScriptedModel } from "./helpers/scriptedFoundry.js";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const fixtureDir = path.join(repoRoot, "fixtures/pr-basic");
const expectedDir = path.join(fixtureDir, "expected");
const update = process.env.UPDATE_FIXTURES === "1";

function eventLine(event: unknown): string {
  const record = event as Record<string, unknown>;
  const type = String(record.type ?? "unknown");
  const workflow = record.workflowID === undefined ? "" : `:${String(record.workflowID)}`;
  if (type === "workflow.started" || type === "workflow.completed" || type === "workflow.failed") {
    return `${type}${workflow}`;
  }
  if (type === "parallel.started" || type === "parallel.completed") {
    return `${type}${workflow}:${String(record.parallelID ?? "")}`;
  }
  if (type.startsWith("forEach.")) {
    const index = record.index === undefined ? "" : `:${String(record.index)}`;
    return `${type}${workflow}:${String(record.forEachID ?? "")}${index}`;
  }
  if (type.startsWith("step.")) {
    const detail =
      type === "step.event"
        ? `:${String((record.event as { type?: unknown } | undefined)?.type ?? "")}`
        : "";
    return `${type}${workflow}:${String(record.stepID ?? "")}${detail}`;
  }
  if (type === "node.retrying" || type === "node.tolerated") {
    return `${type}${workflow}:${String(record.nodeID ?? "")}`;
  }
  return `${type}${workflow}`;
}

function normalizedEvents(events: readonly unknown[]): string[] {
  return events.map(eventLine).sort();
}

function normalizedTelemetry(snapshot: TelemetrySnapshot): unknown {
  return {
    metrics: snapshot.metrics,
    spans: snapshot.spans.map(({ name, status }) => ({ name, status })),
  };
}

function loadExpected<T>(name: string): T {
  return JSON.parse(readFileSync(path.join(expectedDir, name), "utf8")) as T;
}

function saveExpected(name: string, value: unknown): void {
  if (update) {
    writeFileSync(path.join(expectedDir, name), `${JSON.stringify(value, null, 2)}\n`, "utf8");
  }
}

describe("golden fixture review", () => {
  it("matches the expected payload, telemetry and normalized event trace", async () => {
    const script = JSON.parse(
      readFileSync(path.join(fixtureDir, "scripted-model.json"), "utf8"),
    ) as ScriptedModel;
    const loaded = loadConfig(path.join(fixtureDir, "assay.json"), repoRoot);
    const resolved = resolveReviewProfile(loaded.config);
    const agents = new Map(
      buildAgents(resolved.config).map((agent) => [agent.id, agent]),
    );
    const scripted = createScriptedFoundry(script, agents);
    const engine = createFoundryReviewEngine({ create: async () => scripted });
    const events: unknown[] = [];

    const result = await runReview({
      config: loaded,
      fixture: "fixtures/pr-basic",
      cwd: repoRoot,
      env: {},
      engine,
      onEvent: (event) => events.push(event),
    });

    const payload = JSON.parse(JSON.stringify(result.payload)) as ReviewPayload;
    const telemetry = JSON.parse(
      JSON.stringify(normalizedTelemetry(result.telemetry)),
    ) as unknown;
    const trace = normalizedEvents(events);

    saveExpected("payload.json", payload);
    saveExpected("telemetry.json", telemetry);
    saveExpected("events.json", trace);

    expect(payload).toEqual(loadExpected<ReviewPayload>("payload.json"));
    expect(telemetry).toEqual(loadExpected<unknown>("telemetry.json"));
    expect(trace).toEqual(loadExpected<string[]>("events.json"));
  });
});
