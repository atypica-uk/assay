# Provider setup

Assay passes model references to Foundry. A model reference is
`provider/model` (plus an optional `@variant` on the command line) using the
fields documented in [Configuration](configuration.md#model-references).

## Current support

The current engine runs in **embedded mode**. It can use providers that
Foundry's embedded OpenCode runtime supports, configured with the provider's
standard credential environment variable. Common examples:

| Provider id | Typical environment variable | Notes |
| --- | --- | --- |
| `anthropic` | `ANTHROPIC_API_KEY` | Used by `assay.example.json`. |
| `openai` | `OPENAI_API_KEY` | Use a model id known to the embedded runtime. |
| `openrouter` | `OPENROUTER_API_KEY` | OpenAI-compatible models through the OpenRouter provider. |
| `google` | `GOOGLE_GENERATIVE_AI_API_KEY` | Gemini models through the Google provider. |
| `mistral` | `MISTRAL_API_KEY` | Mistral models. |
| `ollama` | none required by default | Local models; the model must support tool calling and be visible to OpenCode. |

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

## Variants and model metadata

Explicit variants are validated before any model call:

```json
{
  "model": {
    "provider": "anthropic",
    "model": "claude-sonnet-4-5",
    "variant": "high"
  },
  "modelMetadata": {
    "anthropic": [
      { "id": "claude-sonnet-4-5", "variants": ["high", "low"] }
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
isolated runtime and provider route land. The tracking issues are #15
(OpenAI-compatible route and usage accounting) and #16 (isolated read-only
runtime).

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
Streamed usage and cost reporting are covered by #15.

## Vertex

Vertex-hosted Anthropic models are tracked in #14. Foundry has a host-side
Vertex provider route that mints/refreshes OAuth credentials from application
default credentials (ADC) or workload identity federation on the host, but
Assay does not wire that route in the current embedded engine yet.

When #14 lands, the intended setup is:

- provider route `google-vertex-anthropic` with the regional or global Vertex
  endpoint;
- ADC or workload identity configured on the host (`GOOGLE_APPLICATION_CREDENTIALS`
  or a workload identity source), with a dedicated service account holding the
  narrowest Vertex AI role;
- exact Vertex model ids, limits and pricing in model metadata, with effort
  variants declared so unknown variants fail before the run;
- **isolated mode** on a Linux host with Docker/Podman, so credentials are
  minted on the host and never mounted into the agent;
- a live smoke check that reports non-zero usage/cost and confirms no
  credential file or token is visible to the agent.

Until then, a `google-vertex-anthropic` configuration is not a supported
provider route. See [Troubleshooting](troubleshooting.md#model-errors) for
`REVIEW_FAILED` diagnostics and [Security](security.md) for the credential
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
