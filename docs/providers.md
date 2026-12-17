# Provider setup

Assay passes model references to Foundry. A model reference is
`provider/model` (plus an optional `@variant` on the command line) using the
fields documented in [Configuration](configuration.md#model-references).

## Current support

By default the engine runs in **embedded mode** and can use providers that
Foundry's embedded OpenCode runtime supports, configured with the provider's
standard credential environment variable. Isolated mode (`runtime.mode:
"isolated"`) supports the `runtime.vertex` plugin route described below.
Common embedded examples:

| Provider id | Typical environment variable | Notes |
| --- | --- | --- |
| `anthropic` | `ANTHROPIC_API_KEY` | Used by `assay.example.json`. |
| `openai` | `OPENAI_API_KEY` | Use a model id known to the embedded runtime. |
| `openrouter` | `OPENROUTER_API_KEY` | OpenAI-compatible models through the OpenRouter provider. |
| `google` | `GOOGLE_GENERATIVE_AI_API_KEY` | Gemini models through the Google provider. |
| `mistral` | `MISTRAL_API_KEY` | Mistral models. |
| `ollama` | none required by default | Local models; the model must support tool calling and be visible to OpenCode. |
| `google-vertex` | host ADC (`GOOGLE_APPLICATION_CREDENTIALS` or `gcloud auth application-default login`) | Vertex-hosted Claude models in the embedded runtime, e.g. `claude-sonnet-5-5`; also set `GOOGLE_CLOUD_PROJECT` and `VERTEX_LOCATION`. |

Set `provider.apiKeyEnv` to the environment variable name Assay should check
before starting Foundry. Assay checks presence only; Foundry reads the
credential in the host process. Never put a key in `assay.json`, a prompt, a
review payload or a workflow file. In the GitHub Action, pass it from a
repository secret through the job environment:

```yaml
env:
  ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
  GITHUB_TOKEN: ${{ github.token }}
```

Use a model id that the selected provider exposes and that supports the tool
surface needed by the review. Model ids and context/output limits are owned by
the provider and Foundry catalog; Assay's `modelMetadata` currently declares
variants for validation, not prices or context limits.

Example model ids in this repository are pinned to currently supported models.
When a provider retires a model, update `assay.example.json`, the examples in
these docs, and the config/CLI test expectations in the same change so a fresh
checkout does not hit a provider not-found error on its first call.

## Variants and model metadata

Explicit variants are validated before any model call:

```json
{
  "model": {
    "provider": "anthropic",
    "model": "claude-sonnet-5-5",
    "variant": "high"
  },
  "modelMetadata": {
    "anthropic": [
      { "id": "claude-sonnet-5-5", "variants": ["high", "low"] }
    ]
  }
}
```

- If a model reference has `variant`, `modelMetadata` must declare that
  provider and model id and list the variant. Otherwise configuration fails
  with `CONFIG_INVALID` before the runtime starts.
- `modelMetadata` entries are keyed by provider id and contain `id` plus
  optional `variants`; see [Configuration](configuration.md#provider-fields).
- Stage-specific chains (`review.modelChains`) can mix providers and variants;
  each chain is an ordered fallback list of up to 8 models.

## OpenAI-compatible backends

`provider.baseUrl` and `provider.includeUsage` are accepted by configuration
validation, including for a custom OpenAI-compatible backend, but the current
embedded engine rejects `provider.baseUrl` with `REVIEW_FAILED` until the
provider route lands. The tracking issue is #15 (OpenAI-compatible route and
usage accounting); isolated read-only execution has landed.

Until then, use a built-in OpenAI-compatible provider such as `openrouter`,
with its standard environment variable (`OPENROUTER_API_KEY`) and model id:

```json
{
  "model": { "provider": "openrouter", "model": "vendor/model-id" },
  "provider": { "apiKeyEnv": "OPENROUTER_API_KEY" }
}
```

The target custom-route configuration (not active yet) will point `model` at a
custom provider id, set `provider.baseUrl` to the trusted host endpoint, set
`provider.apiKeyEnv` to the bearer key environment variable, and declare
`modelMetadata` for its model ids and variants. The key remains host-side and
must never enter the agent environment, generated config, logs or metrics.
Streamed usage and cost reporting are covered by #15. Cost on routes whose
provider reports tokens without a price (such as isolated Vertex) is estimated
from token counts and model pricing; see
[Observability](observability.md#limitations) for the built-in price table,
`modelMetadata.<provider>[].pricing` overrides and the unknown-cost output.

## Vertex

Vertex-hosted Anthropic models are tracked in #14. In the **embedded** runtime
they run through OpenCode's `google-vertex` provider id, which lists Vertex
Claude models such as `claude-sonnet-5-5`, `claude-opus-5-5` and
`claude-fable-5-2`:

```json
{
  "model": {
    "provider": "google-vertex",
    "model": "claude-sonnet-5-5",
    "variant": "high"
  },
  "modelMetadata": {
    "google-vertex": [
      { "id": "claude-sonnet-5-5", "variants": ["default", "high"] }
    ]
  }
}
```

Set the project and region on the host (`GOOGLE_CLOUD_PROJECT`,
`VERTEX_LOCATION=global`) and authenticate with application default
credentials (ADC). `provider.apiKeyEnv` is optional for ADC. Declare
`modelMetadata` for every explicit variant: `validate-config` and `review`
reject unknown or undeclared variants with `CONFIG_INVALID` before any model
call.

`google-vertex-anthropic` is **not** a provider id in the embedded runtime. In
isolated mode the dedicated route is provided by
`@atypica/foundry-plugin-vertex`, which Assay wires when `runtime.mode` is
`isolated` and `runtime.vertex` is configured:

```json
{
  "model": { "provider": "vertex", "model": "claude-sonnet-5-5" },
  "runtime": {
    "mode": "isolated",
    "vertex": {
      "project": "my-project",
      "location": "global"
    }
  }
}
```

Instead of a single `model`, you can use an Anthropic model preset such as
`"modelPreset": "anthropic/balanced"`. In embedded mode a preset resolves to
the direct `anthropic` provider; in isolated Vertex mode it resolves to
`runtime.vertex.providerID` (default `vertex`). Embedded `google-vertex` users
should set an explicit `model` or `modelChains` with `provider: "google-vertex"`
instead. See [model presets](configuration.md#model-presets) for the preset
model table and override rules.

The plugin registers a route whose provider id defaults to `vertex`, supports
regional endpoints and ADC/Workload Identity Federation via
`google-auth-library`, mints tokens host-side and inherits `google-vertex`
catalog metadata for model limits, pricing and capabilities. Foundry rejects
provider-route plugins outside isolated mode, and Assay rejects
`runtime.vertex` unless `runtime.mode` is `isolated`. Live isolated runs on
Anthropic-on-Vertex (`claude-sonnet-5-5@default` with the `high` variant),
Gemini (`gemini-3.8-flash`) and a regional endpoint (`us-east5` with
`claude-sonnet-4-6@default`) pass through the proxy with the workspace mounted
read-only and no credentials in the agent container. GitHub Actions WIF token
exchanges, long-run token refresh before expiry and credential isolation under
WIF were also validated. Explicit per-stage guard allowlists and per-turn
capabilities are applied; optional brokered `github_api`/`http_get` tools are
configured per stage in isolated mode (`brokeredTools`). Other Vertex families
(MaaS/embeddings/tuned endpoints) are tracked in Foundry FUP-26, and wire-level
effort logging and token-accounting differences are tracked in Foundry #216 and
#217.

In GitHub Actions, `google-github-actions/auth` writes its credential file
(usually `gha-creds-*.json`) into the workspace and exports standard Google
credential environment variables; run it after checkout and before Assay.
Isolated mode hides those files and any workspace file referenced by
`GOOGLE_APPLICATION_CREDENTIALS`, `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` or
`GOOGLE_GHA_CREDS_PATH` from the agent while keeping them on the host for
Vertex token minting. See [Action](action.md#google-authentication-with-google-github-actionsauth)
for the workflow order and permissions. The embedded runtime shares the host
environment, so ADC files and host OpenCode plugins are readable by the agent;
the isolated mode credential boundary ships with isolated mode, and optional
brokered tools use the host-side plugin broker. See [Troubleshooting](troubleshooting.md#model-errors)
for `REVIEW_FAILED` diagnostics and [Security](security.md) for the credential
boundary.

## Credential checklist

- [ ] Put the provider key in the environment variable named by
      `provider.apiKeyEnv`, not in `assay.json`.
- [ ] Pass it to the GitHub Action from repository secrets; forks and
      Dependabot PRs do not receive ordinary repository secrets.
- [ ] Keep `provider.baseUrl` unset in embedded mode; use a built-in provider.
- [ ] Declare `modelMetadata` for every explicit variant.
- [ ] Never persist credentials into the checked-out workspace; use
      `persist-credentials: false` on checkout.
