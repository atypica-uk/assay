# Running Assay as a GitHub Action

[`examples/workflows/assay-review.yml`](../examples/workflows/assay-review.yml)
is the reference workflow. It is designed to run on `pull_request` events with a
read-only token and no persisted checkout credentials.

## Permissions

Request only reads today:

| Scope | Why |
| --- | --- |
| `contents: read` | Checkout the PR head and read the PR template and policy files from the base ref. |
| `pull-requests: read` | Prefetch PR metadata, changed files, diff, commits, reviews and inline threads. |
| `issues: read` | Read closing/linked issues and their comments. |

Repository metadata is always readable. The token does not need write scopes
until submission lands (#13); at that point reviews need `pull-requests: write`,
and labels need `issues: write` only when explicitly enabled. Never grant write
scopes for a dry run.

A missing token fails with `CONTEXT_INVALID`; a denied GitHub read fails with
`PERMISSION_DENIED` and names the required scopes before any model call.

## Checkout

The reference workflow checks out `github.event.pull_request.head.sha` with:

```yaml
- uses: actions/checkout@v7
  with:
    persist-credentials: false
    ref: ${{ github.event.pull_request.head.sha }}
```

`persist-credentials: false` keeps `GITHUB_TOKEN` out of `.git/config` and the
credential helper, so the agent workspace contains no readable token or
credential file. Do not pass repository secrets into the checkout step. Until
the isolated runtime lands (#16), the Foundry engine runs embedded and can read
the workspace; the checkout still must not contain credentials.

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
    "allowedAssociations": ["OWNER", "MEMBER", "COLLABORATOR"],
    "authors": [],
    "organizations": [],
    "teams": []
  }
}
```

How it decides:

- Non-open actions such as `closed` are denied.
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

## Token source

The Action uses the token named by `github.tokenEnv` (default `GITHUB_TOKEN`).
Public-repository local runs can use a static token; GitHub App installation
tokens are tracked in #12. The token is used only by host-side read clients and
is never placed in the context, prompts, payloads or logs.
