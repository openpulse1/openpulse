---
name: openpulse-document-release
description: Review, prepare, publish or reconcile OpenPulse knowledge documents in knowledge_chunks — chunk loads, replacements, enrichment bindings, interrupted ingestion, and "is document X really current in production". Read-only reconciliation does not authorize publication, cleanup, embedding calls or extra production access.
---

# Document release pipeline

## Packages
The October release is a specific package, not the default for new documents:
- `~/openpulse-acquisition/2026-10-10-document-release/release.json`, SHA-256
  `4e7c69a1d1eef20f0cc3c93b10bb6f6b6611c1048975961ac8798ad07a943aed` (units ≤500 chunks).
- Enrichment directory `~/openpulse-acquisition/2026-10-11-phase3-enrichment-v5`; the
  SHA-256 of its `manifest.json` is
  `5f4aef092911d8bfdeb997433d1ffa03647a1a004d02946b051e2db67f2a6835`.
Exclude all 56 `LGE2026-nominations` units (16 Sep candidate list: masked ID numbers,
superseded by the 23 Oct list).

## Ingester `scripts/ingest-document-chunks.ts`
- Always `--release=… --sha256=…`, exactly one of `--dry-run` / `--execute`, and the
  `--enrichment` / `--enrichment-sha256` pair.
- `--dry-run`: no credentials, database or embedding calls; validates units and their
  enrichment. Run it for every unit you will touch; it passes only with
  `offline_chunk_integrity_pass`, the expected `enrichment_units` and
  `publication_metadata_holds: []` (exit 0 alone is not enough).
- `--execute --unit=ID --receipt=FILE --receipt-sha256=…`: the receipt binds the unit, its
  disposition (`new_ingest` when the title has no rows, `repair_replace` when it has rows)
  and the live fingerprint (target digest/rows, other-documents digest/rows).
- Credentials: set `NEXT_PUBLIC_SUPABASE_URL` (Azure Data API), `SUPABASE_SERVICE_ROLE_KEY`
  (Key Vault `openpulse-api-service-role-key`) and `OPENAI_API_KEY` explicitly before
  running. The script still falls back to `.env.local` for anything unset, so never leave
  one unset.
- The CLI stages 40 rows per request. Production runs used a driver that wraps it with
  8-row staging sub-batches, per-unit receipts and a journal
  (`~/openpulse-acquisition/2026-10-10-document-release/azure-repair-20261104/repair-driver.mts`);
  reuse a reviewed, hash-pinned driver like it rather than the bare CLI.

## What promotion guarantees, and what it doesn't
`promote_staged_document` atomically replaces the rows of exactly that `source_title` and
marks the run promoted. It does not check the receipt or the other documents inside that
transaction: the client re-fingerprints afterwards. A mismatch then means committed but
not accepted, so investigate; nothing was rolled back. Run one publication at a time.

## "Present" means current, not "the title has rows"
The 3 Nov reload skipped 39 units because their titles had rows, which were older
chunkings. Classify a unit as current only when the ordered chunk hash sequence
(recomputed from stored content, duplicates counted), the count, provenance and
manifest/run bindings, enrichment and embeddings all match the release. Otherwise it is
stale (`repair_replace`) or absent (`new_ingest`). Classify from a backup dump first,
then confirm with a read-only live fingerprint before any write.

## Interruptions
Stop and reconcile the run ID, run state, target rows, staging rows and the other
fingerprints. A promotion may have committed even if the response was lost: verify it and
finish its receipt rather than starting a new run. `abandon_stale_ingestion_runs`
(`p_older_than`) is a database-wide, age-based clean-up: list everything it would affect,
confirm nothing is active and get approval; never lower the age to sweep other runs.
Retry only a unit proven uncommitted.

## Legacy rows and privacy
Legacy-format rows (`pdf_parse_v1+chunk_text_v1`) are not release units; restoring them is
a separate approved operation under openpulse-db-change. Never relabel rows to bypass
enrichment. No ID numbers (masked or full) in application records, chunks, release or
enrichment files, logs or outputs: strip them at extraction and check text, record files,
ID-bearing fields and metadata without printing matches. Original source documents and
locked archives stay as they are under their own access rules.

## Verify and record
Keep receipts, journal and run IDs beside the package. Check the expected row delta
against a fresh live count (52,501 was the 4 Nov baseline, not a fixed total) and
spot-check content and provenance of each promoted unit; a later backup count does not
replace that check.
