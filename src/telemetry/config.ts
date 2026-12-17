import type { AssayConfig, AssayModel, ModelChains } from "../config/config.js";
import { CRITERIA_V1 } from "../review/criteria/index.js";
import { resolvePresetChains } from "../review/presets.js";
import { ReviewTelemetry } from "./collector.js";

function addModel(set: Set<string>, model: AssayModel | undefined): void {
  if (model === undefined) return;
  set.add(
    `${model.provider}/${model.model}${model.variant === undefined ? "" : `@${model.variant}`}`,
  );
}

function addChains(set: Set<string>, chains: ModelChains | undefined): void {
  if (chains === undefined) return;
  for (const chain of [chains.find, chains.verify, chains.summarize]) {
    for (const model of chain ?? []) addModel(set, model);
  }
}

/** Creates a telemetry collector with labels bounded by configured criteria/models. */
export function createTelemetryForConfig(config: AssayConfig): ReviewTelemetry {
  const criteria = new Set(
    CRITERIA_V1.map((criterion) => criterion.id),
  );
  criteria.add("policy");
  for (const custom of config.review.customCriteria) criteria.add(custom.id);
  for (const id of config.review.criteria ?? []) {
    if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) criteria.add(id);
  }
  const models = new Set<string>();
  addModel(models, config.model);
  addModel(models, config.review.verifierModel);
  addModel(models, config.review.summarizerModel);
  addChains(models, config.review.modelChains);
  if (config.modelPreset !== undefined) {
    try {
      addChains(models, resolvePresetChains(config.modelPreset, config.runtime));
    } catch {
      // Schema validation rejects unservable preset/runtime pairs; stay safe
      // for hand-built configs that bypass it and fail later in resolution.
    }
  }
  for (const level of Object.values(config.review.levels ?? {})) {
    addChains(models, level?.models);
  }
  return new ReviewTelemetry({
    allowedCriteria: [...criteria],
    allowedModels: [...models],
  });
}
