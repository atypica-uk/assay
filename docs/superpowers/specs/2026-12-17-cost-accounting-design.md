# Cost accounting and unknown-cost reporting — design

Issue: [#112](https://github.com/atypica-uk/assay/issues/112)

## Intent

On the isolated Vertex route, Foundry reports token usage but cost arrives as
`0` (the agent runtime reports cost from provider responses; Vertex/Anthropic
over the route does not report a price, or reports zero), so Assay shows
`$0.0000` even for 154k tokens. A missing price must not read as free.

## Goals

- Estimate cost from reported tokens and the model's pricing when the runtime
  reports cost `0`/unreported: built-in catalog pricing for Anthropic models
  (and any configured `modelMetadata` pricing), using input / output / cache
  read / cache write token counts.
- When no price is known for a model that used tokens, report cost as
  **unknown** rather than `$0.0000` in: review body `Cost:` line, compact log
  line, job summary `Usage:` line, and `assay_review_cost_usd_total` (omit the
  metric rather than emit 0).
- Keep `usage.costUsd` numeric where possible for eval/telemetry compatibility;
  add `usage.costSource: "reported" | "estimated" | "unknown"` (and optional
  `usage.unpricedModels`) so consumers know whether the number is real.
  `costUsd` stays `0` for unknown only as an internal placeholder; display
  helpers use `costSource`.
- `limits.maxCostUsd` budget still uses reported cost; estimated cost can be
  used when reported cost is 0 (budget safety).
- Document the pricing table source, cache pricing and how to override with
  `modelMetadata` (pricing fields are not in `modelMetadataSchema` today, so
  add optional `pricing` there if cheap, or document the catalog fallback).

## Approaches

1. **Host-side estimate from token counts + model pricing** (picked). A pure
   `estimateCost(model, usage, pricing)` helper in Assay; prices from a small
   built-in Anthropic catalog table (input/output/cache read/write per million
   tokens, matched by model id) plus optional `modelMetadata.<provider>[].pricing`
   overrides; telemetry tracks tokens per model so a multi-model run costs each
   model's tokens at its own rate. Costs are summed; if any model with tokens
   has no price, the run cost is `unknown` (or lower-bound? no — unknown).
2. Ask Foundry/Vertex to return cost. Correct long-term, but the fix is in this
   repo now; Assay can still prefer reported non-zero cost when present.
3. Only change the display to "unknown" when 0. Cheapest, but loses the useful
   estimate and budget signal; rejected as sole fix (still done when unpriced).

## Decisions

- Prefer runtime-reported `cost > 0` (reported by provider); when the reported
  cost is `0` and tokens > 0, estimate from pricing; when no pricing exists for
  a token-using model, mark the run unknown and name the model(s).
- Pricing table: Anthropic published rates for `claude-opus-5-5` ($4/$20 per
  MTok, cache read $0.2, write $5), `claude-sonnet-5-5` ($2/$10, cache
  $0.1/$2.5), `claude-haiku-5-5` ($0.1/$0.5, cache $0.01/$0.125); unknown ids
  fall back to `modelMetadata` pricing or unknown. Tests assert the arithmetic.
- `usage.costSource` values: `reported` (runtime reported > 0),
  `estimated` (computed from pricing), `unknown` (tokens used, no price),
  `none` (no tokens). `costUsd` is 0 for `unknown`/`none`.
- Prometheus: emit `assay_review_cost_usd_total` only for `reported`/`estimated`;
  add `assay_review_cost_unknown` gauge (1 when unknown) or `cost_source` label
  on the metric? Prefer a separate `assay_review_cost_unknown` gauge = 1 to
  avoid changing the existing metric's labels.
- `usage.unpricedModels` lists model labels (provider/model) with tokens but no
  price, bounded like other labels.
- `Cost: unknown (no pricing for vertex/claude-…)` wording in the body and
  `cost unknown (no pricing for …)` in the log line; job summary
  `Usage: 154418 tokens, cost unknown (…)`.
- Token accounting per model: Foundry `run.completed` usage includes `model`
  and input/output/cache token fields; telemetry currently sums cost/tokens
  globally. Extend telemetry to accumulate tokens per model for estimation;
  when a run has no model attribution (fixtures), use the configured chain
  heads / single model.
