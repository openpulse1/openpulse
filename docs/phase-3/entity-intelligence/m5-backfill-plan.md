# M5 historical backfill plan

## Scope and freeze

Build only. Obtain independent M3 and M4 acceptance before a historical run.
Cover dated RSS articles (UTC publication day, title plus two newlines and content
when present) and ready_for_review official_document_versions pages (metadata
publication_date and the M3 version digest plus one-based ordinal). Include
2024-01-01 through 2026-12-14 inclusive, before the 15 December worker launch.
Exclude social posts, undated records, PMG, knowledge chunks and old observations.
Reconcile exclusions, duplicates and the launch-day boundary independently.
The exclusive arrival cutoff is **2026-12-14T22:00:00Z**, midnight at the
start of 15 December SAST. Apply it to articles.created_at and the immutable
official_document_versions.collected_at receipt (non-null, default now()).
A missing timestamp cannot qualify. The supplied 17 December count before
the cutoff is 134,474 articles and 3,801 pages. One known late article
reduces that to at most 138,274 if nothing else changes. Check late document
receipts separately. The supplied privacy screen found 10 articles and 469
pages matching the digit rule plus four blank pages. Do not assume every
one of those 483 is in the final roster.

On first approved stage, pin the seed, code version, immutable registry
revision, active matter anchors and ordered roster in one transaction.
Registry publication continues normally. A fresh plan with the same seed
uses the saved projection and anchors. Before the first commit a changed
plan needs a fresh approval. Never reuse a seed for a different run.
UUIDs and official page keys, dates and PostgreSQL row versions (xmin) are
packed into arrays. This includes zero-span records without one table row
per record. Any update, even a metadata edit, conservatively invalidates the
old row. This is a short-lived same-database snapshot. Do not resume after
a restore, transaction ID wraparound or table rewrite without reconciliation.
A submitted clear record still needs a matching SHA-256 of the current text.

PostgreSQL assigns blank, oversized (over 64 KiB), digits, changed or deleted.
The page RPC returns null text for holds. The private hold ledger contains the
run-scoped pointer, publication day and reason only. Unknown codes, mismatched
submissions and forged digests fail the transaction. Re-plan a page if its
source changes between reading and committing. Stage and sample report
cumulative holds by reason. A stage plan includes proposed holds.

## Candidates and review

Build a set of normalized terminal tokens from accepted names, aliases,
office phrases and matter references. Keep surname-only and possessive hits.
A hit only admits the record to extraction. A miss advances the run cursor
without storing a source row or creating review work. This deliberately
excludes discovery of wholly unknown names in records with no potential
registered reference. Every person-positive surface in the frozen discovery
checks must survive even when tested against just its expected owner.

Run unchanged M3 extraction and resolution against the published projection.
Only stage an active canonical person with corroboration. Send weaker matches,
ambiguous names and unresolved people to M4, without creating identities.
Require all four M1 anchor components together for a matter. Never infer a
matter from participants. Keep only source pointers, digests, UTF-16 spans,
version and decision codes with dependency edges. Keep historical assignments
private. Before each sample, check frozen versions and active target types.
Quarantine drifted source pointers even if processed earlier. Retain prior
private audit rows but exclude held pointers from evidence export, sample
selection and scoring. Send retired or merged owners to M4 as ambiguous
without following a successor automatically. M4 merges deactivate the old
owner. Reconcile any previous review receipts against the new frame.

## Precision gate

Require at least 385 independently scored occurrences and a one-sided 95%
lower confidence bound of at least 97%. A wrong allegation link or any
golden false merge vetoes exit regardless of the numeric score. Check these
vetoes separately against the reviewed passages and golden evidence. Missing
judgments, empty populations and even a perfect census below 385 are incomplete.

Freeze a random seed before review. Rank by seeded SHA-256 within each source
and publication year. Draw without replacement ceil(385 × N_h / N), capped
at N_h. Six possible strata give 385–390 selections for a sufficient frame.
Estimate precision by weighting each stratum mean by w_h = N_h / N.
For a census report the exact value. Otherwise set m = min(n_h / w_h).
Invert m × KL(observed || p) = ln(20) below the observed proportion, using
binary relative entropy and zero as the lower bound if none are correct.

This conservative Chernoff bound permits different stratum sizes. For an
upper-tail test, sampling without replacement has no larger exponential
moment than independent draws within a stratum. Each draw has weight
w_h/n_h ≤ 1/m. Convexity of the log moment in that weight bounds its
contribution by m × w_h/n_h times the log moment at 1/m. Concavity in the
stratum success rate then bounds the pooled moment by that for m equal
Bernoulli draws at population precision. Optimizing gives exp(-m × KL).
At m=385, a perfect sample has lower bound 99.22%. For a single large
stratum, four errors in 385 meet the statistical gate and five fail.
The gate measures precision of proposed links only. Check coverage separately.

## Local storage calibration

The isolated PostgreSQL 17 test clones the migrated empty database for each
density. Each clone stages 64 RSS articles and 64 official pages through the
runner. Half the nonempty records use a dated confirmed title, half require
review. The table shows pg_total_relation_size growth across the freeze, run cursor,
records, candidates, dependencies and M4 queue, including indexes and TOAST.
Source data is loaded before the baseline. Figures are bytes from the
17 December R3 calibration (db.log). Page allocation and index splits
can vary between runs.

| Spans per record | Total delta | Per record | Per span including overhead |
|---:|---:|---:|---:|
| 0 | 57,344 | 448 | — |
| 1 | 589,824 | 4,608 | 4,608.00 |
| 3 | 1,130,496 | 8,832 | 2,944.00 |
| 10 | 3,022,848 | 23,616 | 2,361.60 |

I also measured a synthetic roster of 134,474 articles and 3,801 pages with
no matter anchors. It grew the freeze relation by 2,580,480 bytes against
5,009,636 reserved. The local freeze and version recheck took 1.85 seconds in the final run and 2.84 seconds in the prior run
under the 60-second statement limit. This excludes extraction. The first
implementation exceeded the timeout. I aligned keys, dates and versions in
one array scan and omitted source bodies during the recheck. The smaller
515-record inventory proof includes interrupted resume, matching output
from a fresh scan and unchanged database write counters.

The empty-link case allocates a cursor and a packed freeze. Reserve 98,304
bytes for fixed allocations, 32 per article, 160 per page and twice the anchor
JSON byte count. Include the freeze in day one's 6 MiB. A full page of 256
held articles grew the hold and daily ledger relations by 131,072 bytes
including indexes (512 each). Charge 768 per hold, a 50% margin. There is no
per-record timestamp or text in the hold ledger. Aggregate charges by SAST day.
Charge 1,152 per nonempty record and 4,096 per span, including ambiguous M4
work. Reserve 1,792 per sample ticket and 4,096 for each retirement review.
These are conservative charges for this mix, not hard physical byte limits.
Measure real mix, index growth, bloat and signed review overhead on rehearsal.
WAL, source storage and future decision receipts are outside this calculation.

## Throughput and headroom

M5 can use at most 6 MiB per SAST day, leaving at least 2 MiB for M3
when staging runs first. The shared 8 MiB limit counts live M3 payload
charges and M5 charges. Live usage above 2 MiB reduces available staging.
The M5 migration replaces m3_discovery_finish with the existing body plus
the M5 charge lookup under the same advisory lock. Review that definition
against the installed M3 before applying. Later live batches defer when the
combined charge would exceed 8 MiB. Monitor deferred jobs and pause staging
if live lag grows. No live traffic measurement informed this reservation.

## Read-only inventory before approval

After separate read approval, use a private operator directory, umask 077,
the checked-out migration and a reader with access to sources, active anchors,
entities, the anchor key function and the published M3 registry. The inventory
reads the source projection and reason expression from the migration file.
It needs no M5 installation and sends no DDL or DML. Use the approved libpq
target and run the following command with a dedicated checkpoint path.

```sh
node_modules/.bin/tsx scripts/m5-backfill.ts inventory "$CHECKPOINT"
```

The first read builds an ordered in-memory key list and a version fingerprint.
Read 128 keys at a time under repeatable-read, read-only transactions with a
60-second statement timeout. No transaction is held during extraction.
Repeat the command with the same checkpoint after an interruption. The local
checkpoint stores counts, a histogram, charge and hashes only. A changed
registry, anchor set, source version or migration invalidates the measurement.
Use a new checkpoint in that case. This does not change an existing staged run.
The closing fingerprint must agree before a report is issued.

Output contains scanned count, holds by reason, nonempty fraction, nearest-rank
p50, p95 and maximum spans per scanned record (holds count as zero), projected
bytes and days. Include the freeze, all staging charges and 390 sample tickets.
Divide by 6,291,456 and round up. Exit 2 above 21 days, 1 on error. This is a
storage lower bound. It excludes review time, partial batches, subsequent drift,
retirements, excess live usage and operator delays. Check the largest record
against the 1 MiB batch allowance. No deadline claim until the actual inventory
and live headroom have been measured.

## Operator protocol

1. Verify the approved server, database, role, backups and M1–M4 chain.
   Separately approve rehearsal of
   `supabase/migrations/20261216190000_m5_backfill.sql` after M4. Use
   `psql -X -v ON_ERROR_STOP=1 -f` with that path. The file owns its transaction.
   Confirm RLS, service-only function grants, denied direct writes, deduplication,
   source holds, storage stops and graph reachability. Require separate approval
   for the same pinned migration on production.
2. Use Node 22.16.0 and installed worktree dependencies. Use an approved
   operator connection via PGHOST, PGDATABASE and libpq credentials, with
   permission to assume service_role. Check the target independently before
   each session. Keep reports and review exports outside Git in a private
   directory with umask 077. Freeze the commit, scope, target, seed (64 lowercase
   hex characters), registry, active anchors and read-only inventory digest.
   Keep the seed identical through every stage. Changing it creates a different
   run. Never choose a seed based on sampled outcomes.
3. Each command writes a fresh JSON file. Set SEED, RUN and OUT in the
   operator shell. RUN is the run hash from the initial plan. Use a new OUT
   each time. Omit apply for read-only planning.

```sh
node_modules/.bin/tsx scripts/m5-backfill.ts stage "$SEED" "$OUT"
node_modules/.bin/tsx scripts/m5-backfill.ts stage "$SEED" "$OUT" apply "$RUN"
node_modules/.bin/tsx scripts/m5-backfill.ts sample "$SEED" "$OUT"
node_modules/.bin/tsx scripts/m5-backfill.ts sample "$SEED" "$OUT" apply "$RUN"
```

4. Obtain explicit approvals for staging and sample enqueue separately. Apply
   presents the batch and requires typed yes. Each invocation processes at most
   256 records (1 MiB plus the one-time freeze) or 128 sample tickets by default. For a
   separately approved bounded sweep use apply-sweep in place of apply on
   stage. One typed yes covers at most 128 batches, 32,768 records and
   6 MiB. The sweep checks the SAST day before starting each batch.
   Each batch independently commits links, dependencies and review tickets
   with the run cursor, scanned count, snapshot hash and last batch hash.
   Re-plan after interruption using the original seed. Repeat until complete.
   A budget stop never skips a record. A freeze too large for the remaining
   allowance needs fresh headroom before the first page can commit.
5. Before scoring, verify complete coverage. A sample plan reporting
   RECHECK_REQUIRED proposes a separate batch of up to 128 holds or M4
   reviews. Inspect and approve that batch independently and re-plan until
   none remain. Statements time out at 90 seconds. Keep a single M5 writer.
   The sampler refuses frames above 150,000 proposed links. A changed selection
   with previously queued links outside the new sample needs reconciliation.
6. Repeat sampling until pendingQueue is zero. For the M4 file workflow export
   `scripts/sql/m4-export-review.sql` and `scripts/sql/m5-review-sources.sql` in
   the same approved read-only repeatable-read snapshot with a reader allowed
   to inspect private staging. Null or changed evidence blocks review. Match
   the item pointer and source digest, inspect the entire passage and verify
   each proposed target independently. For matters, check the target UUID in
   the reason against the four-part anchor. Use the [M4 signed file
   protocol](m4-review.md) with a null person for a matter sample. Never
   convert a matter into a person decision. Use the signed accuracy field
   for the original proposed link. Keep unresolved cases open until adjudicated.
7. Repeat sample in plan mode to write the precision report. Reconcile the
   sample hash, stratum counts and signed receipts independently. INCOMPLETE
   blocks exit. PRECISION_MET covers only the statistical gate. No result
   publishes candidates or authorizes production. Obtain separate approval
   for corrections, re-freezing and any future publication.

Run the offline database proof with
`M5_BACKFILL_DB_TEST=isolated-local node_modules/.bin/vitest run __tests__/m5-backfill-db.test.ts`.
It uses the cached PostgreSQL 17 Alpine image with network disabled and tmpfs.
