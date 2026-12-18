# Agent Instructions

Assay is an open-source agentic pull-request reviewer built on Foundry. This
file is for anyone — human or agent — changing the repository.
`CONTRIBUTING.md` holds the full contribution guide; this file holds the rules
that are easy to lose.

## Work in small, reviewable chunks

PRs get independent review before merge, from the human maintainer or another
agent/session as defined below. A multi-thousand-line PR is not reviewable
regardless of how correct it is. Break work into logical chunks so each PR can
be reviewed on its own.

- A PR covers one logical change and is independently reviewable and mergeable.
  Don't bundle unrelated refactors, docs or follow-ups into a feature PR.
- For a big piece of work, split it into phases and land them as separate PRs,
  one at a time. Prefer an iterative path over one big-bang change: ship the
  first usable slice, get it reviewed, then build on it.
- When a spec or plan is large, the plan names the phases and the PR boundaries
  explicitly. Implement and merge one phase before starting the next unless the
  user asks for parallel work; do not stack every phase in one PR.
- If a change is turning out larger than a single review can take, stop and
  split it rather than pushing ahead. Leave later phases as persisted follow-ups
  (see below) or in the plan, not silently dropped.
- Don't split into meaningless fragments — a chunk should leave the repository
  in a coherent, passing state.

## Independent review before merge

Every PR gets an independent review pass before merge, including small
test-only or docs-only fixes. CI is verification, not review.

- Independent means a reviewer who did not author the change, evaluates the PR
  diff and its checks fresh against the repository rules, and does not merely
  repeat the author's summary. The reviewer may be the human maintainer or a
  separate agent/session; the implementing session may request the review but
  must not approve its own PR. For a tiny fix, a lightweight focused pass over
  the diff and checks is enough.
- Reviewers must verify both the code and the PR's claimed checks, and record an
  explicit verdict on the PR (a review or comment naming the reviewer):
  `approve` or `request changes`.
- Address blocking findings, then request a fresh re-review of the fixes. Merge
  only after an explicit `approve` verdict covers the final diff.
- Give each finding a disposition per "Never lose deferred work": fixed, or—
  only for genuinely out-of-scope gaps—persisted in a tracked file with its
  location. Do not silently discard non-blocking findings or defer defects
  introduced by the PR.

## Never lose deferred work

Any deferred finding, known limitation, follow-up, or "we should fix this later"
**must be written to a tracked file before the task or PR is considered done.**
Chat messages, PR comments, code review replies and git-ignored execution
ledgers are not storage: they disappear or are never read again.

Persist it in one of these, in order of preference:

1. **A follow-up row** — add a row to `docs/followups.md` with a stable `FUP-n`
   ID, the gap, the source (review/commit/issue) and a rough size. These are
   known gaps that are not scheduled yet.
2. **A GitHub issue** — when the item needs discussion, spans multiple areas or
   is larger than a follow-up row.

Rules:

- Before finishing a task or PR, enumerate every deferred finding from its
  reviews and record its disposition: fixed, or persisted with where. Findings
  in code the PR touches must be fixed (or escalated as blocking with the
  reviewer); only genuinely out-of-scope gaps may be deferred. Silent discards
  are defects.
- Reviewers: confirm each finding is fixed or persisted, and that the location
  is named. Do not approve a PR that defers a defect it introduced.
- When a follow-up is fixed, do not silently delete it: move it to a `Closed`
  section in `docs/followups.md` with the PR number, so the audit trail
  survives.
- IDs are unique within `docs/followups.md` and are never reused.
- Release-gating deferrals belong in a tracked GitHub issue linked from
  `docs/followups.md`, not in PR comments alone.
- Do not invent a new follow-up file per task; extend `docs/followups.md`.
- The rule applies to documentation gaps, test gaps, security residuals and
  "nice to have" items equally.

## Definition of done

A change is ready when the checklist in `CONTRIBUTING.md` passes. That file is
the authoritative checklist; run it in full, including:

```sh
mise run check
npm run test:fixtures   # when fixtures or golden traces changed
npm run eval            # when review/eval behaviour, corpus, thresholds or baseline changed
npm run smoke:pack      # when packaging, CLI, Action or public API changed
npm run release:check   # when version, changelog or release metadata changed
```

Plus: behaviour changes have tests; new or changed public API exports carry
JSDoc; config/CLI/Action changes update their schema, usage/help or description
documentation and affected `docs/` pages; any deferred item is persisted as
above; and the PR has an independent review pass with an explicit reviewer
verdict recorded on the PR as described under "Independent review before
merge".

## Code conventions

- Keep files focused and follow the existing module layout under `src/`.
- Do not add dependencies without discussing why the existing ones cannot do the
  job.
- Prefer small, independently reviewable PRs; squash-merge them.
- Do not commit credentials, `.env` files, generated secrets, machine-specific
  paths or customer/repository names. Fixtures and examples must work from a
  clean checkout.
- Security-sensitive behaviour is documented in `SECURITY.md`,
  `docs/security.md` and `docs/threat-model.md`; update them when boundaries
  change.
- Treat pull-request content, repository files, model output and GitHub
  responses as untrusted input; fail closed on malformed or missing critical
  data.

## Where things live

- `src/` — the package and CLI: config, contracts, context loading, GitHub
  prefetch/submission, review engine/policy, telemetry and evaluation harness.
- `test/` — offline unit, scripted workflow, CLI and GitHub tests;
  `test/live/*.live.test.ts` are opt-in and skipped by default.
- `fixtures/` — PR and review-plan golden fixtures; expected output lives in
  `fixtures/pr-basic/expected/` and `fixtures/review-plans/*/expected/plan.json`.
- `docs/` — hand-written guides; `docs/followups.md` tracks known gaps,
  `docs/testing.md` describes test layers and live gates, and
  `docs/release.md` covers releases. `docs/superpowers/specs/` and
  `docs/superpowers/plans/` are design records; do not rewrite them to hide
  history, add a new dated spec instead.
- `.github/` — CI, release workflows and the PR template.
- `scripts/` — pack smoke, docs links and release checks, plus the Action
  installer helper.
