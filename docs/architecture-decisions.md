# Architectural decision register

Recorded 17 October 2026. This register preserves decisions; it does not amend
[Roadmap v2.4](roadmap-v2.4/OpenPulse-Roadmap-v2.4.txt), authorize a release or
claim that a planned architecture is implemented. See
[the foundation](../OPENPULSE-FOUNDATION.md) and [current state](../CURRENT-STATE.md).

| ID | Status / authority | Decision and reason | Implementation boundary |
| --- | --- | --- | --- |
| OP-001 | Founder-approved requirement; v2.4 and 17 October continuity instruction | Build interconnected South African political intelligence with PULSE as the main evidence interface. Preserve the five compounding assets. | Current delivery is partial; tables/documents alone are not a completed intelligence graph. |
| OP-002 | Founder-approved requirement; 16–17 October entity discussion | Person scope includes civic, labour, business, media, witnesses and other relevant people. Government office is not identity eligibility. | Existing person readers still require dated role/tenure; broad identity-only publication is unfinished. |
| OP-003 | Founder-approved requirement | Canonical IDs persist. Corpus discovery and curated bulk intake both feed source-backed reconciliation. Names and confidence cannot silently create/merge identities. | Live organization publication preserves IDs; new person tools prepare candidates only. |
| OP-004 | Founder-approved requirement | Separate identity, aliases, affiliation, tenure, geography, legal status and event participation. Evidence for one is not evidence for all. | Source-bound appointment/tenure checks exist; no general claim/relationship system is thereby complete. |
| OP-005 | Founder-approved requirement; v2.4 | Relationships require typed supporting evidence. Co-occurrence and social interactions remain observations. | Legacy co-occurrence code now emits neutral/mentioned placeholders; historical rows and a richer graph need separate review. |
| OP-006 | Founder-approved requirement; v2.4 | Geography is fundamental; preserve codes, boundary versions and explicit evidence applicability. Elections/statistics need structured measures. | Imported spatial foundation and document corpus exist; full electoral/statistical geographic joins are not validated. |
| OP-007 | Founder-approved requirement; v2.4 | Party publicity stays separate from third-party sentiment/narratives; statements use dedicated positioning retrieval. Curated X is not representative public opinion. | Dedicated statement/X scopes remain planned or deferred in this audit. |
| OP-008 | Implemented engineering decision; dated release evidence | One shared source-revalidating entity reader serves pages, watchlists and PULSE. Cache immutable source archives only; check live ownership/heads/source text per request. | Organization path released; latest general-person work is outside it. See 17 entity migration mappings and `final-live-release.json` referenced in current state. |
| OP-009 | Implemented engineering decision; dated release evidence | Run discovery/enrichment in bounded background jobs and overlap entity reads with other retrieval. Preserve checkpoints and idempotent replay. | Ten-record scan pages, 100-observation writes, 15-second route/lookup bounds; 250 ms extra collection allowance is not total answer latency. |
| OP-010 | Implemented client/evaluation boundary | Microsoft-Decision-1 assists background assessment, with versioned caching/coalescing. A decision score never grants source authority or promotion. | Synthetic 24-call diagnostic only; real-world improvement and production assessment usage are not established. |
| OP-011 | Founder-approved operating requirement | Founder relays external-worker instructions. The lead owns independent review and authorized repairs; do not launch/contact workers without explicit permission. | An incorrectly started run was stopped. A separate research package exists; its “supported” labels are unaccepted. |
| OP-012 | Founder-approved continuity requirement, 17 October | Keep stable vision separate from changing status and handoff. Record evidence dates and discrepancies. Update status/handoff after substantial work; change foundation only with founder approval. | Implemented by the root context documents and AGENTS navigation. No release or implementation authorization follows from a status entry. |

## Proposals and assumptions that are not decisions

- A dedicated broad person register, context-anchor allocator, publication format
  and source-policy expansion were discussed but **not implemented or frozen**.
  Choose their design against the current code and reviewed real evidence; do not
  describe those discussions as a migration already written.
- Three source references are a research check, not three independent verifications.
  Publisher independence, retained passages, identity correspondence and attribution
  still need proof. The next research import contract is not accepted merely because
  an offline artifact checker passes.
- Publication review automation must meet the founder's accuracy, speed, scale and
  low-manual-work requirements. The old design's permanent per-person manual gate
  and unrestricted automatic promotion are not interchangeable approved policies.
- Structured query adapters and geographic joins are necessary intended connections,
  not permission to implement arbitrary SQL generation or every Phase 7 subsystem.
- Current unlabelled corpus observations and synthetic cases are diagnostics, not a
  blind accuracy benchmark. The planned PULSE evaluation remains explicitly held.

Record new decisions with a date, founder/implementation/proposal status, evidence
pointer and consequences. Supersede explicitly; preserve unresolved disagreements.
