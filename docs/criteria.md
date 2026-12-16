# Review criteria

The built-in review methodology lives in one versioned directory:
`src/review/criteria/v1/`. `CRITERIA_VERSION` is `v1`; each asset has an id,
name, summary, prompt, severity guidance and an example finding that validates
against `findingDraftSchema`.

## Built-in criteria

`correctness`, `error-handling`, `security`, `test-coverage`, `complexity`,
`consistency`, `scope`, `justification`, `cognitive-load`, `comment-quality`,
`reuse-duplication`, `house-style`, `residual-risk`, `directory-conventions`,
`user-experience`, `accessibility`.

Every criterion prompt tells the finder to ground findings in the repository or
diff, to use the criterion id in the finding, and to fail closed when the
context needed for that criterion is missing. For example:

- `scope` compares the diff with the PR description, template and linked
  issues; missing description data is reported as unconfirmed, not guessed.
- `justification` requires the described trade-off to be supported by the PR
  description, template or linked issue.
- `house-style` only uses prefetched policy files, the PR template or nearby
  code, never invented rules.
- `directory-conventions` only reports a mismatch with visible repository
  layout or policy.

## Severity, confidence and evidence

- `blocker`: data loss, exposed credentials, authorization bypass, remote code
  execution or another severe failure on a common path.
- `major`: incorrect behaviour on realistic inputs, swallowed errors, missing
  cleanup, missing tests for a high-risk change or documented-policy
  violations that affect behaviour.
- `minor`: edge-case defects, untested failure paths, maintenance risk or
  user-facing gaps.
- `nit`: style, wording or small readability suggestions.

Each finding carries `confidence` in `0..1` and concrete `evidence` entries
with a `kind`, detail and optional path/line. A completed verdict is judged by
the verifier's confidence, not the finder's initial confidence: a `refuted`
verdict always stays `refuted`, and a `confirmed` verdict below
`review.lowConfidenceThreshold` (default `0.5`) becomes `low_confidence`.
`unknown` is reserved for verifier failure, malformed/empty output, missing
verification, or disagreeing verifiers.

Low-confidence confirmations never block, force a `comment` verdict instead of
`approve` and are not published; `unknown` findings have the same non-blocking,
non-publishing behavior. Both remain in the JSON payload. The review body
discloses unknown candidates and low-confidence confirmations in separate
one-line counts. Refuted findings likewise remain only in the payload and
telemetry.

## Selecting and overriding criteria

`review.criteria` selects and orders criterion ids. Omit it to use all built-in
criteria plus any configured custom criteria. Duplicate ids, unknown ids and
malformed overrides fail with `CONFIG_INVALID` before a model runs.

A repository overrides a criterion by defining a custom criterion with the same
id in its Assay configuration; it adds a criterion by using a new id. Precedence
is `review.customCriteria` > built-in `v1` asset. Custom criteria require all
asset fields, including an example finding whose `criterion` matches the id:

```json
{
  "review": {
    "criteria": ["security", "naming"],
    "customCriteria": [
      {
        "id": "naming",
        "name": "Naming",
        "summary": "Names should describe intent.",
        "prompt": "Check public names against the domain vocabulary used nearby.",
        "severityGuidance": "minor for misleading public names; nit for abbreviations.",
        "exampleFinding": {
          "criterion": "naming",
          "severity": "minor",
          "title": "Public helper name hides its side effect",
          "body": "The name suggests a pure lookup but the helper writes a cache entry.",
          "confidence": 0.8,
          "anchor": { "path": "src/example.ts", "startLine": 12, "side": "RIGHT" },
          "evidence": []
        }
      }
    ]
  }
}
```

No framework code changes are needed for a repository-specific criterion.
Conflicting custom ids, duplicate selections and example findings with a
mismatched criterion are rejected.

## Prompt assets and versioning

The finder prompt renders the selected assets with the criteria version, the
criterion ids and the shared finding example from `FINDING_DRAFT_EXAMPLE`. The
finding output contract is the strict `findingDraftSchema`; the review payload
contract is described in the README. Prompt changes that alter behaviour should
ship as a new versioned directory (`v2`) with tests; `v1` stays stable for
replayed runs and overrides.

Fixture tests in `test/criteria.test.ts` validate every asset, selection,
override precedence and prompt rendering, and compile a finding for every
criterion plus a clean fixture with no findings. Model-quality fixture
evaluation is part of the gated evaluation work (#19).
