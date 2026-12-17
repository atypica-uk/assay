# Changelog

All notable changes are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions use
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Optional top-level `modelPreset` selects a released combination of stage
  models, so a configuration needs only `version` and `modelPreset` (or a
  single `model` as before; setting both is rejected). Presets are named by
  model family and resolve to the configured runtime's provider id: direct
  Anthropic in embedded mode, or `runtime.vertex.providerID` (default
  `vertex`) on isolated Vertex. Embedded `google-vertex` has no runtime
  configuration signal, so it keeps an explicit `model` or `modelChains`
  rather than inferring a provider from environment variables. Shipped
  presets:
  - `anthropic/balanced` — find `claude-opus-5-5`, verify
    `claude-sonnet-5-5`, summarize `claude-haiku-5-5`.
  - `anthropic/economy` — find `claude-sonnet-5-5`, verify
    `claude-sonnet-5-5`, summarize `claude-haiku-5-5`.
  Explicit `review.modelChains`, `review.verifierModel`,
  `review.summarizerModel` or `review.levels.<level>.models` override one
  stage; `--model` replaces every stage. Unknown presets or presets the
  runtime cannot serve fail with `CONFIG_INVALID` before any model call and
  list the valid choices. Preset model ids change only in an Assay release.
- `validate-config` prints the resolved ordered model chain for `find`,
  `verify` and `summarize` (with or without a preset), and the job summary
  shows the model that ran each stage (from runtime usage, so a fallback is
  visible) in a `Models:` line.

## [0.3.1] - 2026-12-16

### Fixed

- Isolated mode now hides `gha-creds-*.json` files created by
  `google-github-actions/auth` and any workspace file referenced by
  `GOOGLE_APPLICATION_CREDENTIALS`, `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` or
  `GOOGLE_GHA_CREDS_PATH`, regardless of filename. Environment-referenced files,
  their symlink/hardlink targets and matching changed-file diff blocks are
  withheld from agent prompts while the host checkout stays usable for
  host-side Vertex token minting. Action, provider, security, threat-model,
  configuration and troubleshooting docs cover the auth workflow. (#84, #86)
- Isolated mode now keeps tracked files under dependency/cache directory names
  (`vendor`, `target`, `node_modules`, `.venv`, caches and similar) visible to
  agents, including repository subdirectories and symlinked workspace roots,
  while applying the same credential rules. Untracked dependency/cache content
  remains omitted and does not consume scan/copy entry limits; tracked
  non-copyable symlinks and non-git/unavailable-git behavior report omitted or
  partially filtered directories in warnings and agent prompts. (#85, #87)

## [0.3.0] - 2026-12-16

### Added

- Label-triggered reviews via `access.triggerLabels`: `pull_request` `labeled`
  events are accepted only when the added label matches the configured list
  (case-insensitive), while visibility, fork, Dependabot, author, organization,
  team and association rules still apply to the pull-request author. Added
  `examples/workflows/assay-review-label.yml` with a label-specific condition
  and concurrency keyed by label name and PR number so unrelated labels do not
  cancel an in-flight review. `review_requested` triggers remain unsupported
  and are tracked as FUP-6.
- Isolated mode now hides credential-shaped workspace files instead of refusing
  the run. A filtered read-only workspace view omits matching tracked and
  untracked files (including high-confidence names and symlinks or hard links
  to them), keeps placeholders such as `.env.example`, leaves the host checkout
  unchanged, warns with hidden paths only and tells finder, verifier and
  suggester prompts which paths are hidden. Matching changed-file diff blocks,
  including Git C-quoted and escaped paths, are withheld from isolated prompts.
  Scan or masking failures fail closed with `CONFIG_INVALID` before any model
  call; the residual concurrent directory-swap race is tracked as FUP-5.

## [0.2.0] - 2026-12-16

### Added

- Publish only confirmed findings in the posted review body, inline comments,
  annotations and summarizer input. Refuted, unverified and low-confidence
  candidates stay in the JSON payload and telemetry for debugging/evaluation;
  unknown and low-confidence candidates are disclosed in separate one-line
  counts, and policy-gate findings remain published. A review with no confirmed
  findings says so briefly.
- Distinct `low_confidence` verification status and verifier-confidence
  semantics: completed verdicts use verifier confidence, `refuted` is terminal
  regardless of confidence, `unknown` is reserved for verifier failure,
  malformed/empty output, missing verification or disagreement, and
  low-confidence confirmations cannot block, force `comment`, and are reported
  separately in policy, telemetry, Prometheus, job summaries and evaluation.
- Concise posted review bodies with a host-enforced 3-sentence / 500-character
  overview bound, non-inline confirmed findings only, reduced-coverage notes
  only when coverage was reduced, no residual-risks section in the body, and
  full detail retained in the JSON payload.
- Deterministic duplicate merging for differently worded reports of the same
  issue at overlapping anchors while keeping tested same-location distinct
  issues separate; the lexical-heuristic tradeoff is tracked as FUP-4.
- Committable GitHub `suggestion` blocks for accepted vetted suggestions,
  attached to the suggestion's exact new-side line range when the diff
  validates it, with fences longer than any backtick run, verbatim replacement
  indentation/deletions, and safe fallback on invalid ranges, marker
  sanitization or truncation (never a partial suggestion block).

### Fixed

- Duplicate-draft merging no longer lets a low-confidence `confirmed` or
  `refuted` verification overwrite an `unknown` verifier outcome; any unknown
  duplicate leaves the merge unverified.
- Public review bodies hide internal verification-failed/low-confidence notes
  and place candidate disclosures before findings so truncation cannot drop
  them.
- Hunk content beginning with plus/dash markers is no longer misread as a file
  header during suggestion-range validation.

## [0.1.2] - 2026-12-16

### Added

- `--workspace <path>` for `review` and `validate-config`, resolving relative
  paths from the current working directory and overriding `paths.workspace`
  even when the configured workspace is missing. Effective workspace checks
  include directory existence and `runtime.vertex.keyFilename`; docs updated in
  README, quickstart, configuration and troubleshooting.

### Fixed

- `--github` Foundry runs now verify on the host that the workspace is a clean
  git checkout at the repository root and PR `headSha` before starting Foundry
  or model calls. Non-git directories, subdirectories, mismatched commits and
  uncommitted tracked changes fail with `CONTEXT_INVALID` and actionable paths
  and SHAs. Added `--allow-workspace-mismatch` to warn and continue for
  intentional mismatches; fixture, `--event` and `--engine noop` runs remain
  unaffected.

## [0.1.1] - 2026-12-16

### Fixed

- The GitHub Action installer sends npm install output to stderr so its
  captured stdout contains only the installed CLI path.

## [0.1.0] - 2026-12-16

### Added

- Bounded GitHub PR prefetch, access policy and base-branch policy gate.
- Foundry find, independent verification, dedupe, suggestion authoring/vetting
  and summary workflows with versioned review criteria and model chains.
- Deterministic host-side review submission, prior-thread reconciliation,
  verdict annotations and bounded telemetry/job summaries.
- Isolated read-only runtime mode with Vertex provider route, credential-file
  preflight, explicit per-stage guard allowlists/per-turn capabilities and host
  platform checks.
- Optional isolated-only brokered `github_api` and `http_get` tools with
  per-stage repository/host allowlists, credential isolation, redirect refusal
  and bounded audit telemetry.
- Typed caller-supplied Foundry plugin passthrough for the review engine.
- Evaluation harness with deterministic replay corpus, thresholds and baselines.
- CLI signal abort handling (`130`/`143`) and explicit flushed exit for
  embedded runs.
- Versioned GitHub Action and npm package release workflow with trusted
  publishing, provenance, clean-install pack smoke test and release docs.

### Security

- Embedded mode remains a trusted development surface; isolated mode adds a
  read-only workspace, host-side provider token boundary, credential preflight
  and per-stage capability enforcement. Optional brokered GitHub/HTTP tools are
  restricted to isolated mode with host-held credentials and explicit
  per-stage allowlists; broker-sidecar egress enforcement remains tracked in
  Foundry #128.

[0.3.1]: https://github.com/atypica-uk/assay/releases/tag/v0.3.1
[0.3.0]: https://github.com/atypica-uk/assay/releases/tag/v0.3.0
[0.2.0]: https://github.com/atypica-uk/assay/releases/tag/v0.2.0
[0.1.2]: https://github.com/atypica-uk/assay/releases/tag/v0.1.2
[0.1.1]: https://github.com/atypica-uk/assay/releases/tag/v0.1.1
[0.1.0]: https://github.com/atypica-uk/assay/releases/tag/v0.1.0
