## Summary

<!-- What does this change do and why? -->

Closes #

## Changes

<!-- Bullet points of the behaviour, config, CLI, or docs changes. -->

-

## Checklist

- [ ] `mise run check` passes locally (typecheck, full tests, build, docs-check)
- [ ] `npm run test:fixtures` passes if fixtures or golden expectations changed
- [ ] `npm run eval` passes if review/eval behaviour, corpus, thresholds or baseline changed
- [ ] `npm run smoke:pack` passes if packaging, CLI, Action or public API changed
- [ ] `npm run release:check` passes if version, changelog or release metadata changed
- [ ] Tests added or updated for behaviour changes (see [docs/testing.md](../docs/testing.md))
- [ ] Public API additions/changes have JSDoc; config/CLI/Action schema, usage/help or descriptions and affected docs are updated
- [ ] Deferred findings fixed, or persisted with the location named (`docs/followups.md` / issue) — see [AGENTS.md](../AGENTS.md)
- [ ] No credentials, machine-specific paths, or customer/repository names in the diff
- [ ] Independent review completed and an explicit `approve` verdict recorded on the PR (review/comment naming reviewer) — see [AGENTS.md](../AGENTS.md)

## Notes for reviewers

<!-- Decisions, trade-offs, or follow-ups worth calling out. -->
