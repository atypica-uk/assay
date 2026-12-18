# Running Assay as a GitHub Action

[`examples/workflows/assay-review.yml`](../examples/workflows/assay-review.yml)
is the reference workflow, designed to run on `pull_request` events with a
read-only token and no persisted checkout credentials.
[`examples/workflows/assay-review-label.yml`](../examples/workflows/assay-review-label.yml)
is the label-triggered example for opt-in reviews via `access.triggerLabels`.

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `config` | no | `assay.json` | Path to the Assay configuration file, relative to the repository workspace. Validated before any model or GitHub call. Every field is documented in [Configuration](configuration.md). |
| `dry-run` | no | `true` | `"true"` produces and validates the payload without writes. Set `"false"` to submit through the host token; requires `pull-requests: write` and, with labels, `issues: write`. |
| `engine` | no | `foundry` | `foundry` runs the model workflow; `noop` produces a valid empty `comment` payload without model calls for a keyless smoke test. |
| `output` | no | `(empty)` | Optional path to also write the normalized payload JSON. Empty disables the file write. Relative paths resolve from the workflow workspace. |

The Action has no required inputs (all are `required: false`) and passes no
untrusted PR text as inputs. Provider credentials and `GITHUB_TOKEN` are read
from the job environment, not Action inputs. The Action does not declare GitHub
Action outputs; use `output` to write the payload file or read the step log,
annotations and job summary.

The composite Action sets up the action's pinned Node version and invokes
`dist/cli.js review ... --github --annotations` against
`GITHUB_EVENT_PATH`. It forwards verdict exit codes `0`, `10` and `20` as
successful completion and fails the step on every other code, including
runtime/usage errors `1`/`2` and signal aborts `130`/`143`; see
[Exit codes and annotations](policy.md#exit-codes-and-annotations).
Tagged releases install the matching published `@atypica/assay` package
version into `RUNNER_TEMP` with scripts disabled; this requires npm registry
access for the pinned package and its declared dependencies. Local development
checkouts with `dist/cli.js` and installed dependencies use the checkout
directly (run `npm ci && npm run build` before testing locally). Releases are
cut from `vX.Y.Z` tags; pin an exact tag or commit SHA for production. See
[Release and distribution](release.md).

## Permissions

Repository metadata is always readable. A dry run needs only these read
scopes:

| Scope | Why |
| --- | --- |
| `contents: read` | Checkout the PR head and read the PR template and policy files from the base ref. |
| `pull-requests: read` | Prefetch PR metadata, changed files, diff, commits, reviews and inline threads. |
| `issues: read` | Read closing/linked issues and their comments. |

Real submission (`dry-run: "false"`) additionally needs:

| Scope | Why |
| --- | --- |
| `pull-requests: write` | Create the review and inline comments, dismiss superseded Assay reviews, resolve Assay threads and request reviewers. |
| `issues: write` | Apply configured `submit.labels` only. Omit this scope when no labels are configured. |

Never grant write scopes for a dry run. A missing token fails with
`CONTEXT_INVALID`; a denied GitHub read fails with `PERMISSION_DENIED` and names
the required scopes before any model call. Denied writes fail with
`PERMISSION_DENIED` naming the write scopes, and other write failures use
`SUBMISSION_FAILED`.

## Submission

The host owns all writes:

- Payload verdicts map to `APPROVE`, `REQUEST_CHANGES` or `COMMENT`.
- The posted review body is concise: the first sentence of the bounded
  overview, one outcome line when there are confirmed findings (for example
  `1 minor finding: <title>` or `2 findings: 1 major, 1 minor`) or when the
  deterministic fallback overview is used (`No confirmed findings.`), the
  verdict with any policy outcome in plain words (for example
  `(policy gate; would have been: approve)`), and only confirmed findings that
  could not be posted inline. Coverage appears only
  when it was reduced (skipped files, failed finders, degraded prefetch,
  truncated context) and is omitted from the body when
  `submit.display.coverageNotes` is `summaryOnly`; policy gate/clamp notes stay
  in the payload and job summary. Residual risks and full detail stay in the
  JSON payload while the job summary keeps the bounded overview, counts,
  coverage and usage. `submit.display` can add cost (shown as `unknown` when
  the runtime reports tokens without a cost), models, pipeline counts
  (`N candidates → M after dedupe (K merged)` when finder candidates merged,
  plus confirmed/low-confidence/unverified/refuted and reconciliation duplicate
  counts; counts derive from retained payload findings after
  `review.maxFindings` truncation), a refuted-candidate list and held-back
  lists (`submit.display.held`) for low-confidence and unverified candidates
  (finder attribution and verifier confidence appear when present) in a single
  collapsed `Review details` block. Findings
  merged from multiple finders show `raised by N of M finders` on their inline
  comment or body line.
- Confirmed anchored findings become concise inline comments: severity,
  criterion (unless `submit.display.category` is off), title, the finding
  statement, a collapsed `Why` block with the verifier's reasoning, a
  collapsible `Evidence (n)` block (`open`/`hidden` configurable), optional
  confidence, and the suggestion (suggested change stays visible). Accepted
  suggestions become committable GitHub `suggestion`
  blocks on the suggestion's exact new-side range only when the diff validates
  that range and the replacement can be posted verbatim with a longer fence.
  Invalid ranges, marker sanitization or truncation fall back safely, and a
  truncated comment never contains a partial suggestion block. Confirmed
  unanchored findings are listed in the body. Refuted,
  unverified and low-confidence confirmation candidates stay in the
  payload/telemetry but are not published. If any candidate could not be
  verified, one line reports the count and the verdict cannot approve;
  low-confidence confirmations are disclosed in a separate line and likewise
  cannot approve or publish; `submit.display.held` lists those candidate titles
  in `Review details`. Annotations list only confirmed findings.
- Reviews contain a deterministic payload marker. Retries check existing
  reviews by marker, so a lost response or repeated run does not duplicate the
  review or comments.
- Superseded Assay reviews in `APPROVED` or `CHANGES_REQUESTED` state are
  dismissed. Unresolved Assay inline threads whose finding is no longer
  confirmed are resolved via GitHub GraphQL.
- `submit.labels`, `submit.reviewers` and `submit.teams` are applied only when
  configured. `submit.replaceRequestedReviewers: true` removes current requests
  before applying the configured set; leave it off if humans also manage
  reviewers.
- `submit.inlineComments`, `submit.resolveThreads` and
  `submit.dismissStaleReviews` can disable each reconciliation step.
- `--result <file>` writes the submission result for telemetry.
- The repository policy file from the base branch can adjust the final verdict
  with safety clamps; see [docs/policy.md](policy.md).
- Prior review threads are reconciled before submission: duplicate inline
  comments are skipped, settled threads are resolved, and evidence-backed
  replies are posted idempotently to existing threads.
- The Action passes `--annotations`; verdict exit codes (`0` approve, `10`
  comment, `20` request_changes) are surfaced as annotations and the submitted
  review while the step keeps succeeding, so runtime errors remain distinct.
- A compact review summary goes to the step log and a matching markdown job
  summary is appended through `GITHUB_STEP_SUMMARY`. Use `--metrics <file>`
  locally for Prometheus text; see [docs/observability.md](observability.md).

## Checkout

The reference workflow checks out `github.event.pull_request.head.sha` with:

```yaml
- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7
  with:
    persist-credentials: false
    ref: ${{ github.event.pull_request.head.sha }}
```

`persist-credentials: false` keeps `GITHUB_TOKEN` out of `.git/config` and the
credential helper, so the agent workspace contains no readable token or
credential file. Do not pass repository secrets into the checkout step. The
default embedded engine can read the workspace; isolated mode (`runtime.mode:
"isolated"`) mounts a filtered read-only workspace view that hides
credential-shaped files (including tracked `.env.development` and untracked
files, symlinks and hard links) and withholds matching changed-file diff blocks,
with explicit per-stage guard policies and optional brokered tools. Tracked
files under dependency/cache-named directories remain visible with credential
rules applied when the workspace is in a git worktree, while untracked
dependency/cache content is omitted; non-git workspaces or unavailable git
metadata omit those directories entirely. Omitted or filtered directories are
named in the warning and agent prompts. The host
checkout is unchanged and a warning lists hidden paths and omitted directories.
The checkout still must not contain credentials.

## Google authentication with google-github-actions/auth

When using Vertex/ADC with isolated mode, run
[`google-github-actions/auth`](https://github.com/google-github-actions/auth)
after checkout and before Assay:

```yaml
- uses: google-github-actions/auth@7c6bc770dae815cd3e89ee6cdf493a5fab2cc093 # v3.0.0
  with:
    workload_identity_provider: ${{ secrets.GCP_WORKLOAD_IDENTITY_PROVIDER }}
    service_account: ${{ secrets.GCP_SERVICE_ACCOUNT }}
- uses: atypica-uk/assay@v0
  with:
    config: assay.json
    dry-run: "true"
```

The Google auth action writes a credential file into the workspace by default
(usually `gha-creds-*.json`) and exports `GOOGLE_APPLICATION_CREDENTIALS`,
`CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` and `GOOGLE_GHA_CREDS_PATH`. Isolated
mode hides name-matched `gha-creds-*.json` files and any workspace file pointed
to by those environment variables, whatever its filename, from the filtered
agent view. Hidden paths are listed in the warning and in agent prompts without
their contents. The file stays in the host checkout during the review so
Assay's host-side Vertex plugin can still mint tokens; do not move or delete it
before Assay runs. `google-github-actions/auth` may remove the file in its post
step after the job ends. If your Google login uses Workload Identity Federation,
grant the workflow `id-token: write` in addition to Assay's read scopes.

## Concurrency

Group runs by pull request so a new push supersedes an in-flight review:

```yaml
concurrency:
  group: assay-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true   # cancel the in-flight run (reference default)
```

Set `cancel-in-progress: false` to queue one pending run instead of cancelling;
GitHub keeps at most one running and one pending run per group. The Action
cannot set workflow concurrency itself; it must be declared in the caller
workflow.

## Access policy

The CLI evaluates `access` on every `pull_request` event before prefetch or any
model call. The Action passes `GITHUB_EVENT_PATH`; for local GitHub runs pass
`--event <file>` with `--github`, or rely on `GITHUB_EVENT_PATH`.

Defaults:

```json
{
  "access": {
    "publicRepositories": true,
    "privateRepositories": true,
    "forkPullRequests": false,
    "dependabot": false,
    "triggerLabels": [],
    "allowedAssociations": ["OWNER", "MEMBER", "COLLABORATOR"],
    "authors": [],
    "organizations": [],
    "teams": []
  }
}
```

How it decides:

- Non-open actions such as `closed` are denied. A `pull_request` `labeled`
  event is reviewed only when `access.triggerLabels` is non-empty and the label
  just added matches one entry (case-insensitively); unrelated labels and
  `labeled` events with no configured trigger labels are denied with a clear
  reason.
- Public/private repository visibility and fork PRs are checked first.
- `dependabot: false` denies Dependabot PRs by default. Set `dependabot: true`
  to allow them through the normal identity rules, or add `dependabot[bot]` to
  `authors` when using a strict allowlist.
- If `authors`, `organizations` or `teams` are all empty, the PR author's
  `author_association` must be in `allowedAssociations`.
- If any of those lists is configured, the author must match one entry. The
  association fallback is disabled, so the lists are a strict allowlist.
  `authors` match case-insensitively; `organizations` and `teams` (`org/team-slug`)
  use GitHub membership APIs.
- Organization/team checks need a token with organization read permission
  (`read:org` or equivalent). A missing token or missing permission fails with
  `PERMISSION_DENIED`; use `authors` if you do not want to grant it.

Fork and Dependabot PRs do not receive ordinary repository secrets. Enabling
them only helps when the provider credential is still available; otherwise the
review fails before any model call with the missing provider environment name.
Denials fail with `ACCESS_DENIED` and a reason.

## Label-triggered reviews

Use [`examples/workflows/assay-review-label.yml`](../examples/workflows/assay-review-label.yml)
to start a review when a maintainer adds a configured label. Add the trigger
labels to `access.triggerLabels` in `assay.json`, and match the label in the
workflow's `if:` condition:

```json
{
  "access": {
    "triggerLabels": ["review:assay"]
  }
}
```

The example listens for `pull_request` `labeled` events, runs only when the
added label is `review:assay`, and includes `github.event.label.name` and the
pull-request number in its concurrency group, so adding an unrelated label does
not cancel an in-flight review. Label matching is case-insensitive.

The trigger label only unlocks the `labeled` event action. Public/private
visibility, fork, Dependabot, author/association and organization/team rules
continue to apply to the pull-request author. The label adder is not checked
separately: GitHub's permission to apply labels controls who can request a
review, and a label added by someone other than the PR author does not bypass
the PR author's access rules. `review_requested` event triggers are not
supported yet; see [follow-ups](followups.md).

## Token source

The Action uses the token named by `github.tokenEnv` (default `GITHUB_TOKEN`).
Public-repository local runs can use a static token; GitHub App installation
tokens are tracked in #12. For the current embedded-runtime limitation and
credential checklist, see [Security](security.md). The token is used only by host-side read clients and
is never placed in the context, prompts, payloads or logs.
