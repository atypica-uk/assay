import { validateCapabilities, type CapabilitySet, type WorkflowContext } from "@atypica/foundry";
import { describe, expect, it } from "vitest";
import { assayConfigSchema } from "../src/config/config.js";
import { resolveReviewProfile } from "../src/review/profile.js";
import {
  buildAgents,
  buildFindWorkflow,
  buildSuggestionWorkflow,
  buildSummaryWorkflow,
  STAGE_GUARDS,
} from "../src/review/foundry/workflow.js";

function config(runtime?: Record<string, unknown>) {
  return resolveReviewProfile(
    assayConfigSchema.parse({
      version: 1,
      model: { provider: "test", model: "test-model" },
      ...(runtime === undefined ? {} : { runtime }),
    }),
  ).config;
}

const DENY_ALL = { action: "*", resource: "*", effect: "deny" };
const READ_ALLOW = ["read", "glob", "grep"].map((action) => ({
  action,
  resource: "*",
  effect: "allow",
}));

const context: Pick<WorkflowContext, "input"> = {
  input: { prompt: "Review pull request #42", directory: "/repo" },
};

describe("stage guard policy", () => {
  it("declares explicit deny-all allowlists for every agent", () => {
    const agents = buildAgents(config());
    const byId = new Map(agents.map((agent) => [agent.id, agent]));
    for (const id of ["assay-finder", "assay-verifier", "assay-suggester"]) {
      expect(byId.get(id)).toMatchObject({
        tools: ["read", "glob", "grep"],
        permissions: [DENY_ALL, ...READ_ALLOW],
      });
      expect(byId.get(id)?.permissions?.some((rule) => rule.effect === "deny" && rule.action !== "*")).toBe(false);
    }
    expect(byId.get("assay-summarizer")).toMatchObject({
      tools: [],
      permissions: [DENY_ALL],
    });
    expect(STAGE_GUARDS.finder.tools).toEqual(["read", "glob", "grep"]);
  });

  it("adds valid per-stage capabilities only in isolated mode", () => {
    const isolated = config({ mode: "isolated" });
    const find = buildFindWorkflow(isolated, "/repo");
    const finders = find.steps[0]!;
    expect(finders.type).toBe("parallel");
    if (finders.type !== "parallel") throw new Error("expected parallel finders");
    const finderCapabilities = finders.steps[0]!.capabilities;
    expect(typeof finderCapabilities).toBe("function");
    const resolvedFinder =
      typeof finderCapabilities === "function"
        ? finderCapabilities(context as WorkflowContext)
        : finderCapabilities;
    expect(resolvedFinder).toEqual({
      tools: ["read", "glob", "grep"],
      paths: ["/repo"],
      allowShell: false,
    });
    expect(validateCapabilities(resolvedFinder)).toEqual(resolvedFinder);

    const verification = find.steps[1]!;
    expect(verification.type).toBe("forEach");
    if (verification.type !== "forEach") throw new Error("expected forEach verification");
    const verifierStep = verification.steps[0]!;
    expect("capabilities" in verifierStep).toBe(true);
    const verifierCapabilities = (
      "capabilities" in verifierStep ? verifierStep.capabilities : undefined
    ) as CapabilitySet;
    expect(verifierCapabilities).toEqual({
      tools: ["read", "glob", "grep"],
      paths: ["/repo"],
      allowShell: false,
    });
    expect(validateCapabilities(verifierCapabilities)).toEqual(verifierCapabilities);

    const suggest = buildSuggestionWorkflow(isolated);
    const suggestions = suggest.steps[0]!;
    if (suggestions.type !== "forEach") throw new Error("expected forEach suggestions");
    const suggestStep = suggestions.steps[0]!;
    expect("capabilities" in suggestStep).toBe(true);
    const suggestCapabilities = "capabilities" in suggestStep ? suggestStep.capabilities : undefined;
    const resolvedSuggest =
      typeof suggestCapabilities === "function"
        ? suggestCapabilities(context as WorkflowContext)
        : suggestCapabilities;
    expect(resolvedSuggest).toEqual({
      tools: ["read", "glob", "grep"],
      paths: ["/repo"],
      allowShell: false,
    });

    const summary = buildSummaryWorkflow(isolated);
    const summarize = summary.steps[0]!;
    expect("capabilities" in summarize).toBe(true);
    const summaryCapabilities = "capabilities" in summarize ? summarize.capabilities : undefined;
    const resolvedSummary =
      typeof summaryCapabilities === "function"
        ? summaryCapabilities(context as WorkflowContext)
        : summaryCapabilities;
    expect(resolvedSummary).toEqual({
      tools: [],
      paths: ["/repo"],
      allowShell: false,
    });
  });

  it("omits capabilities in embedded mode so Foundry does not reject them", () => {
    const embedded = config();
    const find = buildFindWorkflow(embedded);
    const finders = find.steps[0]!;
    if (finders.type !== "parallel") throw new Error("expected parallel finders");
    expect("capabilities" in finders.steps[0]!).toBe(false);
    const verification = find.steps[1]!;
    if (verification.type !== "forEach") throw new Error("expected forEach verification");
    expect("capabilities" in verification.steps[0]!).toBe(false);

    const suggest = buildSuggestionWorkflow(embedded);
    const suggestions = suggest.steps[0]!;
    if (suggestions.type !== "forEach") throw new Error("expected forEach suggestions");
    expect("capabilities" in suggestions.steps[0]!).toBe(false);

    const summary = buildSummaryWorkflow(embedded);
    expect("capabilities" in summary.steps[0]!).toBe(false);
  });
});
