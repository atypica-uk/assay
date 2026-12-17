import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { AssayConfig } from "../config/config.js";
import {
  findingId,
  type Finding,
  type PolicyGateOutcome,
  type ReviewPayload,
  type ReviewVerdict,
  type Verification,
} from "../contracts/review.js";
import type {
  ChangedFile,
  FetchedFile,
  ReviewContext,
  SensitiveFile,
} from "../context/context.js";
import { detectSensitiveFiles, isAutomationPath } from "../context/risk.js";
import { AssayError } from "../errors.js";
import { formatIssues } from "../zodError.js";

/** A declarative policy condition. */
export type PolicyCondition =
  | { all: PolicyCondition[] }
  | { any: PolicyCondition[] }
  | { not: PolicyCondition }
  | { always: true }
  | { classifier: string }
  | { onlyClassifier: string }
  | { absentClassifier: string }
  | { condition: string }
  | { minFiles: number }
  | { minChangedLines: number }
  | { sensitivePaths: boolean }
  | { automation: boolean };

export interface AssayPolicy {
  version: 1;
  classifiers: Record<string, { paths: string[] }>;
  conditions: Record<string, PolicyCondition>;
  gate: {
    requestChanges?: PolicyCondition;
    comment?: PolicyCondition;
    approve?: PolicyCondition;
  };
}

/** The policy's effect on the final review verdict. */
export interface PolicyDecision {
  policyFile?: string;
  matchedRule?: "request_changes" | "comment" | "approve";
  policyVerdict?: ReviewVerdict;
  /** The host payload verdict before policy gate rules and safety clamps. */
  hostVerdict: ReviewVerdict;
  /** The host payload verdict with safety clamps applied and without gate rules. */
  ungatedVerdict: ReviewVerdict;
  clamps: string[];
  finalVerdict: ReviewVerdict;
}

export interface ApplyPolicyOptions {
  payload: ReviewPayload;
  context: ReviewContext;
  config: AssayConfig;
  /** Unused by the policy; kept for compatibility. The submitting identity is `actor`. */
  env?: NodeJS.ProcessEnv;
  /** The login of the account that submits the review, compared with the PR author. */
  actor?: string;
}

export interface PolicyResult {
  payload: ReviewPayload;
  decision: PolicyDecision;
}

const policyName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "must be a lowercase id");

const relativeGlob = z
  .string()
  .min(1)
  .max(300)
  .refine((value) => !path.isAbsolute(value), "must be a relative glob")
  .refine(
    (value) => !value.split("/").includes("..") && !value.includes("\\"),
    "must not contain traversal or backslashes",
  );

const conditionSchema: z.ZodType<PolicyCondition> = z.lazy(() =>
  z.union([
    z.strictObject({ all: z.array(conditionSchema).min(1).max(20) }),
    z.strictObject({ any: z.array(conditionSchema).min(1).max(20) }),
    z.strictObject({ not: conditionSchema }),
    z.strictObject({ always: z.literal(true) }),
    z.strictObject({ classifier: policyName }),
    z.strictObject({ onlyClassifier: policyName }),
    z.strictObject({ absentClassifier: policyName }),
    z.strictObject({ condition: policyName }),
    z.strictObject({ minFiles: z.number().int().min(0).max(1_000_000) }),
    z.strictObject({ minChangedLines: z.number().int().min(0).max(10_000_000) }),
    z.strictObject({ sensitivePaths: z.boolean() }),
    z.strictObject({ automation: z.boolean() }),
  ]) as z.ZodType<PolicyCondition>,
);

const policySchema = z.strictObject({
  version: z.literal(1),
  classifiers: z.record(policyName, z.strictObject({ paths: z.array(relativeGlob).min(1).max(100) })).optional(),
  conditions: z.record(policyName, conditionSchema).optional(),
  gate: z
    .strictObject({
      requestChanges: conditionSchema.optional(),
      comment: conditionSchema.optional(),
      approve: conditionSchema.optional(),
    })
    .optional(),
});

function invalid(message: string, cause?: unknown): never {
  throw new AssayError({ code: "POLICY_INVALID", message, cause });
}

function validateCondition(
  condition: PolicyCondition,
  classifiers: ReadonlySet<string>,
  conditions: ReadonlyMap<string, PolicyCondition>,
  stack: readonly string[],
): void {
  if ("all" in condition) {
    for (const entry of condition.all) validateCondition(entry, classifiers, conditions, stack);
    return;
  }
  if ("any" in condition) {
    for (const entry of condition.any) validateCondition(entry, classifiers, conditions, stack);
    return;
  }
  if ("not" in condition) {
    validateCondition(condition.not, classifiers, conditions, stack);
    return;
  }
  if ("classifier" in condition) {
    if (!classifiers.has(condition.classifier)) {
      invalid(`Policy references unknown classifier "${condition.classifier}"`);
    }
    return;
  }
  if ("onlyClassifier" in condition) {
    if (!classifiers.has(condition.onlyClassifier)) {
      invalid(`Policy references unknown classifier "${condition.onlyClassifier}"`);
    }
    return;
  }
  if ("absentClassifier" in condition) {
    if (!classifiers.has(condition.absentClassifier)) {
      invalid(`Policy references unknown classifier "${condition.absentClassifier}"`);
    }
    return;
  }
  if ("condition" in condition) {
    const name = condition.condition;
    if (!conditions.has(name)) {
      invalid(`Policy references unknown condition "${name}"`);
    }
    if (stack.includes(name)) {
      invalid(`Policy conditions contain a cycle: ${[...stack, name].join(" -> ")}`);
    }
    validateCondition(conditions.get(name)!, classifiers, conditions, [...stack, name]);
  }
}

/** Parses and validates a structured policy file fetched from the base ref. */
export function parsePolicyFile(file: FetchedFile): AssayPolicy {
  if (file.truncated) {
    invalid(
      `Policy file "${file.path}" was truncated during prefetch and cannot be evaluated safely`,
    );
  }
  let raw: unknown;
  try {
    raw = parseYaml(file.content);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    invalid(`Policy file "${file.path}" is not valid JSON/YAML: ${detail}`, error);
  }
  const parsed = policySchema.safeParse(raw);
  if (!parsed.success) {
    invalid(
      `Policy file "${file.path}" is invalid:\n${formatIssues(parsed.error)
        .map((line) => `  ${line}`)
        .join("\n")}`,
    );
  }
  const classifiers = parsed.data.classifiers ?? {};
  const conditions = parsed.data.conditions ?? {};
  const conditionEntries = new Map(Object.entries(conditions));
  const classifierNames = new Set(Object.keys(classifiers));
  for (const [name, condition] of conditionEntries) {
    validateCondition(condition, classifierNames, conditionEntries, [name]);
  }
  const gate = parsed.data.gate ?? {};
  for (const condition of [gate.requestChanges, gate.comment, gate.approve]) {
    if (condition !== undefined) {
      validateCondition(condition, classifierNames, conditionEntries, []);
    }
  }
  return {
    version: 1,
    classifiers,
    conditions,
    gate,
  };
}

/** Loads the configured base-branch policy file from prefetched context. */
export function resolvePolicy(
  context: ReviewContext,
  config: AssayConfig,
): { policy?: AssayPolicy; policyFile?: string } {
  const policyFile = config.review.policyFile;
  if (policyFile === undefined) return {};
  const file = context.policyFiles?.find((entry) => entry.path === policyFile);
  if (file === undefined) {
    invalid(
      `Policy file "${policyFile}" is required by review.policyFile but was not found on the base branch`,
    );
  }
  return { policy: parsePolicyFile(file), policyFile };
}

interface Facts {
  files: readonly ChangedFile[];
  sensitiveFiles: readonly SensitiveFile[];
  changedLines: number;
  policy: AssayPolicy;
  stack: string[];
}

function classifierMatch(file: ChangedFile, patterns: readonly string[]): boolean {
  return [file.path, file.previousPath].some(
    (candidate) =>
      candidate !== undefined &&
      patterns.some((pattern) => path.matchesGlob(candidate, pattern)),
  );
}

function classifierPresent(facts: Facts, name: string): boolean {
  const patterns = facts.policy.classifiers[name]?.paths ?? [];
  return facts.files.some((file) => classifierMatch(file, patterns));
}

function evaluate(condition: PolicyCondition, facts: Facts): boolean {
  if ("all" in condition) return condition.all.every((entry) => evaluate(entry, facts));
  if ("any" in condition) return condition.any.some((entry) => evaluate(entry, facts));
  if ("not" in condition) return !evaluate(condition.not, facts);
  if ("always" in condition) return condition.always;
  if ("classifier" in condition) return classifierPresent(facts, condition.classifier);
  if ("onlyClassifier" in condition) {
    const patterns = facts.policy.classifiers[condition.onlyClassifier]?.paths ?? [];
    return (
      facts.files.length > 0 &&
      facts.files.every((file) => classifierMatch(file, patterns))
    );
  }
  if ("absentClassifier" in condition) {
    return !classifierPresent(facts, condition.absentClassifier);
  }
  if ("condition" in condition) {
    return evaluate(facts.policy.conditions[condition.condition]!, facts);
  }
  if ("minFiles" in condition) return facts.files.length >= condition.minFiles;
  if ("minChangedLines" in condition) {
    return facts.changedLines >= condition.minChangedLines;
  }
  if ("sensitivePaths" in condition) {
    return (facts.sensitiveFiles.length > 0) === condition.sensitivePaths;
  }
  if ("automation" in condition) {
    const automation = facts.files.some(
      (file) =>
        isAutomationPath(file.path) ||
        (file.previousPath !== undefined && isAutomationPath(file.previousPath)),
    );
    return automation === condition.automation;
  }
  return false;
}

const verdictRank: Record<ReviewVerdict, number> = {
  approve: 0,
  comment: 1,
  request_changes: 2,
};

function stricter(
  current: ReviewVerdict | undefined,
  candidate: ReviewVerdict,
): ReviewVerdict {
  if (current === undefined) return candidate;
  return verdictRank[candidate] > verdictRank[current] ? candidate : current;
}

/** Applies repository policy and non-overridable safety clamps to a payload. */
export function applyPolicy(options: ApplyPolicyOptions): PolicyResult {
  const { payload, context, config } = options;
  const { policy, policyFile } = resolvePolicy(context, config);
  const sensitiveFiles =
    context.sensitiveFiles ?? detectSensitiveFiles(context.files);
  const changedLines = context.files.reduce(
    (total, file) => total + file.additions + file.deletions,
    0,
  );
  const facts: Facts | undefined =
    policy === undefined
      ? undefined
      : {
          files: context.files,
          sensitiveFiles,
          changedLines,
          policy,
          stack: [],
        };

  let matchedRule: PolicyDecision["matchedRule"];
  let policyVerdict: ReviewVerdict | undefined;
  if (policy !== undefined && facts !== undefined) {
    const rules: Array<
      ["requestChanges" | "comment" | "approve", ReviewVerdict]
    > = [
      ["requestChanges", "request_changes"],
      ["comment", "comment"],
      ["approve", "approve"],
    ];
    for (const [key, verdict] of rules) {
      const condition = policy.gate[key];
      if (condition !== undefined && evaluate(condition, facts)) {
        matchedRule = verdict;
        policyVerdict = verdict;
        break;
      }
    }
  }

  const clamps: string[] = [];
  let floor: ReviewVerdict | undefined;
  if (payload.summary.blockingFindingIds.length > 0) {
    clamps.push("confirmed blocking findings require request_changes");
    floor = stricter(floor, "request_changes");
  }
  const unknown = payload.verifications.filter((entry) => entry.status === "unknown").length;
  if (unknown > 0) {
    clamps.push(`${unknown} unverified finding(s) require comment or stricter`);
    floor = stricter(floor, "comment");
  }
  const lowConfidence = payload.verifications.filter(
    (entry) => entry.status === "low_confidence",
  ).length;
  if (lowConfidence > 0) {
    clamps.push(`${lowConfidence} low-confidence confirmation(s) require comment or stricter`);
    floor = stricter(floor, "comment");
  }
  const lowCoverage: string[] = [];
  if ((context.degraded?.length ?? 0) > 0) lowCoverage.push("prefetch degraded");
  if (context.filesSkipped > 0) lowCoverage.push("files skipped");
  if (payload.summary.coverage.finders === 0) lowCoverage.push("no finder coverage");
  if (payload.summary.coverage.filesReviewed === 0) lowCoverage.push("no files reviewed");
  if (
    payload.summary.coverage.notes.some(
      (note) =>
        note.startsWith("finder ") || note.startsWith("verification failed:"),
    )
  ) {
    lowCoverage.push("stage failure");
  }
  if (lowCoverage.length > 0) {
    clamps.push(`low coverage (${lowCoverage.join(", ")}) requires comment or stricter`);
    floor = stricter(floor, "comment");
  }
  const actor = options.actor;
  if (
    actor !== undefined &&
    actor.trim() !== "" &&
    actor.toLowerCase() === context.pr.author.toLowerCase()
  ) {
    clamps.push("self-authored review cannot approve");
    floor = stricter(floor, "comment");
  }

  const hostVerdict = payload.summary.verdict;
  const requested = policyVerdict ?? hostVerdict;
  const finalVerdict = floor === undefined ? requested : stricter(requested, floor) ?? requested;
  const ungatedVerdict =
    floor === undefined
      ? hostVerdict
      : stricter(hostVerdict, floor) ?? hostVerdict;
  const policyOutcome =
    finalVerdict === hostVerdict
      ? undefined
      : {
          verdict: finalVerdict,
          ...(matchedRule === undefined ? {} : { rule: matchedRule }),
          ungatedVerdict,
          hostVerdict,
        };

  const findings = [...payload.findings];
  const verifications = [...payload.verifications];
  const blockingFindingIds = [...payload.summary.blockingFindingIds];
  if (finalVerdict === "request_changes" && blockingFindingIds.length === 0) {
    if (findings.length >= 200) {
      invalid("Policy selected request_changes but the findings limit (200) is already full");
    }
    const title = "Policy gate: request_changes";
    const id = findingId({ criterion: "policy", title, anchor: null });
    const finding: Finding = {
      id,
      criterion: "policy",
      severity: "major",
      title,
      body: `The repository policy gate selected request_changes${matchedRule === undefined ? "" : ` (rule: ${matchedRule})`}.`,
      confidence: 1,
      anchor: null,
      evidence: [
        {
          kind: "policy",
          detail: `Policy gate rule matched: ${matchedRule ?? "request_changes"}`,
        },
      ],
      suggestion: null,
    };
    const verification: Verification = {
      findingId: id,
      status: "confirmed",
      reason: `Policy rule "${matchedRule ?? "request_changes"}" matched`,
      evidence: [
        {
          kind: "policy",
          detail: `Policy gate rule matched: ${matchedRule ?? "request_changes"}`,
        },
      ],
      confidence: 1,
      verifiedBy: "assay-policy",
    };
    findings.push(finding);
    verifications.push(verification);
    blockingFindingIds.push(id);
  }

  const notes = [...payload.summary.coverage.notes];
  if (matchedRule !== undefined) notes.push(`policy gate: ${matchedRule}`);
  const clampChangedVerdict =
    rankRaised(hostVerdict, ungatedVerdict) || rankRaised(requested, finalVerdict);
  if (clampChangedVerdict) {
    notes.push(`policy clamp: ${clamps.join("; ")}`);
  }
  const nextPayload: ReviewPayload = {
    ...payload,
    findings,
    verifications,
    summary: {
      ...payload.summary,
      verdict: finalVerdict,
      ...(policyOutcome === undefined ? {} : { policy: policyOutcome }),
      blockingFindingIds,
      coverage: {
        ...payload.summary.coverage,
        notes: [...new Set(notes)].slice(0, 20),
      },
    },
  };
  return {
    payload: nextPayload,
    decision: {
      ...(policyFile === undefined ? {} : { policyFile }),
      ...(matchedRule === undefined ? {} : { matchedRule }),
      ...(policyVerdict === undefined ? {} : { policyVerdict }),
      hostVerdict,
      ungatedVerdict,
      clamps,
      finalVerdict,
    },
  };
}

function rankRaised(before: ReviewVerdict, after: ReviewVerdict): boolean {
  return verdictRank[after] > verdictRank[before];
}

/** One-line policy note for review bodies and job summaries, e.g. "policy gate; would have been: approve". */
export function formatPolicyOutcome(policy: PolicyGateOutcome): string {
  const gateChanged = policy.rule !== undefined && policy.ungatedVerdict !== policy.verdict;
  const clampChanged = policy.ungatedVerdict !== policy.hostVerdict;
  const label =
    gateChanged && clampChanged
      ? "policy gate and clamp"
      : gateChanged
        ? "policy gate"
        : "policy clamp";
  return `${label}; would have been: ${policy.hostVerdict.replace("_", " ")}`;
}

/** Formats CLI annotations for the final payload verdict and key findings. */
export function formatAnnotations(payload: ReviewPayload): string[] {
  const escapeMessage = (value: string): string =>
    value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  const escapeProperty = (value: string): string =>
    escapeMessage(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
  const level =
    payload.summary.verdict === "request_changes"
      ? "error"
      : payload.summary.verdict === "comment"
        ? "warning"
        : "notice";
  const verifications = new Map(
    payload.verifications.map((entry) => [entry.findingId, entry]),
  );
  const confirmed = payload.findings.filter(
    (finding) => verifications.get(finding.id)?.status === "confirmed",
  );
  const lines = [
    `::${level} title=Assay review (${payload.summary.verdict})::${escapeMessage(
      `${payload.summary.overview} (${confirmed.length} confirmed finding(s))`,
    )}`,
  ];
  const blocking = new Set(payload.summary.blockingFindingIds);
  for (const finding of confirmed.slice(0, 10)) {
    if (finding.anchor === null) continue;
    const findingLevel = blocking.has(finding.id) ? "error" : "warning";
    const properties = [
      `file=${escapeProperty(finding.anchor.path)}`,
      `line=${finding.anchor.startLine}`,
      `title=${escapeProperty(`${finding.severity}: ${finding.title}`)}`,
    ].join(",");
    lines.push(`::${findingLevel} ${properties}::${escapeMessage(finding.title)}`);
  }
  return lines;
}

/** Maps a final review verdict to the CLI exit code. */
export function verdictExitCode(verdict: ReviewVerdict): number {
  switch (verdict) {
    case "approve":
      return 0;
    case "comment":
      return 10;
    case "request_changes":
      return 20;
  }
}
