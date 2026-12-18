# Follow-ups

Known gaps that are not scheduled yet. Add new gaps with unique `FUP-n` IDs.
When a follow-up is picked up, link its tracking issue; when it is fixed, move
it to `Closed` below with the PR number so the audit trail survives.

Release-gating deferrals belong in a tracked GitHub issue linked from this
file.

| ID | Gap | Source | Size |
| --- | --- | --- | --- |
| FUP-1 | `npm audit` reports a transitive `glob` advisory through `@opencode/util` (pulled by `@opencode/sdk`/Foundry). No fixed version is available in that tree; re-check when OpenCode updates its dependency. Assay does not call the affected glob paths directly. | #5 dependency review | S |
| FUP-2 | The evaluation harness scores objective outcomes (finding detection, verdicts, duplicates, cost). There is no judge or human rubric yet for subjective quality such as summary prose or suggestion usefulness; the corpus format leaves room for an optional rubric dimension. | #19 scope | M |
| FUP-3 | The isolated live test (`test/live/isolated.live.test.ts`) runs local-manual only (`ASSAY_LIVE=1` on a Linux host with a container daemon and provider credential); release packaging landed in #22, so revisit a WIF or secrets-gated ubuntu-latest job next. | #22 | S |
| FUP-4 | Deterministic lexical duplicate merging (anchored and file-less, before verification) can still false-merge parallel same-template findings whose key nouns differ when their bodies are near-identical, and can miss heavily paraphrased or cross-criterion duplicates. Richer semantic duplicate detection (for example a bounded model-assisted pass) is not scheduled. | #72, #115 | M |
| FUP-5 | Isolated workspace masking opens copied files with `O_NOFOLLOW`, checks inodes against hidden files and verifies hidden paths absent from the view, but the scan and copy are not an atomic filesystem snapshot: a host process concurrently swapping directories during preparation could still race the traversal. Untrusted PR content alone cannot trigger this. A kernel-level filtered mount/snapshot would remove the residual. | #79 review | M |
| FUP-6 | `pull_request` `review_requested` events are not supported as review triggers, and label-triggered access checks the pull-request author rather than separately authorizing the label adder. Add explicit trigger-label/reviewer semantics if teams need maintainer-initiated reviews of bots or external authors. | #80 | S |
| FUP-7 | Brokered GitHub/HTTP plugins run under Foundry's explicit host-broker compatibility mode (`runtime.broker.mode: "host"`) because Assay supplies host policy and audit callbacks; the plugins omit their sidecar descriptors fail-closed. Move to Foundry's sidecar broker where possible once Foundry FUP-28 declarative policy/audit hooks (or an equivalent serializable plugin policy) land, then remove the forced host mode. | Foundry sidecar migration / FUP-28 | M |
| FUP-8 | `Review details` attributes refuted candidates to finder indices and the payload carries per-finding `sources`, but held-back candidates (unknown and low-confidence confirmations) are disclosed as counts only and resolved finder models are not attached to individual findings. Add opt-in held-back candidate listings and/or per-finder model labels if operators need them for debugging or model comparisons. | #115 review | S |

## Closed

| ID | Gap | Outcome | Closed by |
| --- | --- | --- | --- |
