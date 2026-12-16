# M5 historical backfill plan

## Scope and freeze

Build only. Obtain independent M3 and M4 acceptance before a historical run.
Cover dated RSS articles (UTC publication day, title plus two newlines and content
when present) and ready_for_review official_document_versions pages (metadata
publication_date and the M3 version digest plus one-based ordinal). Include
2024-01-01 through 2026-12-14 inclusive, before the 15 December worker launch.
Exclude social posts, undated records, PMG, knowledge chunks and old observations.
Reconcile exclusions, duplicates and the launch-day boundary independently.
The [M3 estimate](m3-function-worker.md) cites 920 articles in four days and
allows 200 pages/day. Those are planning inputs only. No historical inventory
has been read. Freeze the ordered eligible source keys, dates and text hashes,
registry revision, active anchors and code version before writing. Stop on drift.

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
private. Stop for M4 corrections and re-freeze after re-evaluation.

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
review. The table shows pg_total_relation_size growth across the run cursor,
records, candidates, dependencies and M4 queue, including indexes and TOAST.
Source data is loaded before the baseline. Figures are bytes from the
16 December calibration run (measured.log). Page allocation and index splits
can vary between runs.

| Spans per record | Total delta | Per record | Per span including overhead |
|---:|---:|---:|---:|
| 0 | 16,384 | 128 | — |
| 1 | 548,864 | 4,288 | 4,288 |
| 3 | 1,097,728 | 8,576 | 2,858.67 |
| 10 | 2,965,504 | 23,168 | 2,316.80 |

The zero case allocates a single cursor and no record rows. Budget 20,480
once for the measured 16,384. Each nonempty record used 896 bytes in the
records relation. Removing that and the fixed cursor gives a maximum of
3,264 marginal bytes per span. Add 25% and round up to multiples of 128,
charging 1,152 per nonempty record and 4,096 per span. Sample enqueue grew
the same relations by 1,024–1,280 bytes per ticket. Reserve 1,792 each.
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

Storage-limited days below assume 6 MiB available each day. Include the
cursor and 390 sample tickets. Reserve one whole nonempty record per day
for batch rounding. For population N, nonempty fraction f and k spans per
nonempty record, c = 1,152 + 4,096k. Days = ceil((Nfc + 719,360) /
(6,291,456 − c)). Zero-span records need no recurring charge.

| Eligible | 3% at 1 span | 3% at 3 spans | 3% at 10 spans | 10% at 3 spans | Maximum nonempty share at 3 spans for 21 days |
|---:|---:|---:|---:|---:|---:|
| 100,000 | 3 | 7 | 21 | 22 | 9.755% |
| 200,000 | 6 | 13 | 41 | 43 | 4.8775% |
| 300,000 | 8 | 20 | 61 | 65 | 3.2516% |

Three percent is a sensitivity case, not an observed hit rate. For 300,000
records the 21-day envelope holds at most 9,755 three-span records. At full
three-span density the same populations need 215, 429 and 643 days for
storage alone. The sampler also refuses frames above 150,000 links.
Before approval measure the nonempty fraction and span distribution on a
representative dry run, live headroom and full inventory scan time. Allow for
at least 14,286 scanned records/day at 300,000. The projections exclude
review time, drift holds, operator delays and any extra live charge.
Do not claim the deadline on the basis of the sensitivity case alone.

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
   256 records (1 MiB charged) or 128 sample tickets by default. For a
   separately approved bounded sweep use apply-sweep in place of apply on
   stage. One typed yes covers at most 128 batches, 32,768 records and
   6 MiB. The sweep checks the SAST day before starting each batch.
   Each batch independently commits links, dependencies and review tickets
   with the run cursor, scanned count, snapshot hash and last batch hash.
   The snapshot covers zero-span sources too. Sampling requires matching
   inventory hash, count and final source pointer.
   Re-plan after an interruption, including any lost output receipt. Stop if the
   run changes. Repeat staging until a fresh plan says complete. A zero-sized
   budget stop on a nonempty page needs investigation. Do not skip the row.
   An invalid, oversized (over 64 KiB), blank or privacy-held record stops the
   batch. Check the source directly under independent approval.
5. The freeze reads the full eligible inventory and the sample checks complete
   source coverage. Statements time out at 90 seconds. The sampler refuses
   frames above 150,000 linked occurrences instead of truncating them. Benchmark
   both limits before rollout. Keep one writer and pause corrections and registry
   publication during a run. A changed freeze or retired target requires review.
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
