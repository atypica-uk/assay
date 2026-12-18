# Configuration reference

Assay reads a JSON or YAML file named by `--config` (default
`assay.json`). The file is validated with strict schemas before any model or
network call: unknown keys, missing required fields, wrong types and
out-of-range values fail with `CONFIG_INVALID`. `.json`, `.yaml` and `.yml`
extensions are accepted; other extensions also fail with `CONFIG_INVALID`.

All paths in the configuration are repository-relative where noted. The
configured `paths.workspace` path is resolved against the configuration file
directory. The CLI `--workspace <path>` flag overrides `paths.workspace` for one
`review` or `validate-config` run; relative override paths resolve against the
current working directory instead. Credentials are never stored in the
configuration: fields name environment variables or, for
`runtime.vertex.keyFilename`, host paths outside the workspace.

Run `assay validate-config --config assay.json` (optionally with
`--workspace <path>`) to validate a file and print the resolved workspace and
the resolved model chain for `find`, `verify` and `summarize`. With
`review.level: "auto"` the printed chains are the `standard` level, followed
by a note and any `review.levels.<level>.models` overrides (auto chooses a
level per PR at review time).

## Top-level fields

| Field | Required | Default | Description |
| --- | --- | --- | --- |
| `version` | yes | none | Contract version; must be the integer `1`. |
| `model` | one of `model`/`modelPreset` | none | Primary model reference used for every stage unless overridden. Set either `model` or `modelPreset`, not both. |
| `modelPreset` | one of `model`/`modelPreset` | none | Named combination of stage models shipped with Assay; see [model presets](#model-presets). |
| `modelMetadata` | no | omitted | Declared model variants, grouped by provider id. |
| `provider` | no | omitted | Provider route and credential environment settings. |
| `runtime` | no | `{"mode":"embedded"}` | Execution runtime mode and the isolated Vertex provider plugin settings. |
| `review` | no | defaults below | Review workflow, criteria, levels, policy and suggestion settings. |
| `limits` | no | defaults below | Hard run limits and prompt/prefetch bounds. |
| `github` | no | defaults below | GitHub API origin, token environment variable and prefetch toggles. |
| `brokeredTools` | no | disabled | Optional isolated-mode `github_api` and `http_get` host-brokered tools with per-stage repository/host scopes. |
| `paths` | no | defaults below | Workspace path resolution. |
| `access` | no | defaults below | Who may trigger a review. |
| `submit` | no | defaults below | Host-side submission and reconciliation behaviour. |

## Model references

`model`, each entry in `review.modelChains.<stage>`, `review.verifierModel` and
`review.summarizerModel` use the same strict object:

| Field | Required | Type and bounds | Description |
| --- | --- | --- | --- |
| `provider` | yes | string, 1–64 chars, `^[a-z0-9][a-z0-9._-]*$` | Provider id understood by the runtime, for example `anthropic` or `openrouter`. |
| `model` | yes | string, 1–200 chars | Provider model id, for example `claude-sonnet-5-5`. |
| `variant` | no | string, 1–100 chars | Effort/reasoning variant. Requires a matching declaration in `modelMetadata`. |

Model resolution:

- `review.modelChains.find` defaults to `[model]`, or the preset's find chain
  when `modelPreset` is set.
- `review.modelChains.verify` defaults to `[review.verifierModel]` when set,
  otherwise the preset's verify chain when `modelPreset` is set, otherwise the
  find chain.
- `review.modelChains.summarize` defaults to `[review.summarizerModel]` when
  set, otherwise the preset's summarize chain when `modelPreset` is set,
  otherwise `[model]`.
- Each chain has 1–8 entries and no duplicate
  `provider`/`model`/`variant` combinations. Entries are ordered fallback
  choices passed to Foundry as named model sets.
- `review.levels.<level>.models` replaces the corresponding stage chain.
- `--model provider/model[@variant]` replaces all stage chains for one local
  run.
- A configured `variant` must have `modelMetadata` for the provider and model,
  and the variant must be listed there. Missing metadata or an unknown variant
  fails with `CONFIG_INVALID`.

See [Provider setup](providers.md) for credentials and current provider limits.

### Model presets

`modelPreset` selects a released, named combination of models for the three
review stages, so a configuration does not need to spell out model ids per
stage. `model` is optional when `modelPreset` is set; setting both `model` and
`modelPreset` fails with `CONFIG_INVALID`, and setting neither fails the same
way.

| Preset | Find | Verify (and suggestion vetting) | Summarize |
| --- | --- | --- | --- |
| `anthropic/balanced` | `claude-opus-5-5` | `claude-sonnet-5-5` | `claude-haiku-5-5` |
| `anthropic/economy` | `claude-sonnet-5-5` | `claude-sonnet-5-5` | `claude-haiku-5-5` |

Presets are named by model family, not host, and resolve to the provider id
the configured runtime serves with:

- Embedded runtime: the direct `anthropic` provider.
- Isolated runtime with `runtime.vertex`: the Vertex plugin route,
  `runtime.vertex.providerID` (default `vertex`). A custom
  `runtime.vertex.providerID` is used as-is.
- Isolated runtime without `runtime.vertex`: the Anthropic preset cannot be
  served; configuration fails with `CONFIG_INVALID` and lists the valid
  presets.

Embedded mode always uses the direct `anthropic` provider id for the
Anthropic family. To run Anthropic on Vertex, use isolated mode with
`runtime.vertex` (above), or set an explicit `model`/`modelChains` with the
embedded `google-vertex` provider id as described in
[Provider setup](providers.md#vertex). Presets may include ordered fallbacks
(the shipped presets are single-model chains).

Override precedence, highest first:

- `--model provider/model[@variant]` replaces every stage for one local run.
- `review.levels.<level>.models.<stage>` replaces that stage for that level.
- `review.modelChains.<stage>` replaces that stage.
- `review.verifierModel` / `review.summarizerModel` replace the verify /
  summarize stage.
- The preset (or `model`) supplies the remaining stages.

An unknown preset, or one the configured runtime cannot serve, fails with
`CONFIG_INVALID` before any model call and lists the valid presets. Preset
model ids change only in an Assay release and are listed in the changelog, so
pinning an Assay version pins the preset.

Example:

```json
{
  "version": 1,
  "modelPreset": "anthropic/balanced",
  "runtime": {
    "mode": "isolated",
    "vertex": { "project": "my-project", "location": "global" }
  }
}
```

Override only the verifier while keeping the preset for find and summarize:

```json
{
  "version": 1,
  "modelPreset": "anthropic/economy",
  "review": {
    "verifierModel": { "provider": "anthropic", "model": "claude-opus-5-5" }
  }
}
```

## Runtime fields

| Field | Required | Default | Validation and current behaviour |
| --- | --- | --- | --- |
| `runtime.mode` | no | `embedded` | `embedded` or `isolated`. Isolated mode runs Foundry's read-only executor and mounts a filtered read-only workspace view for the agent; Linux with Docker/Podman is required. |
| `runtime.containerCommand` | no | `docker` | Container CLI executable used by isolated mode (for example `podman`). Requires `runtime.mode: "isolated"`. |
| `runtime.vertex` | no | omitted | Enables the `@atypica/foundry-plugin-vertex` provider route. Requires `runtime.mode: "isolated"`. |
| `runtime.vertex.project` | no | `GOOGLE_CLOUD_PROJECT` / `GCLOUD_PROJECT` | GCP project id. |
| `runtime.vertex.location` | no | `GOOGLE_CLOUD_LOCATION` / `GOOGLE_VERTEX_LOCATION` / `global` | Vertex region or `global`. |
| `runtime.vertex.providerID` | no | `vertex` | Provider id used by model references for the isolated route. Embedded mode uses OpenCode's `google-vertex` provider id natively. |
| `runtime.vertex.canonical` | no | `google-vertex` | OpenCode catalog provider id inherited for model metadata, limits and pricing. |
| `runtime.vertex.keyFilename` | no | application default credentials | Optional service-account key file. Must be an absolute host path outside the configured workspace; application default credentials are preferred. |

In isolated mode, credential-shaped files matching the name rules (`.env`,
`.env.development`, `.git-credentials`, `.netrc`, Google credential JSON,
`gha-creds-*.json` and similar high-confidence names) are omitted from the
filtered workspace view along with symlinks and hard links to them; workspace
files pointed to by `GOOGLE_APPLICATION_CREDENTIALS`,
`CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` or `GOOGLE_GHA_CREDS_PATH` are also
omitted regardless of filename, while placeholder files such as `.env.example`
remain. The host checkout is left unchanged, every agent stage
reads the filtered view, matching changed-file diff blocks are withheld, and a
warning lists hidden paths and omitted directories (never contents). Scan or masking failures fail
closed with `CONFIG_INVALID` before any model call. In dependency/cache-named
directories (`node_modules`, `vendor`, `target`, `.venv`, cache dirs and similar),
tracked files are included and filtered with the same credential rules when the
workspace is in a git worktree, while untracked dependency/cache content is
omitted; non-git workspaces or unavailable git metadata omit those directories
entirely. Omitted or filtered directories are named in the warning and agent
prompts.

## Provider fields

| Field | Required | Default | Validation and current behaviour |
| --- | --- | --- | --- |
| `provider.baseUrl` | no | omitted | Must be an `http://` or `https://` URL. Accepted by validation but rejected at run time with `REVIEW_FAILED` until the OpenAI-compatible provider route lands (#15). |
| `provider.apiKeyEnv` | no | omitted | Environment-variable name matching `^[A-Z][A-Z0-9_]*$`. If set, Assay checks that the variable is present and non-empty before starting Foundry; it never writes the value to config, prompts, payloads or logs. Use the provider's standard environment variable name for the embedded runtime. |
| `provider.includeUsage` | no | omitted | Boolean. Accepted for forward-compatible provider route configuration; not yet applied by the embedded engine (#15). |

`modelMetadata` is a map from provider id (1–64 chars, same pattern as
`provider`) to an array of up to 1,000 model declarations:

| Field | Required | Type and bounds | Description |
| --- | --- | --- | --- |
| `modelMetadata.<provider>[].id` | yes | string, 1–200 chars | Model id to match against `model.model`. |
| `modelMetadata.<provider>[].variants` | no | array of up to 100 strings, each 1–100 chars | Variants accepted for that model. |

Example:

```json
{
  "model": { "provider": "anthropic", "model": "claude-sonnet-5-5", "variant": "high" },
  "modelMetadata": {
    "anthropic": [{ "id": "claude-sonnet-5-5", "variants": ["high", "low"] }]
  },
  "provider": { "apiKeyEnv": "ANTHROPIC_API_KEY" }
}
```

## Review fields

| Field | Required | Default | Validation and behaviour |
| --- | --- | --- | --- |
| `review.level` | no | `standard` | One of `auto`, `quick`, `standard`, `deep`. Selects defaults for finders, findings cap, verification concurrency and some quick-mode limits. |
| `review.levels` | no | omitted | Per-level overrides for `quick`, `standard` and `deep`; see below. |
| `review.criteria` | no | all built-ins plus custom | Array of 1–32 unique criterion ids; each id is 1–64 lowercase characters matching `^[a-z0-9][a-z0-9-]*$`. Unknown or duplicate ids fail with `CONFIG_INVALID`. |
| `review.customCriteria` | no | `[]` | Up to 20 custom criterion assets that add or override built-in criteria; see [criteria](criteria.md). |
| `review.maxFindings` | no | level preset: `25` / `50` / `100` | Integer 1–200. Maximum findings requested per finder and kept after host dedupe. |
| `review.finders` | no | level preset: `1` / `2` / `4` | Integer 1–4. Number of independent finder steps. |
| `review.verifierConcurrency` | no | level preset: `2` / `4` / `8` | Integer 1–16. Maximum concurrent verification steps. |
| `review.modelChains` | no | derived from `model`/`modelPreset` and aliases | Object with optional `find`, `verify` and `summarize` chains; see model references. |
| `review.verifierModel` | no | find chain | Model reference used by verification (and suggestion vetting) when `review.modelChains.verify` is not set. |
| `review.verifyMode` | no | `verify` | `verify` checks whether the finding is real; `refute` asks the verifier to disprove it first. |
| `review.lowConfidenceThreshold` | no | `0.5` | Number 0–1. A completed confirmation with verifier confidence below this threshold becomes `low_confidence` (not `unknown`), cannot block, forces `comment`, and is not published. Refuted verdicts are unaffected by confidence; finder confidence does not downgrade a completed verifier verdict. |
| `review.summarizerModel` | no | `model` | Model reference used by the summary stage when `review.modelChains.summarize` is not set. |
| `review.policyFiles` | no | `[]` | Up to 20 repository-relative files read from the base ref as untrusted review policy context. Each path is 1–1024 chars, not absolute, with no `..` segment or backslash. |
| `review.policyFile` | no | omitted | Repository-relative structured policy file read from the base ref; see [policy](policy.md). Same path rules as `policyFiles`. |
| `review.reconcilePriorThreads` | no | `true` | Boolean. Correlate prior inline review threads with new findings; settled threads may be suppressed/replied/resolved. |
| `review.suggestions` | no | defaults below | Suggestion authoring and vetting settings. |

Level presets and `auto`:

- `quick`: 1 finder, 25 findings, concurrency 2; narrows limits to
  `maxTurns: 150`, `maxTokens: 1000000`, `maxCostUsd: 10` and
  `timeoutMs: 1350000`.
- `standard`: 2 finders, 50 findings, concurrency 4.
- `deep`: 4 finders, 100 findings, concurrency 8.
- `auto`: draft PRs choose `quick`; a sensitive path, more than 40 changed
  files or more than 150000 diff bytes chooses `deep`; PRs with at most 5
  files, at most 20000 diff bytes and no degraded prefetch choose `quick`;
  otherwise `standard`.
- Effective limits are the configured `limits` narrowed by the chosen level
  and its override. Level limits can only make a limit stricter, never larger.
  Explicit top-level `finders`, `maxFindings` and `verifierConcurrency` take
  precedence over level overrides.

### `review.levels.<level>`

`review.levels` is an object with optional `quick`, `standard` and `deep`
members. Each member contains only:

| Field | Required | Bounds | Description |
| --- | --- | --- | --- |
| `review.levels.<level>.finders` | no | integer 1–4 | Per-level finder count when top-level `finders` is unset. |
| `review.levels.<level>.maxFindings` | no | integer 1–200 | Per-level findings cap when top-level `maxFindings` is unset. |
| `review.levels.<level>.verifierConcurrency` | no | integer 1–16 | Per-level verifier concurrency when top-level value is unset. |
| `review.levels.<level>.limits` | no | subset of `limits` | Narrow-only limit overrides for this level. |
| `review.levels.<level>.models` | no | subset of `review.modelChains` | Stage chains replacing the top-level chains for this level. |

`review.levels.<level>.limits` accepts optional `maxFiles` (integer 1–5000),
`maxDiffBytes` (integer 1–20000000), `maxTurns` (integer 1–2000),
`maxTokens` (integer 1–20000000), `maxCostUsd` (number 0–1000) and
`timeoutMs` (integer 1000–86400000). `review.levels.<level>.models` accepts
optional `find`, `verify` and `summarize` chains under the same 1–8 entry rules
as `review.modelChains`.

### `review.suggestions`

| Field | Required | Default | Validation and behaviour |
| --- | --- | --- | --- |
| `review.suggestions.enabled` | no | `true` | Boolean. Enables suggestion authoring/vetting for eligible confirmed findings. |
| `review.suggestions.maxCount` | no | `10` | Integer 0–50. Maximum suggestions kept. |
| `review.suggestions.maxReplacementChars` | no | `4000` | Integer 1–20000. Maximum replacement text length. |
| `review.suggestions.concurrency` | no | `4` | Integer 1–16. Maximum concurrent suggestion steps. |

Accepted/verbatim replacements for confirmed anchored findings are posted as
committable GitHub `suggestion` blocks on the suggestion's exact new-side line
range when the diff validates it. Invalid ranges, marker sanitization or
comment truncation prevent a committable block; full suggestion text stays in
the payload.

### Custom criteria fields

`review.customCriteria[]` entries require all fields below. Built-in criteria
and selection rules are described in [criteria](criteria.md).

| Field | Required | Bounds |
| --- | --- | --- |
| `review.customCriteria[].id` | yes | 1–64 chars, `^[a-z0-9][a-z0-9-]*$` |
| `review.customCriteria[].name` | yes | 1–100 chars |
| `review.customCriteria[].summary` | yes | 1–200 chars |
| `review.customCriteria[].prompt` | yes | 1–4000 chars |
| `review.customCriteria[].severityGuidance` | yes | 1–1000 chars |
| `review.customCriteria[].exampleFinding` | yes | strict finding draft described below; its `criterion` must equal `id` |

`exampleFinding` contains `criterion` (1–100 chars), `severity` (`blocker`,
`major`, `minor` or `nit`), `title` (1–200), `body` (1–20000), `confidence`
(0–1), `anchor` (nullable object with relative `path` 1–1024 chars,
positive integer `startLine`, optional positive integer `endLine` at least
`startLine`, optional `side` `RIGHT` or `LEFT` defaulting to `RIGHT`),
`evidence` (array of up to 32 entries with `kind` one of `code`, `diff`,
`history`, `test`, `policy`, `docs`; `detail` 1–4000 chars; optional relative
`path`; optional positive integer `line`; defaults to `[]`) and optional
nullable `suggestion` (relative `path`, positive `startLine`, optional
`endLine` at least `startLine`, `replacement` up to 20000 chars, `rationale`
1–2000 chars; a suggestion path must match the finding anchor path when one is
present).

## Limits

`limits` bounds prefetch, prompt size and all model workflows. Stage budgets
are derived from these limits and cannot exceed them.

| Field | Required | Default | Bounds | Description |
| --- | --- | --- | --- | --- |
| `limits.maxFiles` | no | `200` | integer 1–5000 | Maximum changed files read from prefetch or fixture context. |
| `limits.maxDiffBytes` | no | `1000000` | integer 1–20000000 | Maximum diff bytes kept from prefetch or fixture context. |
| `limits.maxTurns` | no | `300` | integer 1–2000 | Maximum model turns per review budget. |
| `limits.maxTokens` | no | `2000000` | integer 1–20000000 | Maximum model tokens per review budget. |
| `limits.maxCostUsd` | no | `20` | number 0–1000 | Maximum reported model cost in USD per review budget. |
| `limits.timeoutMs` | no | `2700000` | integer 1000–86400000 | Maximum wall-clock review budget in milliseconds (default 45 minutes). |

Budget shares: find plus verify use 70% of the review budget (finders share
half of that, verification gets the rest), suggestion vetting uses 15%, and
summarization uses 15%. A single in-flight provider call can overshoot before
the next budget event. See [troubleshooting](troubleshooting.md) for
`BUDGET_EXCEEDED`-related failures.

## GitHub fields

| Field | Required | Default | Validation and behaviour |
| --- | --- | --- | --- |
| `github.apiUrl` | no | `https://api.github.com` | Must be an `http://` or `https://` URL. Fixed origin for host REST reads and writes; redirects are refused. |
| `github.graphqlUrl` | no | derived | Optional `http://` or `https://` URL used for GraphQL thread resolution. When omitted it is derived from `apiUrl` (`https://api.github.com/graphql` for GitHub.com). |
| `github.tokenEnv` | no | `GITHUB_TOKEN` | Environment-variable name matching `^[A-Z][A-Z0-9_]*$` holding the read/write token. |
| `github.prefetch` | no | object below | Optional prefetch reads. |

| Field | Required | Default | Description |
| --- | --- | --- | --- |
| `github.prefetch.template` | no | `true` | Read the PR template from the base ref when present. |
| `github.prefetch.linkedIssues` | no | `true` | Read closing/linked issues and recent comments. |
| `github.prefetch.priorThreads` | no | `true` | Read prior reviews, inline threads and replies. |

Optional prefetch failures are recorded in `context.degraded`; required PR
metadata, changed files and diff failures stop the run before model calls.

## Brokered tool fields

Brokered tools are optional, isolated-mode only, and loaded lazily from the
first-party Foundry plugins. A stage is enabled by its presence under `stages`;
omit a stage to keep it off. Enabling either plugin requires
`runtime.mode: "isolated"`, and `brokeredTools.github` requires the plugin's
fixed `https://api.github.com` origin.

Example:

```json
{
  "runtime": { "mode": "isolated" },
  "github": { "tokenEnv": "GITHUB_TOKEN" },
  "brokeredTools": {
    "github": {
      "stages": {
        "find": { "repositories": ["acme/app"] },
        "verify": { "repositories": ["acme/app"] },
        "suggest": {}
      }
    },
    "httpGet": {
      "stages": {
        "find": { "hosts": ["docs.example.com"] },
        "verify": { "hosts": ["schema.org"] }
      }
    }
  }
}
```

| Field | Required | Default | Validation and behaviour |
| --- | --- | --- | --- |
| `brokeredTools.github.stages.find.repositories[]` | no | `[]` | When the `find` stage object is present, finders receive `github_api`. Empty `repositories` allows the plugin's fixed read path allowlist across the token's accessible repositories; a non-empty list of `owner/name` entries restricts non-repository paths and other repositories. Writes stay disabled. |
| `brokeredTools.github.stages.verify.repositories[]` | no | `[]` | Same scope for verifiers (`verify` stage). |
| `brokeredTools.github.stages.suggest.repositories[]` | no | `[]` | Same scope for suggestion author/vetter runs (`suggest` stage). |
| `brokeredTools.httpGet.stages.find.hosts[]` | required when stage present | none | When the `find` stage object is present, finders receive `http_get`. Exact lowercase hostnames (no scheme, port, path or wildcard); the plugin enforces SSRF guards and bounds, and Assay refuses redirects (maxRedirects 0). |
| `brokeredTools.httpGet.stages.verify.hosts[]` | required when stage present | none | Same exact host allowlist for verifiers (`verify` stage). |
| `brokeredTools.httpGet.stages.suggest.hosts[]` | required when stage present | none | Same exact host allowlist for suggestion author/vetter runs (`suggest` stage). |

Because these first-party plugins accept host-process policy/audit callbacks,
and their 0.2.0 releases omit the sidecar descriptor fail-closed when callbacks
are configured, Assay sets Foundry's explicit `runtime.broker.mode: "host"`
compatibility option whenever `brokeredTools` is enabled. Foundry 0.2.17
defaults isolated mode to its sidecar broker and rejects callback-only plugin
descriptors in that mode; host mode remains valid because the plugins also
supply `execute`. The agent container remains isolated and networkless;
brokered handlers run in the trusted host process under the per-stage policy
until Foundry's narrowly typed declarative hooks replace those callbacks
(Foundry FUP-28).

In that host compatibility mode `http_get` still enforces the exact per-stage
host allowlist, redirect refusal and preflight rejection of private/reserved
addresses, but it does not pin the resolved address across the fetch (the
DNS-rebinding residual) and permits HTTP(S); Foundry sidecar mode would enforce
HTTPS-only and pinned-address SSRF/TLS controls in the host relay. Migrating
Assay to sidecar mode is tracked as FUP-7.

The GitHub tool uses the host-side GitHub-shaped token from
`github.tokenEnv`; a missing or non-GitHub token fails before Foundry starts.
`http_get` redirects are refused (`maxRedirects: 0`). Tool calls are
policy-checked per stage and recorded in the bounded `telemetry.toolAudits`
snapshot (method, path/URL without query or fragment/host, status, duration,
bytes, stage/run/call ids, policy decision and short error label; never tokens
or request/response bodies). Summarizers never receive brokered tools. Embedded
mode rejects `brokeredTools` configuration. `assay.json` is trusted repository
configuration: untrusted PRs should not control its brokered-tool or token-env
settings without branch/environment protections.

The GitHub and HTTP plugins are separate Foundry packages; Assay also exposes
them directly through [`docs/observability.md`](observability.md#adding-foundry-plugins)
when a library caller wants to compose additional Foundry plugins.

## Paths and Access

| Field | Required | Default | Validation and behaviour |
| --- | --- | --- | --- |
| `paths.workspace` | no | `.` | String 1–4096 chars resolved against the configuration file directory (absolute paths remain absolute). Overridden for one run by CLI `--workspace <path>`, whose relative path resolves from the current working directory. The resolved path must exist and be a directory. It is the checkout the review engine reads. |

For `--github` runs using the Foundry engine, Assay verifies on the host that
the effective workspace is a git worktree rooted at the workspace path, its
`HEAD` equals the prefetched PR `headSha`, and there are no uncommitted tracked
changes. A non-git directory, subdirectory, mismatched commit or dirty tracked
tree fails with `CONTEXT_INVALID` before Foundry starts or any model call.
`--allow-workspace-mismatch` prints a warning and continues for intentional
mismatches. Fixture, `--event` and `--engine noop` runs are not subject to this
check.

`access` controls whether a pull-request event may trigger a review:

| Field | Required | Default | Validation and behaviour |
| --- | --- | --- | --- |
| `access.publicRepositories` | no | `true` | Boolean. Allow reviews in public repositories. |
| `access.privateRepositories` | no | `true` | Boolean. Allow reviews in private repositories. |
| `access.forkPullRequests` | no | `false` | Boolean. Allow pull requests from forks. |
| `access.dependabot` | no | `false` | Boolean. Allow Dependabot pull requests through the normal identity rules; without an allowlist, `true` matches Dependabot directly. With a strict allowlist, include `dependabot[bot]` in `access.authors` to allow it. |
| `access.triggerLabels` | no | `[]` | Up to 50 label names, each 1–100 non-blank chars; matched case-insensitively against the label just added. A `pull_request` `labeled` event is accepted only when this list is non-empty and contains that label; all visibility, fork, Dependabot and identity rules still apply to the PR author. Default empty rejects `labeled` events. |
| `access.allowedAssociations` | no | `["OWNER", "MEMBER", "COLLABORATOR"]` | Up to 10 values from `OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, `NONE`, `MANNEQUIN`. Used only when no allowlist is configured. |
| `access.authors` | no | `[]` | Up to 200 logins, each 1–100 chars; matched case-insensitively. Any non-empty list switches to strict allowlist mode. |
| `access.organizations` | no | `[]` | Up to 50 organization logins, each matching `^[A-Za-z0-9-]+$`; requires organization membership read permission. |
| `access.teams` | no | `[]` | Up to 50 team names, each `org/team-slug` matching `^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$`; requires organization membership read permission. |

See [action and access policy](action.md#access-policy) for the decision rules.

## Submit fields

| Field | Required | Default | Validation and behaviour |
| --- | --- | --- | --- |
| `submit.display.cost` | no | `false` | Boolean. Show the total model cost (USD) in the collapsed `Review details` block of the posted body; shows `unknown (runtime reported no cost)` when tokens were used without a reported cost. |
| `submit.display.models` | no | `false` | Boolean. Show the model used per stage (`find`, `verify`, `summarize`) in `Review details`, falling back to the configured chain head when no runtime model was reported. |
| `submit.display.pipeline` | no | `false` | Boolean. Show pipeline counts in `Review details`: finders, candidate and merged counts derived from retained payload findings after `review.maxFindings` truncation (when finder sources merged), confirmed, low-confidence, unverified, refuted and reconciliation duplicates. |
| `submit.display.refuted` | no | `false` | Boolean. Show refuted candidate titles in a nested collapsed list in `Review details`, with finder attribution when `sources` are present. |
| `submit.display.held` | no | `false` | Boolean. Show low-confidence and unverified candidate titles in separate nested collapsed lists in `Review details`, with verifier confidence when present and finder attribution when `sources` are present. |
| `submit.display.confidence` | no | `false` | Boolean. Show the finding's confidence (and the verifier's when present) on each inline finding. |
| `submit.display.evidence` | no | `"collapsed"` | `"collapsed"`, `"open"` or `"hidden"`. Render inline finding evidence as a `<details>` block, visibly, or not at all. |
| `submit.display.category` | no | `true` | Boolean. Show the finding criterion on inline findings and non-inline body findings (`**minor** · correctness · <title>`). |
| `submit.display.coverageNotes` | no | `"body"` | `"body"` or `"summaryOnly"`. `summaryOnly` omits the body `Coverage` section; notes stay in the payload and job summary. |
| `submit.inlineComments` | no | `true` | Boolean. Post confirmed anchored findings as inline comments. Confirmed unanchored findings remain in the review body; refuted, unverified and low-confidence confirmation candidates are not published. |
| `submit.resolveThreads` | no | `true` | Boolean. Resolve unresolved Assay inline threads whose finding is no longer confirmed through GitHub GraphQL. |
| `submit.dismissStaleReviews` | no | `true` | Boolean. Dismiss previous superseded Assay reviews in `APPROVED` or `CHANGES_REQUESTED` state. |
| `submit.replaceRequestedReviewers` | no | `false` | Boolean. Remove existing reviewer requests before applying `reviewers`/`teams`. Leave off if humans also manage reviewer requests. |
| `submit.labels` | no | `[]` | Up to 50 label names, each 1–100 chars. Applied only when configured; requires `issues: write`. |
| `submit.reviewers` | no | `[]` | Up to 20 user logins, each 1–100 chars. |
| `submit.teams` | no | `[]` | Up to 20 team slugs, each matching `^[A-Za-z0-9._-]+$`. |

Submission runs only for a real `--github` run without `--dry-run`; local runs
without `--github` are dry-run only. Verdicts map to `APPROVE`, `COMMENT` or
`REQUEST_CHANGES`; writes are host-owned and idempotent. See
[GitHub Action](action.md#submission).

## Complete defaulted shape

[`assay.example.json`](../assay.example.json) is a valid configuration showing
the defaulted shape. A minimal configuration only needs:

```json
{
  "version": 1,
  "model": { "provider": "anthropic", "model": "claude-sonnet-5-5" }
}
```

## Exact field path index

Every leaf field accepted by the strict schema, in `path` notation for search
and review tooling (`<level>` is `quick`, `standard` or `deep`; `<stage>` is
`find`, `verify` or `summarize`; `<provider>` is a provider id):

- **access:** `access.allowedAssociations[]`, `access.authors[]`, `access.dependabot`, `access.forkPullRequests`, `access.organizations[]`, `access.privateRepositories`, `access.publicRepositories`, `access.teams[]`, `access.triggerLabels[]`
- **brokeredTools:** `brokeredTools.github.stages.find.repositories[]`, `brokeredTools.github.stages.suggest.repositories[]`, `brokeredTools.github.stages.verify.repositories[]`, `brokeredTools.httpGet.stages.find.hosts[]`, `brokeredTools.httpGet.stages.suggest.hosts[]`, `brokeredTools.httpGet.stages.verify.hosts[]`
- **github:** `github.apiUrl`, `github.graphqlUrl`, `github.prefetch.linkedIssues`, `github.prefetch.priorThreads`, `github.prefetch.template`, `github.tokenEnv`
- **limits:** `limits.maxCostUsd`, `limits.maxDiffBytes`, `limits.maxFiles`, `limits.maxTokens`, `limits.maxTurns`, `limits.timeoutMs`
- **model:** `model.model`, `model.provider`, `model.variant`
- **modelPreset:** `modelPreset`
- **modelMetadata:** `modelMetadata.<provider>[].id`, `modelMetadata.<provider>[].variants[]`
- **paths:** `paths.workspace`
- **provider:** `provider.apiKeyEnv`, `provider.baseUrl`, `provider.includeUsage`
- **review:** `review.criteria[]`, `review.customCriteria[].exampleFinding.anchor.endLine`, `review.customCriteria[].exampleFinding.anchor.path`, `review.customCriteria[].exampleFinding.anchor.side`, `review.customCriteria[].exampleFinding.anchor.startLine`, `review.customCriteria[].exampleFinding.body`, `review.customCriteria[].exampleFinding.confidence`, `review.customCriteria[].exampleFinding.criterion`, `review.customCriteria[].exampleFinding.evidence[].detail`, `review.customCriteria[].exampleFinding.evidence[].kind`, `review.customCriteria[].exampleFinding.evidence[].line`, `review.customCriteria[].exampleFinding.evidence[].path`, `review.customCriteria[].exampleFinding.severity`, `review.customCriteria[].exampleFinding.suggestion.endLine`, `review.customCriteria[].exampleFinding.suggestion.path`, `review.customCriteria[].exampleFinding.suggestion.rationale`, `review.customCriteria[].exampleFinding.suggestion.replacement`, `review.customCriteria[].exampleFinding.suggestion.startLine`, `review.customCriteria[].exampleFinding.title`, `review.customCriteria[].id`, `review.customCriteria[].name`, `review.customCriteria[].prompt`, `review.customCriteria[].severityGuidance`, `review.customCriteria[].summary`, `review.finders`, `review.level`, `review.lowConfidenceThreshold`, `review.maxFindings`, `review.policyFile`, `review.policyFiles[]`, `review.reconcilePriorThreads`, `review.suggestions.concurrency`, `review.suggestions.enabled`, `review.suggestions.maxCount`, `review.suggestions.maxReplacementChars`, `review.summarizerModel.model`, `review.summarizerModel.provider`, `review.summarizerModel.variant`, `review.verifierConcurrency`, `review.verifierModel.model`, `review.verifierModel.provider`, `review.verifierModel.variant`, `review.verifyMode`
- **review.levels:** `review.levels.<level>.finders`, `review.levels.<level>.limits.maxCostUsd`, `review.levels.<level>.limits.maxDiffBytes`, `review.levels.<level>.limits.maxFiles`, `review.levels.<level>.limits.maxTokens`, `review.levels.<level>.limits.maxTurns`, `review.levels.<level>.limits.timeoutMs`, `review.levels.<level>.maxFindings`, `review.levels.<level>.models.<stage>[].model`, `review.levels.<level>.models.<stage>[].provider`, `review.levels.<level>.models.<stage>[].variant`, `review.levels.<level>.verifierConcurrency`
- **review.modelChains:** `review.modelChains.<stage>[].model`, `review.modelChains.<stage>[].provider`, `review.modelChains.<stage>[].variant`
- **submit:** `submit.display.category`, `submit.display.confidence`, `submit.display.cost`, `submit.display.coverageNotes`, `submit.display.evidence`, `submit.display.held`, `submit.display.models`, `submit.display.pipeline`, `submit.display.refuted`, `submit.dismissStaleReviews`, `submit.inlineComments`, `submit.labels[]`, `submit.replaceRequestedReviewers`, `submit.resolveThreads`, `submit.reviewers[]`, `submit.teams[]`
- **version:** `version`
