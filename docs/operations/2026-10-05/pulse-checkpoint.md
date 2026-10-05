# PULSE checkpoint — 5 October 2026

I paused question-driven diagnostics and froze the current implementation on `pulse-reliability-20261005`. This checkpoint saves the work for review and resumption; it does not certify production answer quality.

## Saved behavior

- I kept document follow-ups bound to the requested parties, election cycles and editions. Conversation history identifies what to retrieve; previous answers are not factual evidence.
- I separated stored-document availability from passage retrieval and kept document-only questions focused on their requested sources.
- I improved selection of substantive manifesto, legal and amount passages, retaining complete source sentences and enumeration boundaries instead of treating contents listings as evidence.
- I preserved material financial, eligibility and feasibility qualifications through exact delivered quotations with source hashes and offsets. The reproduced Treasury false refusal and duplicated MTSP introduction pass the preserved-answer checks. Lexical checks do not establish universal semantic correctness.
- I retained usage accounting across a primary-model failure and fallback, and recorded completed work when a streamed response is cancelled.

## Verification

I verified the frozen 57 implementation/test/fixture paths against the exact locked dependency tree: Next.js 16.3.7, Clerk 7.9.8 and Vitest 4.1.11.

| Check | Result |
| --- | --- |
| Offline regressions | 2,909 passed; 2 paid tests skipped; exit 0 |
| Typecheck | Exit 0 |
| Scoped lint | 0 errors; 43 warnings; exit 0 |
| Native production build | Exit 0 |
| Qualification review | 28 negative controls and 4 supported-answer controls passed |
| Frozen source hashes | Unchanged |

The first checks used shared dependencies that differed from the lockfile. I retained those results, installed isolated locked dependencies, regenerated build output, and repeated the required checks. A stale generated-type failure was resolved by regenerating the build output; I did not suppress types or change source code to accommodate it. The build retains middleware/metadata warnings.

## Unfinished acceptance

I have not rerun paid question acceptance on this frozen version or deployed it. The preceding 13-turn diagnostic retained its original 12 automated passes and Treasury refusal failure. Additional manual findings include an extra recommendation actor, an omitted public-funding definition and comparison-point word limits. The current Treasury/MTSP changes are verified against preserved answers, not newly generated production answers.

I preserved the reviewed document-response instruction-order proposal separately and left it unapplied when diagnostics were paused. Fresh generation checks and the broader frozen acceptance set remain necessary before a production release. The primary answer allowance increased from 2,048 to 4,096 output tokens with high reasoning effort; actual usage can increase when this implementation is activated.

## Roadmap reconciliation

I checked the hash-bound v2.4 planning edition of 19 September against the inherited v2.3 specification. The sequence remains canonical ingestion, curated X (3.5), party statements (3.6), entity discovery (3.7), then Election Intelligence (4). Full analytical memory and Verified Intelligence remain later work.

The existing PostGIS foundation already contains municipality, ward and voting-district structures. The existing IEC screen reads party sentiment and election-related news; regional map values and parts of its election metadata are hard-coded. Phase 4 should extend these existing structures with validated official results and vintage-matched geographic links.

IEC, Madlanga and geography acquisition continues in its established lane. Polygon conversion, duplicate/vintage reconciliation and source validation must finish before ingestion. I did not change schemas, production data, dashboard behavior or the roadmap definition in this checkpoint.
