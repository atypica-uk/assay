import type { AssayModel } from "../config/config.js";
import { AssayError } from "../errors.js";

/** Model families a preset can name. Presets are named by family, not host. */
export type ModelPresetFamily = "anthropic";

/** One preset's model ids per review stage, in the preset family's namespace. */
export interface ModelPresetDefinition {
  family: ModelPresetFamily;
  find: readonly string[];
  verify: readonly string[];
  summarize: readonly string[];
}

/**
 * Shipped model presets. A preset changes only in an Assay release and is
 * listed in the changelog, so pinning an Assay version pins the preset.
 */
export const MODEL_PRESETS = {
  "anthropic/balanced": {
    family: "anthropic",
    find: ["claude-opus-5-5"],
    verify: ["claude-sonnet-5-5"],
    summarize: ["claude-haiku-5-5"],
  },
  "anthropic/economy": {
    family: "anthropic",
    find: ["claude-sonnet-5-5"],
    verify: ["claude-sonnet-5-5"],
    summarize: ["claude-haiku-5-5"],
  },
} as const satisfies Record<string, ModelPresetDefinition>;

/** Valid preset names, in documentation order. */
export const MODEL_PRESET_NAMES: readonly ModelPresetName[] = Object.freeze(
  Object.keys(MODEL_PRESETS) as ModelPresetName[],
);

/** One shipped preset name. */
export type ModelPresetName = keyof typeof MODEL_PRESETS;

/** True when `value` names a shipped preset. */
export function isModelPresetName(value: string): value is ModelPresetName {
  return Object.hasOwn(MODEL_PRESETS, value);
}

/** The runtime subset preset provider mapping depends on. */
export interface PresetRuntime {
  mode: "embedded" | "isolated";
  vertex?: { project?: string; location?: string; providerID?: string };
}

/**
 * Maps a preset's model family to the provider id the configured runtime
 * serves it with, or undefined when the runtime cannot serve that family.
 */
export function presetFamilyProvider(
  runtime: PresetRuntime,
  family: ModelPresetFamily,
): string | undefined {
  if (runtime.mode === "isolated") {
    if (runtime.vertex === undefined) return undefined;
    return runtime.vertex.providerID ?? "vertex";
  }
  if (family === "anthropic") return "anthropic";
  return undefined;
}

/** Ordered per-stage chains resolved from a preset for one runtime. */
export interface PresetChains {
  find: AssayModel[];
  verify: AssayModel[];
  summarize: AssayModel[];
}

function invalid(message: string): never {
  throw new AssayError({ code: "CONFIG_INVALID", message });
}

/** Expands a preset into provider-qualified stage chains for the runtime. */
export function resolvePresetChains(
  preset: ModelPresetName,
  runtime: PresetRuntime,
): PresetChains {
  if (!isModelPresetName(preset)) {
    invalid(
      `Unknown modelPreset "${String(preset)}"; valid presets: ${MODEL_PRESET_NAMES.join(", ")}`,
    );
  }
  const definition: ModelPresetDefinition = MODEL_PRESETS[preset];
  const provider = presetFamilyProvider(runtime, definition.family);
  if (provider === undefined) {
    invalid(
      `modelPreset "${preset}" cannot be served by the configured runtime; valid presets: ${MODEL_PRESET_NAMES.join(", ")}`,
    );
  }
  const chain = (models: readonly string[]): AssayModel[] =>
    models.map((model) => ({ provider, model }));
  return {
    find: chain(definition.find),
    verify: chain(definition.verify),
    summarize: chain(definition.summarize),
  };
}
