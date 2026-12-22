# Change-risk signal evaluation outcome

Issue: [#109](https://github.com/atypica-uk/assay/issues/109)

## Decision

Do not build a generic change-risk signal or score in Assay. Close #109 as evaluated and not worth building. The unintegrated evaluation prototype (`assessChangeRisk`, repository-specific rules and `scripts/evaluate-risk.mjs`) was removed from the package and repository after evaluation; the design record remains in [change-risk-evaluation](2026-12-18-change-risk-evaluation.md).

## What was evaluated

- The deterministic path/status heuristics described in the evaluation plan.
- External JSON/YAML repository-specific rules supplying path kinds, blast radius, test expectations, reasons and thresholds, evaluated against accessible PRs without any review/pipeline/PR write integration.

## Findings

- A Ruby web-application PR (#15247; 4 files, +51/-10, one app file plus spec files) rated `medium` (`tests` + `application`, tests touched); plausible, but from shallow category rules.
- A Terraform/IaC PR (#1868; 5 files, +15/-2) rated `high` generically (`docs` + `infrastructure`, no test files). The PR added a test-only init-db job toggle and its Terraform variables. IaC repositories commonly have no in-repo tests, so "no test files touched" is absence of a signal and not evidence of risk; treating `*.tf` as high blast radius conflated domain with impact.
- Repo-specific rules could lower the result: broad `**/*.tf` to `medium` with `testExpectation: "not-expected"` gave `medium`; a rule marking all app Terraform low gave `low`, but that was inaccurate because the app tree is not test-only — only the init-db job is used for ephemeral test environments. Scoping the rule to init-db-specific paths left the shared `variables.tf` at medium, so the PR stayed `medium`: the real semantic ("the new variable only configures the test-only init-db job") is a cross-file nuance that path globs cannot express without either unsafe blanket rules or diff/content-aware logic.
- A model/probabilistic pass could approximate that semantics, but it would provide an uncalibrated, variable qualitative judgment (not a probability) with consistency, cost and untrusted-input trade-offs. The evaluation did not justify investing in that surface for a generic score.

## Recommendation

Use explicit repository-owned policy conditions (`classifiers`, `sensitivePaths`, `automation`, size rules) for deterministic gates, and keep risk communication in finding severity/confidence, residual risks and verifier reasoning. Do not add a generic risk display, config field, metric or verdict gate.
