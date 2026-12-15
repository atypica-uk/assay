# Changelog

All notable changes are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions use
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-15

### Added

- Bounded GitHub PR prefetch, access policy and base-branch policy gate.
- Foundry find, independent verification, dedupe, suggestion authoring/vetting
  and summary workflows with versioned review criteria and model chains.
- Deterministic host-side review submission, prior-thread reconciliation,
  verdict annotations and bounded telemetry/job summaries.
- Isolated read-only runtime mode with Vertex provider route, credential-file
  preflight, explicit per-stage guard allowlists/per-turn capabilities and host
  platform checks.
- Evaluation harness with deterministic replay corpus, thresholds and baselines.
- CLI signal abort handling (`130`/`143`) and explicit flushed exit for
  embedded runs.
- Versioned GitHub Action and npm package release workflow with trusted
  publishing, provenance, clean-install pack smoke test and release docs.

### Security

- Embedded mode remains a trusted development surface; isolated mode adds a
  read-only workspace, host-side provider token boundary, credential preflight
  and per-stage capability enforcement. Brokered GitHub/HTTP tools remain
  tracked in #48.

[0.1.0]: https://github.com/atypica-uk/assay/releases/tag/v0.1.0
