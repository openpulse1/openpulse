# Private founder review and corrections

## Everyday review (founder)

Most decisions need no files. Once, create the signing key:

```sh
scripts/m4-founder.sh init
```

It writes `~/.openpulse/m4/founder-private.pem` (owner-only) and its public key. Then, for each sitting:

```sh
az login            # if not already signed in
scripts/m4-founder.sh review
```

The command shows each open item in plain words with the passage and numbered candidates. Type a
number to confirm that person, `r` if none is right, `d` to decide later, `s` to skip or `q` to stop.
For automatic matches it also asks whether the match was right. Give a one-line reason and type
`yes`. It then signs the decision, verifies the signature against the public key, pins it and runs
`public.m4_decide` in one read-committed transaction, and keeps the signed receipt under
`~/.openpulse/m4/receipts/` (owner-only). Nothing is recorded without the typed `yes`.

Corrections that move records between people (split, merge, retract) stay on the file protocol
below. The chief engineer prepares the plan and the founder approves it.

## File protocol (corrections and audits)

This workflow is local and file based. Keep all inputs, keys, receipts and rendered sheets outside the repository. Use an owner-only directory. The command refuses existing output paths and writes mode 0600. Exclude personal numbers upstream. A rejected export or a missing hash is a hold. Never put credentials in a receipt or telemetry file.

## Queue and evidence

Install M4 after M2, its institution extension and M3. Review runs separately from M3 saves. The optional entityReviewAdmission timer drains saved and parked jobs after the discovery timer. It is off by default. A failed batch leaves committed M3 evidence available for retry. Drain older and new jobs before planning a correction. A resolved mention records one dependency per occurrence, keyed by job, one-based compact entry and zero-based occurrence.

Use `scripts/m4-founder.sh` with the arguments below. The wrapper targets production. Obtain approval before each operational action.

| Arguments | Effect |
| --- | --- |
| `workload 2026-12-14` | Read-only even before M4 installation. Supply a SAST Monday. Show daily new groups, parked tickets, total tickets, excess groups and week-to-date shortlist size. |
| `day` | Read open groups, groups opened today (including those already closed) and the SAST Monday for the current weekly list. |
| `admit plan` or `admit apply` | Select up to 100 unprocessed saved or parked jobs. Repeat approved batches until empty. |
| `recheck plan` or `recheck apply` | After publication, revisit up to 100 jobs matching new or changed registry keys. Repeat until empty. Publication performs no scan. |
| `review` | Inspect the name, candidates, mention count and up to five example pointers. Accept or reject closes only the group. Deferral leaves it open. Each link needs independent proof. |
| `weekly 2026-12-14` | Read private research leads on a terminal for the Monday through Sunday SAST week. |
| `reject-weekly 2026-12-14 ROW plan` or `apply` | Verify the displayed selection before recording its fingerprint and evidence counts with owner access. |

Manual writes require a typed yes. Manual admission defaults to plan. The approved timer runs unattended. Job markers and processed entry ordinals prevent double counting on replay or recheck. A stale registry at admission requires a fresh plan. M3 refusals stay refusals. Where M3 lacks active candidate IDs, live and historical review recover choices by normalized full name, canonical surname or alias. Unknown names stay in M3. The group key hashes the normalized name and sorted distinct candidate IDs. Repeated evidence increments the count without reopening a closed decision.

### Targeted rediscovery

For each unmatched person entry, keep only SHA-256 digests of the normalized
surface and its last token with the job ID. Identical pairs coalesce. Treat
digests as sensitive because dictionary attacks can identify common names.
Compare the current published registry with each still-relevant previous
revision. For new or changed people, look up full names, surnames and aliases
by digest before fetching any compact jobs. A recheck replaces that job's
keys and preserves the original expiry and previously counted entries.
Run recheck again after a concurrent publication. No publication hook runs.

The provisional per-source limits are 180 days for RSS and 365 days for
official pages from the M3 save. These allow rediscovery months later while
giving slower official publications a longer window. Expired matches stop
immediately. Each scheduled transaction, even an empty one, compacts up to
100 expired jobs. With the timer off, physical cleanup waits for activation.
The M3 evidence, source corpus, decisions and dependencies stay intact.
Older evidence can still undergo separately approved targeted rediscovery.

In isolated PostgreSQL 17, 1,000 synthetic jobs with eight unmatched entries
each produced 15,996 digest/job pairs after recheck. The lookup relation
including both indexes grew by 3,096,576 bytes (2.95 MiB). This excludes
the existing admission ledger. The supplied read-only production check on 17 December 2026 SAST measured
8.55 review entries per article job (p90 19) at 413 jobs/day and 12.1 per
document job (p90 20) at 30 jobs/day. At 180 and 365 days respectively,
the retained population is about 85,290 jobs. Scaling by entry density
against the eight-entry fixture gives approximately 280 MiB steady state.
This estimate excludes bloat and the admission ledger. Check measured
growth against the daily storage alarm before enabling admission. In a 500-job fixture
only two job payloads were returned after one person was added.

### Scheduled recovery

See the [scheduler instructions](../../../azure/scheduler/README.md#private-review-admission).
Each invocation processes at most 100 unseen terminal jobs. A transaction
validates the pending IDs again under the shared admission lock. A competing
manual batch or failed write leaves remaining jobs eligible on the next tick.
There is no lease or update on M3. Inspect counts only, then use manual
admission for catch-up or recovery. The timer cannot approve a decision,
run a registry recheck or change a person.

At most 200 groups may be open. History may open at most 150. Live work can use every free slot. The observed three-day window had about 40 possible surname matches, so reserving 50 leaves ten additional slots for other choices. This is a planning allowance. At capacity, existing groups still accumulate evidence. New excess occurrences contribute to daily reason counters only. Parked jobs, held packages, samples and identity concerns stay individual and outside the cap.

The workload estimate starts each week with an empty queue, assumes no closures and uses the current active registry. It dates saved jobs by save time and parked jobs by enqueue time. It excludes historical work and shortlist rejection history. The weekly list ranks new unregistered names by distinct publishers, then records, then fingerprint. Require three records and two publishers, keep three example pointers and show at most 25 leads. Omit records without publisher evidence and those flagged for personal numbers. A rejected lead needs two additional records and one additional publisher relative to its rejected week. The list never creates people.

For M2, re-run admission against its original canonical evidence and timestamp. The envelope has `packageSha256` and `payload`. Load each resulting item through the parameterized service query `select public.m4_enqueue(value) from jsonb_array_elements($1::jsonb)`. Use the same function for an identity concern or sampled worker result. Supply `origin` (identity or sample), `pointer`, `reason` and `candidates` (person UUID array). For a correction include the disputed root in candidates. Keep independent evidence for sampled judgments. A queue decision cannot waive a missing M2 capture or publish a fact.

In one repeatable-read, read-only snapshot export the single JSON cell from each applicable file under `scripts/sql/`. Use `m4-export-review.sql` for open items and `m3-export-sources.sql` for matching source text. An empty source set can be omitted. `m4-export-plan.sql` needs `SET LOCAL m4.person` set to the disputed UUID. Passage offsets count UTF-16 units with an exclusive end. Without a source, consult the original pointer. Resolve drift before deciding.

```sh
review=node_modules/.bin/tsx
"$review" scripts/m4-review.ts held holds.json package.json evidence.json "$CHECKED_AT"
"$review" scripts/m4-review.ts sheet review.md queue.json sources.json
"$review" scripts/m4-review.ts sign signed.json decision.json founder-private.pem
"$review" scripts/m4-review.ts verify approval.sql signed.json trusted-founder-public.pem
"$review" scripts/m4-review.ts weekly weekly.md week.json runs.json
```

## Signing and recording

Only the founder signs. The founder holds an Ed25519 private PEM with owner-only permissions. Independently provision and authenticate the trusted public key. Never accept a replacement key bundled with a decision. Start from the following shape, substituting the item digest, actual time, evidence and prior receipt from the sheet.

```json
{
  "version": "m4-founder-v1",
  "reviewer": "founder",
  "item": "<queue digest>",
  "previous": null,
  "reviewedAt": "2026-12-15T14:00:00+02:00",
  "action": "defer",
  "note": "The two titles conflict",
  "evidence": "Held register page 4 and testimony page 8",
  "accuracy": "unscored",
  "person": null,
  "targets": [],
  "changes": []
}
```

Defer leaves the item open. The next receipt must reference the deferral. Reject closes it. Accepting a mention requires an active person. Mark worker judgments correct or wrong only after checking the actual passage. Leave other judgments unscored.

The CLI signs the stable JSON decision and verifies it offline. An independent owner verifies the exact envelope, checks the evidence and pins the resulting SHA-256 using the generated approval file. The service cannot pin approvals. Submit that same signed envelope as a bound JSON parameter to `select public.m4_decide($1::jsonb)` at read committed. Save the returned digest. Exact replay is safe. Changing a field requires fresh approval. A stale plan requires fresh exports and review.

## Correcting an identity

Set `person` to the disputed root. Split takes two distinct targets, merge takes one existing target and retract takes none. Each target has an `id`. Adding `name` to a split target creates that person inside the transaction. Resolve possible matches first. Fill in every plan row with a target UUID in `to` or explicit null to withdraw and a passage-specific `evidence` explanation. Never automatically transfer all records. Both split targets must receive evidence. Derived products must be invalidated.

The transaction locks the queue row, then the entities table and the dependency graph. It repeats the cycle-safe walk and refuses missing, extra or duplicated rows and plans over 10,000 records. A conflict rolls back the entire decision. New direct dependencies on retired people fail. The original binding, compact evidence and publication versions stay immutable. Read `entity_m4_effective_owners` for active assignments, `entity_m4_changes` for history and `entity_m4_current` for correction outcomes. An original evidence connection receives a retraction marker. Derived products stay queued for rebuilding. Inspect pending briefs for correction notices.

Before activation, reconcile historical dependency coverage, switch downstream readers to corrected assignments and rebuild any affected registry. Old raw records still identify the original person. Keep the worker paused during a correction and until projection is verified.

## Weekly evidence

Set `SET LOCAL m4.week` to the first SAST date and export `m4-export-week.sql`. Use a completed seven-day period. From a read-only scheduler_run export retain only `at` (ISO timestamp), `route` (entityDiscoveryWorker) and `tokenDaysLeft` (integer or null) per run in a JSON array. Supply an empty array for absent telemetry. The report uses the latest observation inside the window. Queue exits count closed items. Deferrals remain open. Accuracy is conditional on explicitly scored reviews. Storage uses M3 charged compact bytes per SAST day and excludes review overhead.

For independent acceptance, freeze source passages and expected owners before the run. Have a separate reviewer compare every reachable record against the resulting assignments, withdrawals and pending rebuilds, reconcile weekly totals against original exports and sign off on unresolved cases. Synthetic fixtures alone cannot close the milestone.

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
