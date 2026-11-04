---
name: openpulse-entity-intelligence
description: Build or review OpenPulse Phase 3.7 entity intelligence — identities, mentions, matters, relationships, publication, dependency and correction records, Decision-1 proposals and entity-first PULSE answering. Use when a task changes or evaluates those product behaviours, not for ordinary political questions or copy edits.
---

# Entity Intelligence (Phase 3.7)

Most of what follows are 3.7 build requirements, not deployed behaviour: check the current
milestone and the actual files before relying on any path. Governing documents: `docs/phase-3/entity-intelligence/design-2026-11-03.md` (founder-
approved in principle) and the current milestone plan beside it. Read the design's
sections 5, 6, 9, 10, 12 and 14 before changing behaviour.

## Non-negotiable rules
- **One permanent ID**: `entities.id` is the canonical identity; registers and bindings
  attach authority to it. Check existing identities, aliases and role history before
  creating one. Publication is cumulative: a new batch never hides an earlier identity.
- **False merges are worse than unresolved**: when in doubt, stay unresolved.
- **Automatic linking**: only when exactly one identity matches *and* a confirming fact
  agrees (role in office at the source date, party, geography). Otherwise the founder
  review queue.
- **Levels**: confirmed (stated as fact, cited), probable (shown with label and reason,
  never a conclusion, never merges), unresolved (internal only).
- **Matters** are entities with anchors (issuing authority, jurisdiction, record type,
  reference). An equal reference number establishes the same matter only within the
  same issuing authority, jurisdiction and record type. A reused number under another
  authority is not a same-matter anchor; it stays separate unless a verified explicit
  source cross-reference connects them. Shared people, topic or dates are at most a
  *potential* connection.
- **Relationships** use the fixed, source-stated vocabulary (member of, leader of, holds
  office in, employed by, appointed to, candidate for, testified at, implicated in,
  investigated by, refers to, party to, located in), used only for what the source
  states. Co-occurrence never creates a relationship; shared membership creates no
  person-to-person edge (each person may still have their own sourced `member of`). No
  allegation by association. Keep the exact legal status and date the source establishes:
  allegation, charge, commission finding and conviction are not interchangeable.
- **Sources**: X/social posts are never authority. IEC candidate records confirm
  candidacy, not that a news "J. Smith" is that candidate. No ID numbers stored.
- **Dependencies and corrections**: every link, fact, relationship and derived output
  records what it was built from (`entity_dependencies`); retraction marks and queues
  dependents for re-evaluation, never deletes or reassigns silently.
- **Storage**: compact mentions (pointer + span + reason codes), never text copies; every
  write loop bounded; daily storage budget alarmed.

## Decision-1 (decision model)
`lib/entities/decision-client.ts` → `createDecisionClient({ endpoint, deployment, apiKey }).assess(state, question)`
with 2–10 options; South Africa North endpoint
`https://openpulse1-api-resource.services.ai.azure.com/providers/microsoft/v1/systemone`.
The client accepts 2–10 choices and a serialized request ≤12,000 bytes and returns a
proposal; it is not an acceptance gate. It **proposes only**. Planned gates: errors, timeouts and near-ties (margin < 0.3) → unresolved;
a clear choice without a confirming fact → review; auto-link needs deterministic single
match + confirming fact + thresholds (probability ≥ 0.9, margin ≥ 0.5 until calibrated).
For matters it keeps the deterministic result on error or near-tie, never upgrades
`potential` to `same`, and sends a conflict with a deterministic `same` to review. Evaluations run
under openpulse-evidence-evaluation with an approved call cap; wrong-person links must be 0.

## Reranking
Cohere Rerank orders evidence *within* the set already eligible for the resolved identity
and question type; it never chooses an identity. Planned switch `OPENPULSE_RERANK` defaults
to `off`; `shadow` records a bounded alternative order but delivers the original evidence
and order unchanged; on missing credentials, timeout, error or oversized input the normal
path continues. Log IDs, hashes and metrics, not question text. Paid shadow calls need an
approved cap; production activation only after independent review and the release gate.

## Acceptance
Each milestone exit needs independent evidence: real questions, the delivered passages,
wrong-match cases (including the matter false-merge tests) and a demonstrated correction
propagating to its dependants; reviewer check before the founder. Rehearsal database
first; production migrations only with founder approval. Entity discovery jobs stay
paused until milestone 3.
