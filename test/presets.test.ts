import { describe, expect, it } from "vitest";
import { AssayError } from "../src/errors.js";
import {
  MODEL_PRESETS,
  MODEL_PRESET_NAMES,
  isModelPresetName,
  presetFamilyProvider,
  resolvePresetChains,
} from "../src/review/presets.js";

describe("model presets", () => {
  it("ships the two Anthropic presets with the documented models", () => {
    expect(MODEL_PRESET_NAMES).toEqual(["anthropic/balanced", "anthropic/economy"]);
    expect(MODEL_PRESETS["anthropic/balanced"]).toEqual({
      family: "anthropic",
      find: ["claude-opus-5-5"],
      verify: ["claude-sonnet-5-5"],
      summarize: ["claude-haiku-5-5"],
    });
    expect(MODEL_PRESETS["anthropic/economy"]).toEqual({
      family: "anthropic",
      find: ["claude-sonnet-5-5"],
      verify: ["claude-sonnet-5-5"],
      summarize: ["claude-haiku-5-5"],
    });
    expect(isModelPresetName("anthropic/balanced")).toBe(true);
    expect(isModelPresetName("google/balanced")).toBe(false);
  });

  it("maps only the anthropic family in embedded mode", () => {
    expect(presetFamilyProvider({ mode: "embedded" }, "anthropic")).toBe("anthropic");
    expect(
      presetFamilyProvider({ mode: "embedded" }, "google" as never),
    ).toBeUndefined();
  });

  it("resolves the Anthropic family to the direct provider in embedded mode", () => {
    expect(resolvePresetChains("anthropic/economy", { mode: "embedded" })).toEqual({
      find: [{ provider: "anthropic", model: "claude-sonnet-5-5" }],
      verify: [{ provider: "anthropic", model: "claude-sonnet-5-5" }],
      summarize: [{ provider: "anthropic", model: "claude-haiku-5-5" }],
    });
  });

  it("resolves the Anthropic family to the isolated Vertex provider id", () => {
    expect(
      resolvePresetChains("anthropic/balanced", {
        mode: "isolated",
        vertex: { project: "test-project", location: "global" },
      }),
    ).toEqual({
      find: [{ provider: "vertex", model: "claude-opus-5-5" }],
      verify: [{ provider: "vertex", model: "claude-sonnet-5-5" }],
      summarize: [{ provider: "vertex", model: "claude-haiku-5-5" }],
    });

    const custom = resolvePresetChains("anthropic/balanced", {
      mode: "isolated",
      vertex: { providerID: "google-vertex" },
    });
    expect(custom.find).toEqual([{ provider: "google-vertex", model: "claude-opus-5-5" }]);
  });

  it("rejects a preset the isolated runtime cannot serve and lists valid presets", () => {
    try {
      resolvePresetChains("anthropic/balanced", { mode: "isolated" });
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(AssayError);
      expect((error as AssayError).code).toBe("CONFIG_INVALID");
      expect((error as AssayError).message).toContain("anthropic/balanced, anthropic/economy");
    }
  });
});
