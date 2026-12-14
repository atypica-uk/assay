import type { AssayConfig } from "../../config/config.js";
import { AssayError } from "../../errors.js";
import type { CriterionAsset } from "./types.js";
import { CRITERIA_V1, CRITERIA_VERSION } from "./v1/index.js";

export { CRITERIA_VERSION, CRITERIA_V1 };
export type { CriterionAsset };

/** The selected criterion assets and the version that provided them. */
export interface ResolvedCriteria {
  version: string;
  criteria: CriterionAsset[];
}

function invalid(message: string): never {
  throw new AssayError({ code: "CONFIG_INVALID", message });
}

/** Resolves built-in and repository-overridden criteria for a run. */
export function resolveCriteria(config: AssayConfig): ResolvedCriteria {
  const merged = new Map<string, CriterionAsset>();
  for (const asset of CRITERIA_V1) merged.set(asset.id, asset);

  const customIds = new Set<string>();
  for (const custom of config.review.customCriteria) {
    if (customIds.has(custom.id)) {
      invalid(`Duplicate custom criterion "${custom.id}"`);
    }
    customIds.add(custom.id);
    if (custom.exampleFinding.criterion !== custom.id) {
      invalid(
        `Custom criterion "${custom.id}" example finding must use criterion "${custom.id}"`,
      );
    }
    merged.set(custom.id, {
      id: custom.id,
      name: custom.name,
      summary: custom.summary,
      prompt: custom.prompt,
      severityGuidance: custom.severityGuidance,
      exampleFinding: custom.exampleFinding,
    });
  }

  if (config.review.criteria === undefined) {
    return { version: CRITERIA_VERSION, criteria: [...merged.values()] };
  }

  const selected: CriterionAsset[] = [];
  const seen = new Set<string>();
  for (const id of config.review.criteria) {
    if (seen.has(id)) invalid(`Duplicate review criterion "${id}"`);
    seen.add(id);
    const asset = merged.get(id);
    if (asset === undefined) {
      invalid(
        `Unknown review criterion "${id}"; use a built-in id or define it under review.customCriteria`,
      );
    }
    selected.push(asset);
  }
  return { version: CRITERIA_VERSION, criteria: selected };
}
