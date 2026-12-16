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

Run unchanged M3 extraction and resolution against the published projection.
Only stage an active canonical person with corroboration. Send weaker matches,
ambiguous names and unresolved people to M4, without creating identities.
Require all four M1 anchor components together for a matter. Never infer a
matter from participants. Keep only source pointers, digests, UTF-16 spans,
version and decision codes with dependency edges. Keep historical assignments
private. Stop for M4 corrections and re-freeze after re-evaluation.

## Proposed precision gate

Require at least 99% precision with a 95% confidence lower bound of 99%,
matching the M3 resolved-link target because one false attribution can spread
to many answers. Any wrong allegation or golden false merge blocks exit.
Precommit a random seed independently before seeing judgments. Within each
source × publication year, rank distinct occurrence links by seeded SHA-256.
Draw without replacement ceil(385 × stratum size / population), capped at
the stratum size. Six possible strata give 385–390 links or a census for
smaller populations. Review all selected occurrences independently against
frozen evidence through M4. Missing or unscored decisions block acceptance.

Use population weights for stratified precision. With zero observed errors,
the probability of missing E wrong links is at most exp(-385 E / N) by
multiplying the without-replacement miss probabilities. Inverting at 0.025
gives a conservative two-sided 95% interval of [99.04%, 100%] for a perfect
sample. For other outcomes use a conservative weighted Hoeffding interval
with half-width sqrt(log(80) × sum(weight² / sample size) / 2), omitting
census strata from variance. Each tail uses 0.0125 for this fallback bound
and we reserve 0.025 for the perfect-sample rule. A census has exact precision.
This evaluates proposed links only. Separately check recall, missing dates,
queue coverage, golden cases and correction propagation before signing off.

## Storage

Reserve 4 KiB per occurrence for the compact row, graph and review overhead,
plus 1 KiB per source. At 16 sources and three occurrences each this is
208 KiB per batch, 2.54% of M3's 8 MiB daily alarm. At the planning rate of
430 records/day this would be 5.46 MiB/day before live traffic. Limit M5 to
1 MiB per invocation and per SAST day, checking remaining M3 headroom before
each write. M3 can still consume its own allowance later. Measure real table,
index and review growth separately on rehearsal and pause for insufficient
headroom. No automatic publication, source deletion or retention change.

At that density the conservative daily cap admits at most 78 records before
sampling, less if M3 leaves insufficient space. Each sample ticket reserves
another 4 KiB, so 385–390 tickets need 1.50–1.53 MiB across at least two
days. These charges are planning estimates, not disk measurements. The live
worker does not include M5 bytes in its own counter. Measure the eligible count,
size distribution and time to recompute the freeze before choosing a production
schedule. This pilot cap cannot keep up with the illustrative 430/day rate.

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
   16 records or 128 sample tickets. The largest committed source pointer is
   the cursor. Source rows, dependencies, tickets and cursor commit together.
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
