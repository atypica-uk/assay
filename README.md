# Assay

An open-source agentic pull-request reviewer built on
[Foundry](https://github.com/atypica-uk/foundry).

Assay reads a pull request and its repository, produces evidence-backed review
findings, verifies them, and submits a review through a deterministic host-side
integration. The review agent runs in Foundry's isolated runtime with a
read-only workspace, no provider credentials, and brokered access to GitHub and
allowlisted HTTP.

**Status:** foundation. The repository has a runnable CLI, configuration
loading, fixture and event context, a versioned review contract, a dry-run
payload and a thin GitHub Action. Review models and the find → verify →
summarize workflow are the next milestone ([#5](https://github.com/atypica-uk/assay/issues/5)).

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

## Quickstart

Foundry currently requires **Node 26.4+**.

```sh
mise install
mise run install
mise run typecheck
mise run test
mise run build

node dist/cli.js validate-config --config assay.example.json
node dist/cli.js review --config assay.example.json \
  --fixture fixtures/pr-basic --dry-run
```

`review --dry-run` prints the normalized review payload. Submission is not
implemented yet, so a run without `--dry-run` fails with
`SUBMISSION_UNSUPPORTED`.

The same commands work without mise when Node 26.4+ is active:

```sh
npm ci
npm run typecheck
npm test
npm run build
```

## Configuration

`assay.json` (or `.yaml`/`.yml`) is validated before anything runs:

```json
{
  "version": 1,
  "model": { "provider": "anthropic", "model": "claude-sonnet-4-5" },
  "provider": { "apiKeyEnv": "ANTHROPIC_API_KEY" },
  "limits": { "maxFiles": 200, "maxDiffBytes": 524288 },
  "github": { "tokenEnv": "GITHUB_TOKEN" },
  "paths": { "workspace": "." }
}
```

- Unknown keys and invalid values are rejected with `CONFIG_INVALID`.
- Defaults bound files, diff size, turns, tokens, cost and wall-clock time.
- Credentials are referenced by environment-variable name, never stored in the
  configuration or printed.
- `paths.workspace` is resolved relative to the configuration file.

See `assay.example.json` for the full defaulted shape.

## Review contract

`src/contracts/review.ts` defines contract version 1: findings, anchors,
evidence, verifications, suggestions, the summary and the machine-readable
review payload. A payload is rejected when:

- any field is unknown or malformed;
- verification verdicts are missing, duplicated or refer to unknown findings;
- a blocking finding is not confirmed;
- an `approve` verdict carries blocking findings;
- a `request_changes` verdict has no blocking findings.

Findings without an anchor are kept and reported through
`partitionFindings`, never silently dropped. `REVIEW_PAYLOAD_EXAMPLE` is the
shared valid fixture for parser tests and future prompt examples.

## GitHub Action

```yaml
- uses: actions/checkout@v7
- uses: atypica-uk/assay@v0
  with:
    config: assay.json
    dry-run: "true"
```

Inputs:

- `config` — path to the configuration file (default `assay.json`).
- `dry-run` — produce and validate the payload without submitting (default
  `true`).
- `output` — optional path to also write the payload JSON.

The Action is a composite step that sets up the repository's pinned Node
version and runs the bundled CLI against `GITHUB_EVENT_PATH`. Release
packaging, a pinned tag and the built bundle are tracked in
[#22](https://github.com/atypica-uk/assay/issues/22); when testing the Action
from a checkout, run `npm run build` first.

## Non-goals

- Replacing human judgment on a pull request.
- Running untrusted code from the target repository.
- A generic chat interface or a general-purpose coding agent.
- A GraphQL passthrough or a shell wrapper around the GitHub CLI.

## Development

```sh
mise install
mise run install
mise run check   # typecheck, tests, build
```

Add tests for behaviour changes and update the relevant docs or issues. Keep
issues and documentation free of credentials, machine-specific paths and
customer or repository names.

## Related projects

- [Foundry](https://github.com/atypica-uk/foundry) — agents, workflows and the
  isolated runtime.
- [Foundry plugins](https://github.com/atypica-uk/foundry-plugins) — GitHub,
  HTTP and provider plugins.

## License

MIT
