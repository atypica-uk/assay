# Contributing

Thanks for your interest in `@atypica/assay`. This document covers local setup,
the checks a change must pass, and how changes land. `AGENTS.md` records the
rules that are easy to lose: small reviewable chunks, independent review before
merge, and persisting deferred work.

## Dev setup

Node ≥ 26.4 is pinned by `.node-version` and [mise](https://mise.jdx.dev/):

```sh
mise install          # install the pinned Node version
mise run install      # install dependencies (`npm ci`)
```

Run tasks with `mise run <task>`:

| Task               | What it does                                              |
| ------------------ | --------------------------------------------------------- |
| `install`          | Install dependencies (`npm ci`).                          |
| `typecheck`        | `tsc --noEmit`.                                           |
| `test`             | `vitest run` (unit and golden fixture suites).            |
| `build`            | Bundle with tsup.                                         |
| `check`            | Typecheck, full test suite, build and `docs-check`.       |
| `example`          | Build, then run a keyless fixture dry run (verdict exits 10; mise may report an error). |

Additional scripts:

```sh
npm run test:unit      # unit tests without the golden fixture suite
npm run test:fixtures  # golden fixture payload, telemetry and event trace
npm run fixtures:update # intentionally regenerate golden expectations
npm run docs-check     # links, anchors and documentation JSON/YAML examples
npm run eval           # build, then replay evaluation corpus against thresholds/baseline
npm run smoke:pack     # pack and clean-install smoke test
npm run release:check  # version, changelog and release metadata agreement
```

`mise run check` runs typecheck, the full test suite, build and `docs-check`.
Test layers, fixture updates and opt-in live checks are described in
[docs/testing.md](docs/testing.md). Live tests are opt-in and are not part of
the default checks. The fixture dry run returns verdict exit code `10`
(`comment`), so mise may label `mise run example` as failed even when the run
itself succeeds.

## Definition of done

A change is ready to merge when:

- [ ] `mise run check` passes.
- [ ] `npm run test:fixtures` passes when fixtures or golden expectations changed; review intentional `npm run fixtures:update` diffs.
- [ ] `npm run eval` passes when review/eval behaviour, corpus, thresholds or baseline changes.
- [ ] `npm run smoke:pack` passes when packaging, CLI, Action or public API changes.
- [ ] `npm run release:check` passes when version, changelog or release metadata changes.
- [ ] Behaviour changes have tests.
- [ ] New or changed public API exports have JSDoc; config fields, CLI flags and Action inputs have updated schema, usage/help or description documentation and affected `docs/` pages.
- [ ] Deferred findings are fixed, or persisted in `docs/followups.md` or a tracked issue with the location named (see `AGENTS.md`).
- [ ] No credentials, `.env` files, machine-specific paths or customer/repository names are in the diff.
- [ ] Independent review completed and an explicit `approve` verdict recorded on the PR (see `AGENTS.md`).

Add tests for behaviour changes and update the relevant docs or issues. Keep
issues and documentation free of credentials, machine-specific paths and
customer or repository names.

## PR flow

- Keep PRs small and focused on a single logical change that can be reviewed
  and merged on its own. For large work, break it into phases and land one phase
  per PR; prefer iterative delivery over a single big-bang PR. See `AGENTS.md`.
- Every PR, including tiny test-only or docs-only fixes, needs an independent
  reviewer verdict before merge; CI is verification, not review. Address
  findings and request a fresh re-review of fixes (see `AGENTS.md`).
- Use Conventional Commit PR titles (`feat:`, `fix:`, `docs:`, `chore:`, ...):
  [Release Please](https://github.com/googleapis/release-please) generates the
  changelog, version bump and release PR from them. See
  [docs/release.md](docs/release.md).
- PRs are **squash-merged** into `main`.
- Use the PR template checklist and fill in the summary and reviewer notes.

## Scope

Open an issue before a large feature. Small fixes and documentation changes can
go straight to a pull request (still with independent review). Security issues go
through `SECURITY.md`, not the public issue tracker.
