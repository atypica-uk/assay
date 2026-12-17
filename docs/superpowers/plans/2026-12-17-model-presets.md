# Model Presets Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a top-level `modelPreset` that resolves per-stage model chains for the Anthropic family on embedded Anthropic and Vertex (embedded and isolated), with per-stage overrides, `validate-config` chain output and job-summary stage model attribution.

**Architecture:** A new `src/review/presets.ts` holds the preset table (family model ids), the runtime provider mapping and chain expansion. `src/config/config.ts` makes `model` optional, adds `modelPreset`, and rejects unknown presets / both fields / unservable runtimes. `src/review/profile.ts` uses the expanded chains as the base in `defaultChains`, keeping existing override precedence. Telemetry records actual per-stage models from Foundry run usage; `validate-config` and the job summary render per-stage chains/models.

**Tech Stack:** TypeScript (ESM), Zod 4, Vitest, Node 26.

**Spec:** `docs/superpowers/specs/2026-12-17-model-presets-design.md`

## Global Constraints

- Config errors use `AssayError` code `CONFIG_INVALID`; never call a model before failing.
- Presets: `anthropic/balanced` → find `claude-opus-5-5`, verify `claude-sonnet-5-5`, summarize `claude-haiku-5-5`; `anthropic/economy` → find `claude-sonnet-5-5`, verify `claude-sonnet-5-5`, summarize `claude-haiku-5-5`.
- Provider id: embedded runtime → `anthropic`; isolated runtime with `runtime.vertex` → `runtime.vertex.providerID ?? "vertex"`; isolated without `runtime.vertex` → unservable (`CONFIG_INVALID`, lists valid presets).
- `model` + `modelPreset` together → `CONFIG_INVALID`; neither → `CONFIG_INVALID`.
- Precedence: `--model` (all) > `levels.<level>.models.<stage>` > `review.modelChains.<stage>` > `verifierModel`/`summarizerModel` > preset/`model` base. Verification falls back to find chain; summarize falls back to preset/model base when no summarizer set.
- Docs test requires every schema leaf path in `docs/configuration.md` as `` `path` ``; keep the exact-field-path index updated.
- Model ids in docs/examples stay pinned to currently supported models (the existing `claude-sonnet-5-5` / `claude-opus-5-5` / `claude-haiku-5-5` naming used in `docs/providers.md`).
- Run `npm run typecheck && npm test && npm run docs-check` green before each commit.

## Review Focus

- `modelPreset` with `model` omitted but a stage override (`modelChains.find`, `verifierModel`, `levels.deep.models.verify`) set: only that stage changes, others stay on the preset — test in `test/profile.test.ts`.
- Unknown preset and preset on an isolated runtime without `runtime.vertex`: error lists valid choices and happens at config load (no model call) — test in `test/config.test.ts`.
- Isolated Vertex with custom `runtime.vertex.providerID` (`google-vertex`): preset chains resolve to that provider id — test in `test/profile.test.ts` / `test/foundry.test.ts`.
- `--model` with a preset set: replaces every stage — test in `test/profile.test.ts`.
- Fallback visibility: a stage run whose usage reports a different model than the first choice shows the model that ran in the job summary — test in `test/telemetry.test.ts` / `test/foundry.test.ts`.

---

### Task 1: Preset table and provider mapping (`src/review/presets.ts`)

**Files:**
- Create: `src/review/presets.ts`
- Create: `test/presets.test.ts`

**Interfaces:**
- Produces: `MODEL_PRESET_NAMES: readonly string[]`; `type ModelPresetName`; `type ModelPresetFamily = "anthropic"`; `interface ModelPresetDefinition { family: ModelPresetFamily; find: readonly string[]; verify: readonly string[]; summarize: readonly string[] }`; `MODEL_PRESETS: Record<ModelPresetName, ModelPresetDefinition>`; `function isModelPresetName(value: string): value is ModelPresetName`; `function presetFamilyProvider(runtime: { mode: "embedded" | "isolated"; vertex?: { providerID?: string } }, family: ModelPresetFamily): string | undefined` (undefined when unservable); `function resolvePresetChains(preset: ModelPresetName, runtime: { mode: "embedded" | "isolated"; vertex?: { providerID?: string } }): { find: AssayModel[]; verify: AssayModel[]; summarize: AssayModel[] }` throwing `AssayError` `CONFIG_INVALID` listing valid presets when unservable.

- [ ] **Step 1: Write failing tests** in `test/presets.test.ts`: table has `anthropic/balanced` and `anthropic/economy` with the model ids above; `resolvePresetChains("anthropic/balanced", { mode: "embedded" })` yields provider `anthropic` chains; isolated with `vertex: { project: "p", location: "global" }` yields provider `vertex`; custom `providerID: "google-vertex"` yields `google-vertex`; isolated without `vertex` throws `CONFIG_INVALID` whose message lists `anthropic/balanced, anthropic/economy`.
- [ ] **Step 2: Run** `npx vitest run test/presets.test.ts` → fails (module missing).
- [ ] **Step 3: Implement `src/review/presets.ts`** per the Interfaces block (model ids as family ids; map to `{ provider, model }`).
- [ ] **Step 4: Run** `npx vitest run test/presets.test.ts` → pass.
- [ ] **Step 5: Commit** `feat: add anthropic model preset table`.

### Task 2: Config schema (`src/config/config.ts`)

**Files:**
- Modify: `src/config/config.ts`
- Test: `test/config.test.ts`

**Interfaces:**
- Consumes: `isModelPresetName`, `MODEL_PRESET_NAMES`, `presetFamilyProvider` from `../review/presets.js`.
- Produces: `assayConfigSchema` with `model: modelSchema.optional()`, `modelPreset: z.enum(MODEL_PRESET_NAMES as [string, ...string[]]).optional()` (or equivalent giving a clear message listing choices), `superRefine` adding `CONFIG_INVALID` issues: `"Configure model or modelPreset (model is required without a preset)"` when neither; `"Set either model or modelPreset, not both"` when both; `"modelPreset \"<name>\" cannot be served by the configured runtime; valid presets: <list>"` when the preset family provider is undefined for `config.runtime`. Also export `modelPreset` in `AssayConfig` type via `z.infer` automatically.

- [ ] **Step 1: Write failing tests** in `test/config.test.ts`: preset without `model` loads (read back `config.modelPreset`); neither `model` nor `modelPreset` fails `CONFIG_INVALID` with message containing `modelPreset`; both fails with `either model or modelPreset`; unknown preset fails listing `anthropic/balanced`; isolated runtime (no vertex) + anthropic preset fails listing valid presets.
- [ ] **Step 2: Run** `npx vitest run test/config.test.ts` → new tests fail.
- [ ] **Step 3: Implement** in `src/config/config.ts`.
- [ ] **Step 4: Run** `npx vitest run test/config.test.ts` → pass.
- [ ] **Step 5: Commit** `feat: accept modelPreset in strict config`.

### Task 3: Profile resolution (`src/review/profile.ts`)

**Files:**
- Modify: `src/review/profile.ts`
- Test: `test/profile.test.ts`

**Interfaces:**
- Consumes: `resolvePresetChains` from `./presets.js`.
- Produces: `defaultChains(config)` base: if `config.modelPreset` set use `resolvePresetChains(modelPreset, config.runtime)` chains; else `[config.model!]` (guaranteed by schema, still guard with `invalid` if undefined). Then optional `review.modelChains` stage overrides; `verify` falls back to `verifierModel` else find chain; `summarize` falls back to `summarizerModel` else base (preset/model) summarize chain. Level override and `--model` logic unchanged. Preset chains go through `validateChain` (no variants, so variant checks unaffected). Note `validateReviewProfile` currently validates `["model", config.model]` — guard undefined when `model` optional.

- [ ] **Step 1: Add failing tests** in `test/profile.test.ts`: preset + no model resolves the 3 chains for embedded (`anthropic/${id}`); a `modelChains.verify` override replaces only verify, find/summarize stay on preset; `verifierModel` override replaces only verify; `levels.deep.models.find` replaces only find at deep level; `--model` override replaces all three; isolated + vertex resolves provider `vertex` and custom `providerID`; schema-rejected configs untouched.
- [ ] **Step 2: Run** `npx vitest run test/profile.test.ts` → new tests fail.
- [ ] **Step 3: Implement** in `profile.ts`.
- [ ] **Step 4: Run** `npx vitest run test/profile.test.ts` → pass, plus `npm run typecheck` (fix `model` optional references: `telemetry/config.ts` `addModel(models, config.model)` already accepts undefined; `src/cli/run.ts` validate-config line; `src/review/run.ts` type `LoadedConfig["config"]["model"]` for `modelOverride` → change to `AssayModel`).
- [ ] **Step 5: Commit** `feat: resolve stage chains from model presets`.

### Task 4: `validate-config` stage chains (`src/cli/run.ts`)

**Files:**
- Modify: `src/cli/run.ts`
- Test: `test/cli.test.ts`

**Interfaces:**
- Produces: `validate-config` stdout lines after `Workspace: <path>`: `Models:` then `  find: <chain>`, `  verify: <chain>`, `  summarize: <chain>` where `<chain>` is each entry formatted `provider/model` plus `@variant` when present, joined by `, `. With or without a preset. Existing test expecting `anthropic/claude-sonnet-5-5` still passes (appears under all three stages for `assay.example.json`).

- [ ] **Step 1: Add failing test** in `test/cli.test.ts`: config with `modelPreset: "anthropic/economy"` (no `model`) and `review.modelChains.verify` override → exit 0 and stdout contains `find: anthropic/claude-sonnet-5-5`, `verify: anthropic/claude-opus-5-5` (override), `summarize: anthropic/claude-haiku-5-5`; and a preset-only config shows all three stages.
- [ ] **Step 2: Run** `npx vitest run test/cli.test.ts` → new test fails.
- [ ] **Step 3: Implement** rendering in `validateConfig`.
- [ ] **Step 4: Run** → pass.
- [ ] **Step 5: Commit** `feat: print resolved stage model chains in validate-config`.

### Task 5: Per-stage model attribution and job summary (`src/telemetry/*`, `src/cli/run.ts`)

**Files:**
- Modify: `src/telemetry/collector.ts`, `src/telemetry/render.ts`, `src/telemetry/config.ts`
- Test: `test/telemetry.test.ts`, `test/foundry.test.ts`, `test/cli.test.ts`

**Interfaces:**
- `ReviewMetrics` gains `modelsByStage: { find: Record<string, number>; verify: Record<string, number>; summarize: Record<string, number> }` (also include `suggest` counts folded into `verify` since suggestion agent uses the verify set; simplest: map workflow/step to `find` (workflow `assay-find` step `finder-*`), `verify` (workflow `assay-find` step `verifier`, `assay-suggest`), `summarize` (workflow `assay-summary`)).
- `ReviewTelemetry.observeWorkflowEvent`: on `step.event` with `event.type === "run.completed"`, read `event.result.usage.model` (providerID/modelID, no variant) and attribute to stage from `workflowID`/`stepID`, normalized through `#modelLabel`. Store in `#stageModels`. `snapshot` returns `modelsByStage` sorted.
- `createTelemetryForConfig` allowed-models set already includes only `model`, `verifierModel`, `summarizerModel`, `modelChains`, `levels.models` — **must also include resolved preset chains** so preset labels aren't normalized to `other`. Resolve via `resolvePresetChains` when `config.modelPreset` is set (wrap in try; config validation guarantees servable after schema, but keep safe).
- `renderJobSummary(payload, snapshot)`: add `- **Models:** find=..., verify=..., summarize=...` line. For each stage, if `metrics.modelsByStage[stage]` non-empty use entries (sorted by count desc then name) formatted as `` `provider/model` `` (multiple if fallback), else use configured first chain head passed how? `renderJobSummary` only receives payload + snapshot — so the snapshot/metrics must carry the configured fallback: collector can be given configured chains via options? Simpler: `modelsByStage` is populated from runtime usage; when empty there is nothing to show from snapshot alone. Instead pass configured chains into `createTelemetryForConfig`→ collector option `configuredModels?: { find: AssayModel[]; verify: AssayModel[]; summarize: AssayModel[] }` and in `snapshot`, for any stage with no runtime attribution, attribute configured chain head(s) — no: that would lie about what ran. Better: `renderJobSummary(payload, snapshot)` gets optional third arg? Call sites: `src/cli/run.ts` `writeTelemetryOutputs(parsed, io, payload, snapshot)` — and tests call `renderJobSummary(review, snapshot)` with two args. Add optional `modelsByStage` fallback parameter: `renderJobSummary(payload, snapshot, options?)` where options `{ modelsByStage?: ResolvedChains }`; CLI passes the resolved profile's chains (from `resolveReviewProfile` in review()? The review run resolves profile inside engine; CLI has `config.config` (raw). CLI can compute resolved chains via `resolveReviewProfile(loaded.config)` — but `--model`/auto level? Use `resolveReviewProfile(config.config).config.review.modelChains`; acceptable for summary default. Even simpler: CLI passes `run.telemetry.metrics` already; only fallback needs chains. Add optional `fallbackModels?: { find: string[]; verify: string[]; summarize: string[] }` in a `renderJobSummaryOptions` param. When a stage has runtime models use them; else use fallback models (first head, formatted) when provided; else omit stage (`n/a`).)
- Keep existing tests passing: `renderJobSummary` with 2 args still works.

- [ ] **Step 1: Add failing tests**: `test/telemetry.test.ts` — feed `step.event` `run.completed` with `usage.model { providerID:"anthropic", modelID:"claude-haiku-5-5" }` in workflow `assay-summary` with allowedModels containing preset chains via `createTelemetryForConfig` on a preset config → `snapshot.metrics.modelsByStage.summarize` `{ "anthropic/claude-haiku-5-5": 1 }`; job summary contains `- **Models:**` and `` `anthropic/claude-haiku-5-5` `` (fallback visible); with configured fallback (second arg) and no runtime events, summary names the first chain head. `test/foundry.test.ts` — fake foundry script that emits `run.completed` with `usage.model` per agent for a preset config; assert `modelsByStage` assigned to find/verify/summarize. `test/cli.test.ts` — `GITHUB_STEP_SUMMARY` for a preset config (noop engine) includes `- **Models:**` with the preset's configured first model per stage.
- [ ] **Step 2: Run** the three files → new tests fail.
- [ ] **Step 3: Implement** collector/render/config changes + CLI passing fallback chains (`resolveReviewProfile(loaded.config).config.review.modelChains` from `review()` — pass into `writeTelemetryOutputs`).
- [ ] **Step 4: Run** `npm test` (also golden test: `metrics.models` unchanged shape; `modelsByStage` will appear in golden telemetry normalization? `normalizedTelemetry` includes `snapshot.metrics` wholesale → golden `expected/telemetry.json` will need `modelsByStage` added; run `npm run fixtures:update` and commit fixtures if only that changed. Review diff.)
- [ ] **Step 5: Commit** `feat: show per-stage models in job summary and telemetry`.

### Task 6: Docs, changelog, example

**Files:**
- Modify: `docs/configuration.md` (top-level `modelPreset` row; `model` required column → `conditional`; `model`/`modelPreset` cannot both; model references section preset explanation + table of presets and override rules; exact field path index add `modelPreset`; `validate-config` output description; minimal config note). `docs/providers.md` (preset provider mapping note). `docs/quickstart.md` / `docs/worked-example.md` (`validate-config` prints per-stage chains instead of primary model; mention preset). `README.md` configuration section mention preset. `CHANGELOG.md` add `## [Unreleased]` section with `### Added` entry for model presets including the preset model table (per issue: preset changes are listed in changelog). Check `scripts/check-release.mjs` expects top changelog version equals package version — it checks `topChangelogVersion !== version`; adding `## [Unreleased]` would break release check? Check script: `[...changelog.matchAll(/^## \[([^\]]+)\]/gm)][0]` — would be `Unreleased` → fails `release:check` in CI? CI doesn't run release:check, but `npm run check`/release build does. Keep release:check green: either put entry under `## [Unreleased]` and update check? Simpler: docs test may not run release:check; but release workflow runs `npm run check` (not release:check? it runs `npm run check` then release:check). Avoid breaking: add changelog entry under a new `## [Unreleased]` and fix `scripts/check-release.mjs` to skip Unreleased? That changes release script semantics — skip. Better: add the entry at top of `## [0.3.1]`? No—0.3.1 already released. Decide: add `## [Unreleased]` and update `check-release.mjs` to select the first versioned section (filter /^\d+\.\d+\.\d+$/) — test `test/release.test.ts` likely asserts failure on mismatch; verify tests still pass.)
- Test: `test/docs.test.ts` already enforces leaf paths; add a docs test asserting `docs/configuration.md` mentions both preset names and override rule? Optional.

- [ ] **Steps**: update docs; add changelog; run `npm run docs-check`, `npm test`, `npm run release:check`; commit `docs: document model presets and changelog entry`.

### Task 7: Final verification

- [ ] Run `npm run check` in worktree (`typecheck`, `test`, `build`, `docs-check`), `npm run test:fixtures`, `npm run release:check`, `node dist/cli.js validate-config --config assay.example.json`, `node dist/cli.js review --config assay.example.json --fixture fixtures/pr-basic --engine noop --dry-run`.
- [ ] Commit any fixture updates; push branch, open PR, watch CI green, request independent review, address concerns, merge.
