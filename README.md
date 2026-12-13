# Assay

An open-source agentic pull-request reviewer built on
[Foundry](https://github.com/atypica-uk/foundry).

Assay reads a pull request and its repository, produces evidence-backed review
findings, verifies them, and submits a review through a deterministic host-side
integration. The review agent runs in Foundry's isolated runtime with a
read-only workspace, no provider credentials, and brokered access to GitHub and
allowlisted HTTP.

**Status:** early. The repository is scaffolding; the issues describe the
intended shape and the work needed for a usable first release.

## Principles

- **Read the repository, not a prompt blob.** Findings are grounded in the
  checked-out code and its history.
- **Evidence before verdicts.** Findings are independently verified or refuted
  before they reach the author; malformed or missing verdicts fail closed.
- **Credentials stay on the host.** The agent never receives a GitHub or model
  token. GitHub reads and writes cross an authenticated brokered tool.
- **The harness owns side effects.** Gathering PR context, posting the review,
  dismissing stale reviews and resolving threads are deterministic host steps,
  not model choices.
- **Bounded by default.** Turns, tokens, cost, wall-clock time, response sizes
  and GitHub pagination all have limits.

## Shape

```
GitHub Action / local runner
  ├─ access and policy checks
  ├─ checkout and deterministic PR prefetch
  ├─ Foundry workflow (isolated)
  │    ├─ find
  │    ├─ verify / refute
  │    ├─ dedupe and summarize
  │    └─ optional author / vet suggestions
  └─ deterministic submit, annotations and telemetry
```

The reviewer uses:

- Foundry workflows, agents, model policy, budgets and structured artifacts.
- Foundry's isolated executor with a read-only workspace and `git_*` tools.
- The first-party GitHub and HTTP brokered tools.
- A provider route for the selected model backend.

## Non-goals

- Replacing human judgment on a pull request.
- Running untrusted code from the target repository.
- A generic chat interface or a general-purpose coding agent.
- A GraphQL passthrough or a shell wrapper around the GitHub CLI.

## Development

Foundry currently requires **Node 26.4+**.

```sh
mise install
mise run install
mise run typecheck
mise run test
```

Nothing is runnable yet. Start from the issues: the first milestone is a
single-model, read-only review workflow with deterministic submission.

## Related projects

- [Foundry](https://github.com/atypica-uk/foundry) — agents, workflows and the
  isolated runtime.
- [Foundry plugins](https://github.com/atypica-uk/foundry-plugins) — GitHub,
  HTTP and provider plugins.

## License

MIT
