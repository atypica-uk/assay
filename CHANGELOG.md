# Changelog

All notable changes are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions use
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[0.1.2]: https://github.com/atypica-uk/assay/releases/tag/v0.1.2
[0.1.1]: https://github.com/atypica-uk/assay/releases/tag/v0.1.1
[0.1.0]: https://github.com/atypica-uk/assay/releases/tag/v0.1.0
