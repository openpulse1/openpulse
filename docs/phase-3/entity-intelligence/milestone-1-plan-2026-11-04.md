# Entity intelligence — Milestone 1 (Foundation) Implementation Plan

Steps use checkboxes (`- [ ]`) for tracking. Each task ends with an independently testable deliverable.

**Goal:** Person and matter identities on Azure with cumulative publication and a dependency record for every link, plus Decision-1 as the 3.7 decision model and a Cohere Rerank 3.5 (Bedrock) client running in shadow mode.

**Architecture:** Finish Task 1's cumulative person publication and extend it with matters (an `entity_type` value plus anchor and participant tables) and an append-only `entity_dependencies` table written by the same database functions that store links. Decision-1 answers bounded choice questions (identity match, same matter, relationship stated) and only ever *proposes*: deterministic rules and the founder decide. Cohere reranks inside an already-eligible evidence set in shadow mode and never chooses an identity.

**Tech Stack:** TypeScript (Next.js 16, zod, vitest), PostgreSQL 17 on Azure (migrations in `supabase/migrations/`), Azure Foundry Microsoft-Decision-1 (South Africa North), Amazon Bedrock `cohere.rerank-v3-5:0` (eu-central-1) via `@aws-sdk/client-bedrock-agent-runtime`.

**Spec:** `docs/phase-3/entity-intelligence/design-2026-11-03.md` (sections 5, 6, 9, 12, 14, 16, 17). Founder decisions of 4 Nov 2026 add: Decision-1 used as fully as the evidence rules allow (no Jev); Cohere Rerank on AWS Bedrock.

## Global Constraints

- One permanent ID: `entities.id` is the canonical ID everywhere; registers and bindings attach authority to it.
- False merges are worse than unresolved candidates: when in doubt a candidate stays unresolved.
- Automatic linking only when exactly one identity matches **and** a confirming fact agrees; everything else goes to the founder review queue.
- A model (Decision-1) may propose; it never decides alone, never merges identities and its output is never evidence.
- A reranker never chooses an identity; it orders evidence already eligible for the resolved identity and question type.
- X/Twitter and social platforms are never an authority source.
- No ID numbers or unneeded personal data stored (POPIA); public-role information only for private individuals.
- Data API lookups batched at ≤200; request bodies ≤8 MB; bounded writes with CPU and storage guards.
- Embeddings stay OpenAI `text-embedding-3-small`.
- Build and verify on `openpulse_rehearsal` (same Azure server) first; every migration, production write and paid call needs its own founder approval at the gate named in the task.
- Commits only after the founder says "commit it"; never push without approval. Work in the worktree from Task 1, so main's protected staged diff (`9b8160f5dade29f6`) and stashes are never touched.
- Devlog in `docs/dev-logs/YYYY-MM-DD.md` (SAST), first person, no tooling mentioned.

## Review Focus

1. **Same reference number, different issuing authority** (a tender "RFQ 12/2025" from two departments): must stay two matters — pinned in Task 3 (`classifyMatterPair` test b).
2. **A later batch that omits an earlier identity**: the earlier identity must stay visible and must not duplicate when re-published — pinned in Task 5 (two-batch proof).
3. **Decision-1 timeout, HTTP error, malformed or near-tied answer**: the mention must stay `unresolved`, never fall to a guess — pinned in Task 6 (`gateIdentityProposal` failure and near-tie tests).
4. **A Decision-1 "match" without a confirming fact**: must go to review, never auto-link — pinned in Task 6 (`gateIdentityProposal`).
5. **Bedrock unavailable, slow, or >100 passages**: the original order is returned and the request is bounded — pinned in Task 7 (`rerankPassages` tests).

---

### Task 1: Worktree, Task 1 baseline and rehearsal database

**Files:**
- Create worktree: `/home/lunga/openpulse-worktrees/entity-m1-20261105` on branch `entity-m1` from `main` (`d12e35d` or later)
- Copy in (from main's working tree, byte-identical, sha256 recorded): `supabase/migrations/20261017010000_general_person_identity_evidence.sql`, `lib/entities/person-identity.ts`, `lib/entities/person-readiness.ts`, `lib/entities/person-research.ts`, `lib/entities/repository.ts`, `__tests__/person-publication-task1.test.ts`, `__tests__/person-publication-task1-db.test.ts` and every other file the Task 1 tests import that is uncommitted on main
- Create: `scripts/entities/rehearsal-restore.sh`

- [ ] **Step 1:** Create the worktree; copy the Task 1 files; record `sha256sum` of each in `docs/phase-3/entity-intelligence/m1-baseline-hashes.txt`.
- [ ] **Step 2:** Run `npx vitest run __tests__/person-publication-task1.test.ts __tests__/person-identity.test.ts` and `npx tsc --noEmit`. Expected: tests pass, zero type errors in the copied files (pre-existing repo-wide lint debt is out of scope per spec §16).
- [ ] **Step 3:** Write `scripts/entities/rehearsal-restore.sh <dump.s3-key>`: download the newest `azure-nightly/` backup with its `SHA256SUMS`, verify, create database `openpulse_rehearsal` on `pg-openpulse-primary-prod` (fails if it exists unless `--replace`), `pg_restore --exit-on-error`, then compare every table count with the manifest.
- [ ] **Step 4 (founder gate: production server write):** Run the restore once approved. Expected: all manifest counts equal; `openpulse` untouched (row counts before/after identical).
- [ ] **Step 5:** Commit the baseline and script (after "commit it").

### Task 2: Apply Task 1's cumulative person publication on rehearsal

**Files:**
- Modify: `supabase/migrations/20261017010000_general_person_identity_evidence.sql` (only where it fails against the current Azure schema; every change listed in the commit message)
- Test: `__tests__/person-publication-task1-db.test.ts` (runs against `OPENPULSE_REHEARSAL_URL`)

**Interfaces:**
- Produces (SQL, existing names kept): `publish_person_identities(p_request jsonb)`, `list_readable_person_identities(p_after text, p_limit int, p_revision text, …)`, `person_publication_revision()`.

- [ ] **Step 1 (founder gate: rehearsal migration):** Apply the migration to `openpulse_rehearsal` inside a transaction (`psql -v ON_ERROR_STOP=1 -1`). Expected: commits. If it fails, fix the smallest incompatibility, record it, re-run from a fresh restore.
- [ ] **Step 2:** Run the database test file against rehearsal. Expected: the mixed X/Y/Z case from 18 Oct passes — Y accepted, X blocked with its readiness diagnostic, Z visible with a stale-proof diagnostic.
- [ ] **Step 3:** Commit.

### Task 3: Matters

**Files:**
- Create: `supabase/migrations/20261105090000_entity_matters.sql`
- Create: `lib/entities/matters.ts`
- Test: `__tests__/entity-matters.test.ts`, `__tests__/entity-matters-db.test.ts`

**Interfaces:**
- Produces (SQL): `entity_type` gains `'matter'`; table `entity_matter_anchors(entity_id uuid references entities(id), issuing_authority text, jurisdiction text, record_type text, reference text, normalized_reference text, source_identity text, source_record_id text, source_sha256 text, created_at timestamptz)` with unique `(issuing_authority, jurisdiction, record_type, normalized_reference)`; table `entity_matter_participants(matter_id uuid, entity_id uuid, role text check in ('witness','implicated_person','investigator','evidence_leader','complainant','respondent'), level text check in ('confirmed','probable','unresolved'), source_identity text, source_record_id text, source_sha256 text, span_start int, span_end int, created_at timestamptz)`; function `store_matter(p jsonb) returns uuid` (refuses an anchor already owned by another matter).
- Produces (TS):
  - `normalizeMatterReference(raw: string): string` — uppercase, collapse whitespace, unify `/`, `-` and `.` separators; never strips digits.
  - `interface MatterRecord { id: string; anchors: { issuingAuthority: string; jurisdiction: string; recordType: string; normalizedReference: string }[]; explicitReferences: { matterId: string; sourceRecordId: string; passage: string }[] }`
  - `classifyMatterPair(a: MatterRecord, b: MatterRecord): { relation: 'same' | 'potential' | 'distinct'; basis: 'explicit_reference' | 'shared_hard_anchor' | 'subject_overlap' | 'none' }`

- [ ] **Step 1: Write the failing tests** in `__tests__/entity-matters.test.ts`:
  - (a) same people, department and subject, different references → `{ relation: 'potential', basis: 'subject_overlap' }` when only overlap facts are supplied, `'distinct'` when none.
  - (b) identical `normalizedReference` with different `issuingAuthority` → `relation: 'distinct'`.
  - (c) an explicit reference (a parliamentary question naming the tender) → `{ relation: 'same', basis: 'explicit_reference' }`.
  - `normalizeMatterReference('rfq 12 / 2025') === normalizeMatterReference('RFQ-12-2025')`; `'RFQ 12/2025' !== 'RFQ 13/2025'` after normalising.
- [ ] **Step 2:** Run `npx vitest run __tests__/entity-matters.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement `lib/entities/matters.ts`. Only an explicit reference or a shared anchor with identical authority, jurisdiction and record type yields `same`; never shared people, topic or dates.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5 (founder gate: rehearsal migration):** Write the migration; DB test against rehearsal: `store_matter` twice with the same anchor for two different matters → second call raises `MATTER_ANCHOR_OWNED`; a madlanga-style matter with a `witness` participant round-trips. Apply to rehearsal.
- [ ] **Step 6:** Commit.

### Task 4: Dependency records for every link

**Files:**
- Create: `supabase/migrations/20261105100000_entity_dependencies.sql`
- Test: `__tests__/entity-dependencies-db.test.ts`

**Interfaces:**
- Produces (SQL): table `entity_dependencies(dependent_kind text check in ('evidence_connection','authority_binding','matter_participant','fact','relationship','answer_cache','brief','entity_page','summary'), dependent_id text, depends_on_kind text check in ('entity','authority_binding','evidence_connection','matter','source_record','publication'), depends_on_id text, created_at timestamptz default clock_timestamp(), primary key (dependent_kind, dependent_id, depends_on_kind, depends_on_id))`, append-only (update/delete refused by trigger); function `entity_dependents(p_kind text, p_id text, p_max_depth int default 6) returns table(dependent_kind text, dependent_id text, depth int)` (recursive, cycle-safe); view `entity_links_missing_dependencies` (every connection, binding and participant with no dependency rows). Also: table `entity_reevaluation_queue(dependent_kind text, dependent_id text, reason text, triggered_by_kind text, triggered_by_id text, created_at timestamptz, resolved_at timestamptz)`; function `retract_evidence_connection(p_id text, p_reason text) returns integer` — marks the connection retracted (never deletes it), queues every row returned by `entity_dependents` as `needs_reevaluation` and returns how many were queued; nothing is reassigned.
- Writers: `store_evidence_connections`, `store_authority_binding` (as replaced by Task 2's migration), `publish_person_identities` and `store_matter` each insert their rows' dependencies in the same transaction.
- As built (5 Nov): dependency rows are written by AFTER INSERT triggers on `entity_authority_bindings`, `entity_evidence_connections` and `entity_matter_participants`, in the writer's transaction, so the four writers are not rewritten; existing rows are backfilled. Because connection rows are immutable, retraction is recorded in `entity_evidence_retractions`. Retracted connections are excluded from evidence reads by `20261105110000_entity_retraction_reads.sql` (both evidence lookups, through which the query-context functions and `lookup_entity_evidence` read); Task 5 Step 3 checks that a retracted connection no longer reaches the lookup.

- [ ] **Step 1:** Write the failing DB test: after publishing one person with one evidence connection, `select count(*) from entity_links_missing_dependencies` = 0; `entity_dependents('entity', <id>)` returns the binding and the connection; an `update` on `entity_dependencies` raises; `retract_evidence_connection` on that connection returns the number of its dependents, the connection still exists with a retraction marker, and the queue holds one row per dependent.
- [ ] **Step 2:** Run against rehearsal. Expected: FAIL (table missing).
- [ ] **Step 3 (founder gate: rehearsal migration):** Write the migration (`create or replace` of the four writers, each adding its dependency inserts). Apply to rehearsal.
- [ ] **Step 4:** Run the test. Expected: PASS. Also run every existing entity DB test against rehearsal. Expected: no regressions.
- [ ] **Step 5:** Commit.

### Task 5: Two-batch proof (milestone exit evidence)

**Files:**
- Create: `scripts/entities/two-batch-proof.ts`, `__tests__/fixtures/entity-m1/batch-a.json`, `batch-b.json`
- Output: `~/openpulse-evidence/entity-m1-two-batch-<date>/results.json`

**Interfaces:**
- Consumes: `publish_person_identities`, `list_readable_person_identities`, `store_matter`, `entity_links_missing_dependencies`.

- [ ] **Step 1:** Fixtures from real held sources: batch A = 3 Madlanga participants (incl. Andrea Johnson, IDAC) + 2 MPs + 2 matters; batch B = one of A's people re-published with an added role, 2 new people, A's other people omitted, plus a matter carrying the same reference number from a different authority.
- [ ] **Step 2:** Script publishes A, then B, then B again (replay), on rehearsal, and asserts: every identity from A and B readable exactly once; the re-published person keeps one canonical ID and both source-backed office claims remain in the publication history (receipts and binding versions), nothing overwritten (Task 1 publishes profiles with `role: null` by design; a published role history is Milestone 2); the replay inserts nothing; the cross-authority matter is a separate matter; `entity_links_missing_dependencies` is empty. Writes `results.json` with a strict `verdict`.
- [ ] **Step 3:** Correction demonstration (design §12 and §17 require it at every milestone): retract one evidence connection on rehearsal through `retract_evidence_connection(p_id text, p_reason text)` (added by Task 4's migration: marks the connection retracted, never deletes it) and record that `entity_dependents` lists every dependent record and each is marked `needs_reevaluation` with nothing reassigned.
- [ ] **Step 4:** Run it. Expected: `"verdict": "PASS"`.
- [ ] **Step 5:** Commit.

### Task 6: Decision-1 as the 3.7 decision model

**Files:**
- Create: `lib/entities/decision-questions.ts`, `lib/entities/decision-gate.ts`, `scripts/entities/evaluate-decision-1.ts`
- Create: `__tests__/fixtures/entity-golden/identity-cases.json`, `matter-cases.json`, `relationship-cases.json`
- Test: `__tests__/entity-decision-questions.test.ts`, `__tests__/entity-decision-gate.test.ts`
- Uses (unchanged): `lib/entities/decision-client.ts` (`createDecisionClient(config, fetcher).assess(state, question, signal)` → `{ choice, probabilities, confidence?, usage, latencyMs, deployment, clientVisible: false }`), `lib/entities/decision-assessor.ts`

**Interfaces:**
- Produces:
  - `identityMatchQuestion(mention: { surface: string; passage: string; sourceDate: string; publisher: string }, candidates: { entityId: string; name: string; roles: string[]; party?: string; geography?: string }[]): { state: string; question: DecisionQuestion; optionToEntity: Record<string, string | null> }` — options `c1..c8` per candidate plus `neither` and `insufficient_evidence`; at most 8 candidates; `state` ≤ 12,000 bytes.
  - `sameMatterQuestion(a: MatterRecord & { summary: string }, b: MatterRecord & { summary: string }): { state: string; question: DecisionQuestion }` — options `explicitly_same`, `subject_overlap_only`, `unrelated`, `insufficient_evidence`.
  - `type RelationshipType = 'member_of' | 'leader_of' | 'holds_office_in' | 'employed_by' | 'appointed_to' | 'candidate_for' | 'testified_at' | 'implicated_in' | 'investigated_by' | 'refers_to' | 'party_to' | 'located_in'` (spec §6.2's fixed vocabulary; exported from `decision-questions.ts` until Milestone 3 gives it a home).
  - `relationshipStatedQuestion(passage: string, subject: string, predicate: RelationshipType, object: string)` — options `stated`, `not_stated`, `contradicted`.
  - `type Proposal = { kind: 'identity' | 'matter' | 'relationship'; choice: string; probability: number; margin: number; latencyMs: number }`
  - `gateIdentityProposal(p: Proposal | Error, ctx: { exactlyOneDeterministicMatch: boolean; confirmingFact: boolean; deterministicEntityId: string | null; optionToEntity: Record<string, string | null>; thresholds: { minProbability: number; minMargin: number } }): { outcome: 'auto_link' | 'review' | 'unresolved'; reason: string }` — `auto_link` also requires `optionToEntity[choice]` to be non-null and equal to `deterministicEntityId`; a confident choice of a different candidate goes to `review` (`CHOICE_CONFLICTS_DETERMINISTIC`). (Added 5 Nov after review: booleans alone allowed a link to the wrong candidate.)
  - `gateMatterProposal(p: Proposal | Error, deterministic: ReturnType<typeof classifyMatterPair>): 'same' | 'potential' | 'distinct' | 'review'` — Decision-1 can only *downgrade* (`same` → `review` when it says `unrelated`); it never upgrades `potential` to `same`; an error or near-tie leaves the deterministic result unchanged.
- Thresholds: proposed from the evaluation in Step 6 and fixed in this plan before Milestone 3 uses them; until then `auto_link` additionally requires `probability ≥ 0.9` and `margin ≥ 0.5`, and any answer with `margin < 0.3` is a near-tie and stays `unresolved`.

- [ ] **Step 1: Write the failing tests:**
  - `gateIdentityProposal(new Error('DECISION_HTTP_503'), …)` → `{ outcome: 'unresolved' }`.
  - choice `c1` at probability 0.95, margin 0.9, `confirmingFact: false` → `review`.
  - choice `c1` at 0.95/0.9 with `exactlyOneDeterministicMatch: true, confirmingFact: true` → `auto_link`.
  - near-tie: choice `c1` at 0.55, margin 0.1 → `unresolved` (never `review`, never `auto_link`); choice `neither` or `insufficient_evidence` → `unresolved`.
  - a clear but unconfirmed choice: `c1` at 0.8, margin 0.6, `confirmingFact: false` → `review`.
  - `gateMatterProposal` with deterministic `potential` and Decision-1 `explicitly_same` → `'potential'`; deterministic `same` and Decision-1 `unrelated` → `'review'`.
  - `identityMatchQuestion` with 9 candidates throws `TOO_MANY_CANDIDATES`; state over 12,000 bytes throws `DECISION_INPUT_TOO_LARGE` (truncate the passage around the mention to 1,500 characters first).
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement both modules.
- [ ] **Step 4:** Run them. Expected: PASS.
- [ ] **Step 5:** Golden sets (spec §14): at least 60 identity cases (identical names, office/party changes, abbreviations, person names that are places, non-office-holders, Madlanga participants, Nasiphi Moya, IDAC/Andrea Johnson), 20 matter cases including false-merge cases (a)–(c), 20 relationship cases. Each case has the founder-checkable expected answer and its source passage.
  Include the two live failures of 4 Nov 2026 as answer-level cases for milestone 6:
  "what is the latest on the madlanga commision" (answered from one 30 Aug news item and
  retrieved no commission documents although 112 Madlanga chunks were held) and "What
  narratives are building around LGE 2026?" (fourteen current articles counted but not
  delivered; one headline used as evidence).
- [ ] **Step 6 (founder gate: paid calls, ≤ 500 calls):** `evaluate-decision-1.ts` runs every case through the SA-North `Decision-1` deployment (endpoint `https://openpulse1-api-resource.services.ai.azure.com/providers/microsoft/v1/systemone`, key from Key Vault), with `createDecisionAssessor` concurrency 2, and writes per kind: wrong-person links (must be 0 under the proposed thresholds), correct abstentions, extra correct links versus the deterministic resolver alone, p50/p95 latency, input/output tokens and cost per 1,000 decisions. Proposes the thresholds.
- [ ] **Step 7:** Commit; thresholds and evaluation table go into this plan (section "Decision-1 thresholds") for founder approval.

### Task 7: Cohere Rerank 3.5 on Bedrock, shadow mode

**Files:**
- Create: `lib/ai/rerank-bedrock.ts`, `__tests__/rerank-bedrock.test.ts`
- Modify: `lib/ai/agent-context.ts` (agent and report paths only), `package.json` (`@aws-sdk/client-bedrock-agent-runtime`, exact version)

**Interfaces:**
- Produces: `rerankPassages(query: string, passages: { id: string; text: string }[], opts: { topN: number; deadlineMs: number }): Promise<{ order: string[]; scores: Record<string, number>; latencyMs: number } | null>` — region `eu-central-1`, model ARN `arn:aws:bedrock:eu-central-1::foundation-model/cohere.rerank-v3-5:0`; credentials `BEDROCK_RERANK_ACCESS_KEY_ID` / `BEDROCK_RERANK_SECRET_ACCESS_KEY`; `null` on any error, timeout, missing credentials or `passages.length > 100`; each passage text truncated to 4,000 characters.
- `OPENPULSE_RERANK` = `off` (default) | `shadow`: in `shadow`, agent/report retrieval calls `rerankPassages` after the eligible set is built, logs `{ event: 'rerank_shadow', queryHash, deliveredOrder, rerankOrder, latencyMs }` and **delivers the original order unchanged**.

- [ ] **Step 1: Write the failing tests** (SDK mocked): success returns the model's order; a thrown `ThrottlingException`, an aborted call past `deadlineMs`, missing env and 101 passages each return `null`; with `OPENPULSE_RERANK=shadow` the delivered passages equal the non-rerank order exactly.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS; `npx tsc --noEmit` clean.
- [ ] **Step 5:** Shadow mode is verified on rehearsal only (backend run locally against `openpulse_rehearsal` with the Bedrock key, at most 50 queries, about US$0.10). Production activation is Task 8 Step 4, after the independent review.
- [ ] **Step 6:** Commit.

### Task 8: Milestone 1 gate

- [ ] **Step 1:** Independent code and evidence review of the branch: migrations, dependency coverage, matter rules, Decision-1 gates, shadow rerank, protections.
- [ ] **Step 2:** Founder evidence pack: two-batch `results.json`; the three matter false-merge cases with their passages; the correction demonstration from Task 5 (one evidence connection retracted on rehearsal; every dependent record listed by `entity_dependents` and marked `needs_reevaluation`, nothing reassigned); the Decision-1 evaluation table and proposed thresholds; 20 rerank shadow comparisons.
- [ ] **Step 3 (founder gate: production migrations):** apply Task 2–4 migrations to `openpulse` in a maintenance window with a fresh nightly backup verified the same day; re-run the two-batch proof read-only queries against production.
- [ ] **Step 4 (founder gate: production setting):** with the next approved backend release, add Key Vault references `BEDROCK_RERANK_ACCESS_KEY_ID` / `BEDROCK_RERANK_SECRET_ACCESS_KEY` (secrets `openpulse-bedrock-rerank-key-id` / `-secret`) and `OPENPULSE_RERANK=shadow` on `app-openpulse-backend-prod`. Expected: `rerank_shadow` lines for agent queries; delivered answers unchanged; Bedrock spend inside its US$10 budget.
- [ ] **Step 5:** Devlog and handoff; entity discovery jobs stay paused until Milestone 3.

## How Decision-1 is used across 3.7 (beyond this milestone)

| Milestone | Decision-1 question | Gate |
|---|---|---|
| 1 (this plan) | identity match, same matter, relationship stated: evaluated and calibrated | proposes only |
| 2 Proof domain | assign Madlanga participants to matters and roles | review queue below thresholds |
| 3 Discovery v2 | is this surface a person, organisation, place, title or noise | deterministic rules first; Decision-1 for the residue |
| 4 Review queue | rank the queue by decision margin; pre-fill the proposed choice | founder decides |
| 5 Backfill | link historical mentions of accepted identities | same identity gate |
| 6 PULSE | which evidence domain answers this question (news / manifesto / PMG / commission / records) | deterministic sufficiency check stays authoritative |
| 7 Widen | significance triggers for background enrichment | budgeted |

## Decision-1 thresholds

Evaluation of 5 November 2026 on the golden set (102 cases, one call each, no errors; p50 385 ms, p95 465 ms; 64,416 input and 102 output tokens). Evidence: `~/openpulse-evidence/decision-eval-20261105T171759Z/`. The expected answers are research-checked and await the founder's sign-off at the gate.

| Kind | Cases | Correct | Direction of every miss |
|---|---:|---:|---|
| Identity | 61 | 51 | all `insufficient_evidence`; 0 wrong-person links |
| Matter | 20 | 8 | 10 `explicitly_same` answered `subject_overlap_only`, 2 `subject_overlap_only` answered `unrelated`, 1 `unrelated` answered `insufficient_evidence`; 0 false merges |
| Relationship | 21 | 16 | all `stated` answered `not_stated`; 0 false confirmations |

Proposed thresholds, for founder approval: keep auto-link at probability >= 0.9 and margin >= 0.5, and near-tie at margin < 0.3. Every grid point from probability 0.5 to 0.95 and margin 0.3 to 0.7 gave 19 to 24 links and 0 wrong-person links, so lowering them adds at most 3 links and has no evidence behind it. This is 21 confident links on one test set, used for both measuring and choosing, so it does not establish a low error rate; the true rate could still be around 13% at 95% confidence. Calibration continues on new cases at Milestone 3. The gate result (15 auto-links, 9 review, 37 unresolved) assumes the confirming fact is present, which is the most permissive case.

Open: the matter rubric reserves `explicitly_same` for a sourced cross-reference or a hard anchor, and these cases supply neither, so most matter misses reflect the question rather than the model. Matter labels and rubric need aligning before the matter score is used. The gate is unaffected, because Decision-1 can never upgrade a matter.
