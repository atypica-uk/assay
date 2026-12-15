# Follow-ups

Known gaps that are not scheduled yet. Move an item to an issue or roadmap when
it is picked up; keep the audit trail.

| ID | Gap | Source | Size |
| --- | --- | --- | --- |
| FUP-1 | `npm audit` reports a transitive `glob` advisory through `@opencode/util` (pulled by `@opencode/sdk`/Foundry). No fixed version is available in that tree; re-check when OpenCode updates its dependency. Assay does not call the affected glob paths directly. | #5 dependency review | S |
| FUP-2 | The evaluation harness scores objective outcomes (finding detection, verdicts, duplicates, cost). There is no judge or human rubric yet for subjective quality such as summary prose or suggestion usefulness; the corpus format leaves room for an optional rubric dimension. | #19 scope | M |
| FUP-3 | The isolated live test (`test/live/isolated.live.test.ts`) runs local-manual only (`ASSAY_LIVE=1` on a Linux host with a container daemon and provider credential); CI execution is deferred until release packaging lands, then revisit a WIF or secrets-gated ubuntu-latest job. | #16 / #22 | S |
