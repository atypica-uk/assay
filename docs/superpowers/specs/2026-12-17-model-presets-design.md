# Model presets for review stages — design

Issue: [#89](https://github.com/atypica-uk/assay/issues/89)

## Intent

Assay supports a different model per review stage through `review.modelChains`,
but there are no recommended combinations. Most users run one model for every
stage. A `modelPreset` gives a named, release-pinned combination of find,
verify and summarize models that works with direct Anthropic or with the
isolated Vertex route, with explicit stage settings still winning.

## Goals

- A configuration with a preset and no `model` validates and runs.
- A configuration with neither fails with `CONFIG_INVALID`.
- An unknown preset, one the configured runtime cannot serve, or both `model`
  and `modelPreset` fails with `CONFIG_INVALID` before any model call and lists
  the valid choices.
- Overriding one stage leaves the others on the preset.
- The same preset resolves correctly for direct Anthropic (embedded runtime)
  and isolated Vertex (including a custom `runtime.vertex.providerID`).
  Embedded `google-vertex` has no runtime configuration signal, so it keeps an
  explicit `model`/`modelChains`; this is a documented follow-up, not inferred
  from environment variables.
- `validate-config` shows the resolved chain for every stage, with or without
  a preset; the job summary shows the model that ran each stage.
- Docs list each preset's models per stage and explain how to override them.

## Non-goals

- Google or other model families (the evaluation harness can compare them
  first; the preset table is keyed by family so they can be added later).
- Presets that set effort `variant`s (models only; explicit settings can still
  set variants with `modelMetadata`).
- Changing default behavior when neither `model` nor `modelPreset` is set
  apart from the clearer error.

## Constraints and decisions

- **Two Anthropic presets only, for now.** They are the intended initial use
  case and work on Vertex. `anthropic/balanced`: find `claude-opus-5-5`,
  verify `claude-sonnet-5-5`, summarize `claude-haiku-5-5` (verify also covers
  suggestion authoring/vetting, as it does today). `anthropic/economy`: find
  `claude-sonnet-5-5`, verify `claude-sonnet-5-5`, summarize `claude-haiku-5-5`.
- **Presets are named by model family, not host.** A preset stores family
  model ids; resolution maps family → provider id from the runtime:
  - embedded runtime: `anthropic` (Anthropic family); embedded `google-vertex`
    is not inferred from environment variables and requires an explicit
    `model`/`modelChains` (documented in `docs/configuration.md#model-presets`
    and `docs/providers.md`);
  - isolated runtime with `runtime.vertex`: `runtime.vertex.providerID ??
    "vertex"` (the Vertex plugin route);
  - isolated runtime without `runtime.vertex`: not servable → `CONFIG_INVALID`
    listing the valid presets.
  Presets use ordered chains (`find`/`verify`/`summarize` arrays) so a preset
  can include fallbacks in future releases.
- **`model` + `modelPreset` together is rejected** with `CONFIG_INVALID`: either
  could reasonably be expected to win.
- **Precedence**: `--model` (all stages) > `review.levels.<level>.models.<stage>`
  > `review.modelChains.<stage>` > `review.verifierModel` /
  `review.summarizerModel` > preset (or `[model]`) > verification falls back to
  the find chain; summarization falls back to the preset/model base when no
  summarizer is set. Without a preset, behavior is unchanged.
- **`model` is optional** in the strict schema; a `superRefine` requires one of
  `model` or `modelPreset` and rejects both.
- **Presets are code, not config**: a preset change is a release change listed
  in the changelog, so pinning an Assay version pins the preset.

## Visibility

- `validate-config` replaces the single `Model:` line with a `Models:` block
  printing each stage's ordered chain (`provider/model[@variant]`, comma
  separated) for `find`, `verify` and `summarize`.
- Telemetry records the model each stage actually ran (from Foundry
  `run.completed` usage, so fallbacks show) in a new bounded
  `metrics.modelsByStage` map (`find` / `verify` / `summarize` → model counts).
  When no runtime usage model is reported (noop engine, scripted fixtures) the
  job summary falls back to the configured stage chain head. The job summary
  adds a `- **Models:**` line naming the models per stage; fallbacks are
  visible because the reported model is the one that ran.

## Approaches considered

1. **Static preset table in `profile.ts` with family → provider mapping**
   (chosen): small, testable, keeps all model resolution in the one place
   `buildFoundryConfig` already consumes; presets ship with the package.
2. **Preset expansion in the config schema**: schema cannot know the runtime
   mapping cleanly (`superRefine` would duplicate `profile.ts` precedence) and
   makes validation depend on runtime parsing order.
3. **External preset catalog fetched at runtime**: needs network, undermines
   "pinning an Assay version pins the preset", and adds a failure mode before
   model calls.

## Files

- `src/review/presets.ts` (new): preset definitions, family ids, provider
  mapping and chain resolution helpers.
- `src/config/config.ts`: `modelPreset` field, optional `model`, cross-field
  validation.
- `src/review/profile.ts`: fold preset chains into `defaultChains`; validate
  all configured chains as today.
- `src/telemetry/collector.ts`, `src/telemetry/config.ts`,
  `src/telemetry/render.ts`: per-stage model attribution and job summary line.
- `src/cli/run.ts`: `validate-config` stage chain output.
- `src/index.ts`: export preset helpers/types needed by library consumers.
- `docs/configuration.md`, `docs/providers.md`, `docs/quickstart.md`,
  `docs/worked-example.md`, `README.md`, `CHANGELOG.md`.
- Tests: `test/presets.test.ts` (new), `test/config.test.ts`,
  `test/profile.test.ts`, `test/cli.test.ts`, `test/telemetry.test.ts`,
  `test/foundry.test.ts`, `test/docs.test.ts` as needed.
