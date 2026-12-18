# M5 historical backfill plan

## Scope and freeze

During the M5 run (about ten days), do not bulk rewrite, reclassify or
rescore articles from before 14 December 2026. The staged freeze marks
changed rows as held with reason `changed` and skips them.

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
For staged runs, UUIDs and official page keys, dates and PostgreSQL row versions (xmin) are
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

The supplied 17 December production probe covered 4,000 articles with
441 people, 66 offices and one matter anchor. About 59% had a span. The
previous confirmation rule left zero links and 16,743 review occurrences
across 8,266 groups. The supplied reason breakdown includes 8,122 unknown
single tokens, 6,034 unknown full names, 1,687 surname refusals with an
unknown full name, 356 with no context and 197 with several full names.
M3 had resolved 180 exact names or aliases, 159 same-record surnames and
eight contextual surnames. These are inputs to the revision. I have not
measured the new link yield on production.

Use M3's decision unchanged for a unique active canonical person. Preserve
the full slash-delimited reason. A matching dated title can support a link.
A conflicting, shared or out-of-window adjacent office blocks it. An M3
refusal never becomes a link. Keep the M1 four-part hard anchor for matters.
The token prefilter skips registry lookups for unrelated records. Still
classify their name occurrences for anonymous daily counts. Do not create
identities. Never retain unknown surfaces, example pointers or hashes of
unknown names in review storage. The frozen roster still covers all sources.

For a refusal, use the M3 candidate IDs or recover registered surname,
alias or shared-name choices solely for triage. Without a registered choice,
increment only the SAST day and reason count. Key each real choice by a
digest of the normalized mention and sorted distinct canonical candidate
IDs. Keep one immutable M4 ticket with an occurrence counter and at most
five evidence pointers in the associated private group. The first pointer
is also the ticket's display pointer. Group counts include repetitions.
An answer closes one triage item. It never promotes any mention. Each
future link needs its own proof. Do not infer acceptance from a closed group.

Serialize admission across runs. Allow at most 150 open grouped M5 reviews within the shared 200, counting
retirement reviews too. Existing groups keep accumulating occurrences after
the cap. New excess choices contribute only to daily review and overflow
counts. Precision samples have a separate purpose and queue origin. They
do not consume this triage allowance. Read the counts in entity_m5_totals.
Use scripts/sql/m5-review-groups.sql alongside the private review export.
Check examples individually against the frozen evidence and current holds.
A previously retired owner cannot acquire a link. Recheck all staged targets
and source versions before sampling. Send newly inactive or merged targets
for triage, subject to the same cap, without following a successor. Exclude
held pointers from sampling and source export. Preserve earlier audit rows.

### Shared admission

M4 and M5 use the same name normalization, candidate recovery, group key,
transaction lock and ticket. A match in either stream updates the existing
count and retains at most five examples. Answering never links examples.
History can open at most 150 groups. This leaves 50 slots for live work
when history runs first, based on roughly 40 potential surname matches
in the observed window. Live work can use all free slots. Check actual
room before staging because inventory estimates assume an empty queue.

## Precision gate

Require at least 385 independently scored occurrences and a one-sided 95%
lower confidence bound of at least 97%. A wrong allegation link or any
golden false merge vetoes exit regardless of the numeric score. Check these
vetoes separately against the reviewed passages and golden evidence. Missing
judgments, empty populations and even a perfect census below 385 are incomplete.

Freeze a random seed before review. Rank by seeded SHA-256 within each source,
publication year and complete M3 reason. Draw without replacement ceil(385 × N_h / N), capped
at N_h. Up to 36 strata (two sources, three years and up to six link
reasons) require at most 420 selections for a sufficient frame.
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

Report the weighted estimate and one-sided bounds within each reason too.
The upper bound is one minus the lower bound on the error rate. Flag a
reason when its upper bound falls below another reason's lower bound.
This is a diagnostic, without a multiple-comparison guarantee. Incomplete
groups have no comparison. Keep the original failed report. For an approved
restricted frame append `--exclude=CODE,CODE` to both sample commands,
using complete reason codes. This filters existing private links and redraws
proportionally with the same seed. Check the new frame, additional required
scores and all vetoes independently. Exclusion never alters the staged rows.

## Local storage calibration

The isolated PostgreSQL 17 test clones the migrated empty database for each
density. Each clone stages 64 RSS articles and 64 official pages through the
runner. Half the nonempty records include an adjacent title and half use an
exact match alone. Every occurrence in these density tests is a link.
I measured pg_total_relation_size growth across the freeze, cursor, records,
candidates, dependencies, groups, counters and queue with indexes and TOAST.
Sources predate the baseline. Figures are bytes. Index allocation varies.

| Spans per record | Total delta | Per record | Per span including overhead |
|---:|---:|---:|---:|
| 0 | 57,344 | 448 | — |
| 1 | 524,288 | 4,096 | 4,096.00 |
| 3 | 1,024,000 | 8,000 | 2,666.67 |
| 10 | 2,760,704 | 21,568 | 2,156.80 |

Subtract the zero-link allocation and 896 bytes per record in the record
relation to estimate the marginal link cost. Allow 1,152 per nonempty source
and 3,584 per link. At density one, 2,752 marginal bytes per link give
about 30% headroom. The shared-cap measurement for 150 admitted groups used 335,872 bytes
including the queue and reason counters (2,239.15 each). Sample tickets
used 1,408–1,472 bytes each. Reserve 4,096 per admitted group, 1,792 per sample ticket
and 768 per held pointer. The 256-hold test grew the hold and daily ledgers
by 131,072 bytes (512 each). The group test covered 210 occurrences across
201 possible groups. The shared-cap test admitted 150, counted 51 excess occurrences and kept five
examples for ten repeated occurrences. The unknown-only batch produced
10,000 anonymous counts, no records, no links and no review tickets.

The packed freeze reserves 98,304 fixed bytes, 32 per article, 160 per page
and twice the anchor JSON bytes. Include it on day one. These are charges
calibrated on local fixtures. Verify index growth, bloat, additional decisions
and live usage on rehearsal. WAL and source storage are outside the charge.

### Seeded timing check

On isolated PostgreSQL 17 I used 134,474 synthetic articles and 3,801 pages,
441 registry entries, 66 offices and one anchor. The roster alone used
2,580,480 bytes without anchors. Its freeze and version recheck took 3.32
seconds. A seeded draw of 4,000 records took **17.55 seconds** including
inventory reads and local extraction. Short synthetic records deliberately
repeated a registered full name and surname. The draw had 2,349 exact links
and 2,349 same-record surname links, zero review groups and 4,698 ignored
occurrences. That dense case projected 681,363,284 bytes and 109 days. It
fails the 21-day gate. This tests throughput and accounting only. The actual
historical mix, network latency, production storage and days are unverified.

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
node_modules/.bin/tsx scripts/m5-backfill.ts inventory "$DRAW_CHECKPOINT" sample 4000 "$SEED"
```

The first read builds an ordered in-memory key list and a content fingerprint.
Each source contributes its day, title boundary where applicable and body SHA-256.
The pin ignores row versions, length tiers, sentiment and update timestamps.
Read 128 keys at a time under repeatable-read, read-only transactions with a
60-second statement timeout. No transaction is held during extraction.
If the Entra token in `PGPASSWORD` expires during a long scan (about an hour),
obtain a fresh token for the same approved target and refresh `PGPASSWORD`
without printing it. Rerun the same inventory command with the same checkpoint
and, for a draw, the same sample size and seed. Resume starts after the last
completed page. The local checkpoint stores counts, a histogram, charge and
hashes only. A checksum failure, a different roster, day, title, content or
page text, or a changed registry, anchor set, extraction version or migration
invalidates the measurement. Earlier row-version checkpoints cannot be reused.
Use a new checkpoint in that case. This does not change an existing staged run.
The closing fingerprint must agree before a report is issued.

For the sample command choose a 64-character lowercase hex seed before
inspection. Rank all eligible keys by SHA-256 of seed, colon and pointer.
Take the lowest N without replacement, then restore key order for paging.
Use distinct private checkpoints for different draws. The sample has a
five-minute time check and fails without a completion report on overrun.

Report only counts and numeric summaries. Links, ignored occurrences,
review occurrences and distinct groups are broken down by reason. Attribute
each distinct group to its first reason and count all occurrences separately.
Spans per record now count links only, including zeros for held records.
Scale variable costs by roster size divided by scanned count. Linear scaling
of distinct groups is conservative when choices recur. Reserve the entire
freeze, up to 150 group admissions and 420 precision tickets. Divide by
6,291,456 and round days up. Exit 2 for over 21 days, fewer than 385 observed
links. Excess group demand appears in `warnings.groupsOverCap` and does
not change the exit status. Exit 1 means failure. A draw cannot certify
the final inventory. Review time, partial batches, extra live usage and later
source or target changes can lengthen the schedule.

## Ranking historical choices

The supplied 17 December 2026 full inventory covered 138,225 records,
10,386 links and 334 distinct choices over eight projected days. With
150 historical places available, that implies a warning for 184 groups.
These figures predate the ranking change. The inventory warning assumes
an empty queue. Existing shared groups need no new ticket, and live work
can reduce the available room.

Use a fresh, private full inventory checkpoint with this revision. Optionally
export `M5_INVENTORY_CHECKPOINT` with its path before staging to avoid
rescanning the corpus during planning and approval. Without a checkpoint
each unfrozen stage computes the full inventory. A sample checkpoint or
a mismatched registry, roster, source fingerprint or migration fails validation.
The inventory stores occurrence counts keyed by group digest only for ranking.
The counts-only report omits even those digests.

Rank new choices by descending occurrence count across all pages, breaking
ties by ascending hexadecimal digest. Skip groups already known to M4.
Take only the remaining historical allowance within the shared limit.
The first successful batch freezes the ordered digest/count pairs with
the roster. Reserve 128 bytes per pair, at most 19,200 bytes of additional
storage. Later batches read the stored ranking. A changed ranking is refused.
A frequent choice on the final page retains priority over earlier singletons.
The shared cap still applies at admission if live demand grows mid-run.
Existing groups can accumulate examples. Other excluded occurrences increment
review and overflow totals by reason, with no ticket or link. A freed slot
does not promote an excluded group on replay.

## Operator protocol

1. Verify the approved server, database, role, backups and M1–M4 chain.
   Separately approve rehearsal of
   `supabase/migrations/20261216190000_m5_backfill.sql` after M4. Use
   `psql -X -v ON_ERROR_STOP=1 -f` with that path. The file owns its transaction.
   Confirm RLS, role-specific function grants, denied direct writes, deduplication,
   source holds, storage stops and graph reachability. Require separate approval
   for the same pinned migration on production.
2. Use Node 22.16.0 and installed worktree dependencies. Use an approved
   operator connection via PGHOST, PGDATABASE and libpq credentials, with
   permission to assume service_role for reads and openpulse_m5_backfill for writes. Check the target independently before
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

## M4 and M5 rehearsal day

Use a disposable, exclusive rehearsal copy with a verified rollback snapshot.
Get separate approval for each database connection, write and cleanup. Keep
all timers off for the rehearsal target. Use Node 22.16.0 with dependencies
installed at the repository root and in `azure/scheduler`. Set `PGDATABASE`
to `openpulse_rehearsal` and verify the approved host, TLS, operator and
role memberships independently. Never use the production founder wrapper.
Keep credentials out of command lines, evidence and logs. Use an owner-only
evidence directory and record durations and aggregate counts only.

In this list, `R` means `node_modules/.bin/tsx scripts/entities/m45-rehearsal.ts`.
Use a fresh private seed of 64 lowercase hexadecimal characters for `$SEED`.
The rehearsal operator must be able to assume `service_role`,
`openpulse_m4_admission` and `openpulse_m5_backfill`. Role creation is
cluster-wide even on a separate database. Stop if cluster changes have
not been approved or the target is shared with other work.

1. **Read-only — plan.** Run `bash scripts/entities/rehearsal-migrate.sh plan`.
   Expect the exact rehearsal database, file hashes, baseline counts and a
   true or false result per probe. Stop on a missing prerequisite, partial
   installation, unknown target, inconsistent order or unexpected pending file.
2. **Write — apply migrations.** After approval run
   `bash scripts/entities/rehearsal-migrate.sh apply` and type yes. Expect
   a successful completion probe after each pending file. The sequence after
   M3 is the institution heads extension, M4 review and M5 backfill. Stop on
   any error. Earlier files commit separately. Repeat plan and expect no
   pending files. A repeat apply skips complete files and reruns checks only.
3. **Write, rolled back — checks.** Inspect the checks automatically run by
   apply. Expect both `M45 rehearsal checks passed` and
   `all rehearsal checks passed`, successful process exit and final rollback.
   Stop on unexpected grants, absent RLS, acceptance of scheduled false or
   any failed assertion. Run `R measure` read-only and preserve baseline
   bytes, groups, seen jobs and staged counts. Require an unused M5 seed.
4. **Write, memory only — founder key init.** Run `R key`. Expect
   `rehearsalOnly=true`, `selfTest=true` and `privateKeyExportable=false`.
   A fresh non-exportable Ed25519 key signs only a fixed rehearsal challenge.
   The self-test rejects the production domain. No private key, signature,
   approval or receipt leaves the process. The key dies at exit and cannot
   be loaded by production. Stop on any failed check or persistent key file.
5. **Write — manual admission.** Twice, run `R manual plan` read-only,
   expect 100, then `R manual apply` and type yes. Expect 100 jobs each
   time and no duplicate dependencies. Stop if either count differs or
   committed evidence is missing. Parked jobs saved later enter once more
   to index the saved mentions and start their retention clock.
6. **Write — scheduled path.** With the timer still off run
   `R scheduled plan` read-only, then `R scheduled apply` once with yes.
   Expect 1–100 jobs, new group and overflow counts from the restricted
   admission overload. Stop on no pending work, stale batch, unexpected
   access or any change to M3. Never enable a live trigger for this step.
7. **Read-only inventory, then write — M5.** Run
   `R inventory plan "$SEED"` and expect 500 scanned. Stop on failure or
   an over-21-day projection. Exit 2 solely for fewer than 385 observed links
   is expected on a small draw and cannot certify precision. With separate
   staging approval run `R stage plan "$SEED"` read-only, then
   `R stage apply "$SEED"` with yes. Expect exactly 100 articles on the
   first page. Stop on an existing cursor, a document, source drift, overflow
   of the byte budget or a different count. Full read-only inventory supplies
   the frozen ranking, never the 500-record draw. A fresh private full
   checkpoint may be reused via `M5_INVENTORY_CHECKPOINT`.
8. **Read-only — measure.** Repeat `R measure`. Compare bytes and groups
   with the baseline and collect each command's elapsed milliseconds, including
   any confirmation delay. Expect 100 more staged records, at most 150 open
   historical groups and at most 200 open groups total. Stop on unexplained
   growth, missing evidence, duplicate tickets or a changed M3 payload.
9. **Write — cleanup.** After separate approval and with all rehearsal
   clients stopped, restore the exclusive rehearsal copy to its verified
   pre-run snapshot. Never truncate shared tables or remove cluster roles.
   Recheck baseline counts, migration plan and absence of the rehearsal run.
   Stop on any unrelated change, missing rollback evidence or count mismatch.
   Keep only protected aggregate evidence with checksums.
