# Knowledge enrichment closeout — 11 October 2026

## Current boundary

I applied and independently verified the reviewed metadata for all 53,837
passages across the frozen 108-source, 225-unit document release after production
authorization. The live database contains 117,890 entity, topic and province tag
assignments. All source fields, physical-page citations and embeddings match
their original protected fingerprints; all 98 retained passages are unchanged.
The database holds 53,935 passages and zero staging rows.

The enrichment publisher safeguards and PMG completion repair are committed,
pushed and deployed. The recurring official-document collector is also released
and enabled on Azure; its repaired native code is `fa67c8c`. Its first healthy
pass saved 30 document versions in private review storage. These collection
receipts are separate from the released knowledge passages above.

The final verification is recorded in `live-application-verification.json` in the
v5 command directory below. It binds all 225 per-unit metadata, protected-field
and derived search-vector checks to the frozen proposals and publication runs.
The batched final census matches 16,419 passages with entities, 44,859 with topics
and 35,992 with province mentions. These counts overlap.

This is mention enrichment for established identities and a controlled topic
vocabulary. Unknown identities remain untagged. Province mentions do not establish
geographic applicability, and a literal topic match does not assess a source's
claims. Empty arrays retain explicit assessed provenance. Numeric reliability
remains at its existing value, with the proposal recording that a scoring policy
is required. Classification remains `review`.

## Frozen inputs and commands

| Input | Binding |
| --- | --- |
| Release | `/home/lunga/openpulse-acquisition/2026-10-10-document-release/release.json` |
| Release SHA256 | `4e7c69a1d1eef20f0cc3c93b10bb6f6b6611c1048975961ac8798ad07a943aed` |
| Entity snapshot SHA256 | `6fb45ce06b01ef8d35d6cce805b160e0bd4c7349d303becceedbdcdda9b1cc1f` |
| Entity type policy SHA256 | `c517f462b1f18aca2984f676e58118625c7e24bc29a28ca102dd8363844e4a87` |
| Current proposal directory | `/home/lunga/openpulse-acquisition/2026-10-11-phase3-enrichment-v5/` |
| Proposal manifest SHA256 | `5f4aef092911d8bfdeb997433d1ffa03647a1a004d02946b051e2db67f2a6835` |
| Proposal rows SHA256 | `e2ff2103eac668096058f2e2f1c5f53d1e2f4832b56d773f0bbb0f7b80bf5d37` |
| Publication journal SHA256 | `700e8220a12335e621228fc9ffb43fedcfc45a329d5f2c35c64fa326378b3208` |
| Current command directory | `/home/lunga/openpulse-acquisition/2026-10-11-phase3-enrichment-application-v5/` |
| Command manifest SHA256 | `5d8505e09fa8ca6dbd68de835c1a8d74812ef454798a88e824f65424567249ff` |
| Named migration | `supabase/migrations/20261011084012_knowledge_enrichment_bindings.sql` |
| Migration SHA256 | `b59b5ceb840e3ef8511bf48732902cae0ae6c6d7c588f654e2d61fe3b8fd0f2d` |
| Target project | `ojmligvgxnliddutsxfu` |

The command manifest binds 225 SQL files, their SHA256 digests, verified run IDs
and expected chunk counts. `verification.json` records all 53,837 passage
bindings and 117,890 evidence spans. Preparation made zero database writes and
zero provider calls. Older v2/v3 packages include generated header matches; v4
still includes some municipality names in the person bucket. Those packages are
superseded and must not be applied.

## Applied migrations and recovery boundary

The migration service recorded the reviewed bindings migration as
`20261011100958_knowledge_enrichment_bindings`. Its frozen local source remains
`20261011084012_knowledge_enrichment_bindings.sql` with the hash above. A separate
lookup index was applied as `20261011101154_knowledge_enrichment_lookup_index`,
from local source `20261011101135_knowledge_enrichment_lookup_index.sql`. It indexes
`(ingestion_batch_id, chunk_index)` so passage validation uses an indexed lookup.
Both source-to-history mappings are saved in the live migration receipts. For
release, I aligned the repository filenames with the remote versions:
`20261011100958_knowledge_enrichment_bindings.sql` and
`20261011101154_knowledge_enrichment_lookup_index.sql`. Their SQL hashes match
the statements recorded in production exactly. Historical source bytes are
preserved under `migration-sources/` in the Phase 3 release artifact directory;
the frozen application manifest is unchanged. Neither migration is reapplied.

One gateway timeout on `LGE2026-nominations-part-46` was reconciled before retry:
all 500 passages were still unassessed, protected fields were unchanged and no
application transaction remained active. The same frozen unit then applied and
passed readback. The initial canary's exact replay changed zero rows. All four
functions are service-only invoker functions; enrichment runs before the search
vector trigger. Application publisher safeguards were released in `60b3d4b`.

## Authorized execution procedure

1. Recheck the project identity and all pinned hashes. Independently read all
   selected publication runs and their source bindings. Confirm all 225 runs are
   promoted, their expected counts match, and the 53,837 target rows still match
   the frozen content, physical pages and source provenance. Record every target
   and retained row's protected fields before mutation.
2. Inspect migration history and schema. Apply only the named migration through
   the authorized migration mechanism, once. Do not use a blanket migration push:
   unrelated pending migrations exist in this checkout. Verify the two columns,
   service-only function grants, invoker security and trigger ordering.
3. Execute one reviewed SQL unit at a time, using its frozen file hash. A unit
   covers at most 500 rows and validates every row before any update. Refuse
   source drift, incomplete counts, existing manual tags or conflicting assessed
   metadata. Record the returned run ID, row count, changed count and state.
4. Independently read each unit back before proceeding. Compare the six tag
   arrays and complete enrichment JSON with the frozen proposals. Hash actual
   stored content; compare original pages, source provenance, all embedding
   values and all other protected fields with the pre-mutation snapshot. Verify
   the search vector reflects the new tags. Compare retained rows independently.
5. On an uncertain network response, reconcile the target unit before retrying.
   An exact already-applied package returns zero changes. Never create a new
   ingestion run or regenerate embeddings to repair a metadata response loss.
6. Finish only after all 225 units and 53,837 assessed rows pass readback, all
   retained rows remain unchanged, staging remains empty, and numeric reliability
   and classification status remain unchanged. Record the migration and metadata
   live verification separately from any application release.

## Remaining Phase 3 work

The PMG deadline fix was committed, pushed and deployed in `60b3d4b`. A native
production recovery completed all eight source types, preserved the seven
previous source completions and upserted 150 question-and-reply records. The
new parent completed on attempt one; the older failed parent remains intact.
The actual existing PMG timer was manually invoked and confirmed
`skipped_completed` in scheduler telemetry. Natural-cadence completion remains
outstanding.

The official-document collector is committed, pushed and deployed, with its
six-hour timer enabled and covered by the two existing scraper monitoring rules.
The native pass discovered 89 Government notices and 34 commission records and
saved 15 versions from each source without source or download failures. An exact
repeat skipped the completed window. Independent readback checked 29 original
PDFs and all 44 version receipts, including the 14 preserved earlier failures.
The 30 new versions contain 133 physical pages, independently counted; 28 are
ready for review and two require extraction review. Seventy-four notices and
19 commission records remain queued. No new original is automatically published
to the knowledge corpus.

The actual Azure collector timer completed a manual invocation with
`skipped_completed`. The enrichment and collector implementation gates are
complete. Phase 3 operational closeout remains open for unforced scheduler
confirmation: the collector at 02:35 SAST and PMG at 16:00 SAST on 12 October.
These sources provide bounded recent-index coverage, not a complete gazette
archive or independent assurance that every commission announcement is published.

The founder authorized applying the reviewed tags on 11 October. After the
current closeout, the next engineering assignment is entity discovery while the
founder researches X accounts. The canonical roadmap remains unchanged. PULSE
answer improvements and internal product testing remain after Phase 4.

The founder is commissioning retrieval-quality research into approaches,
trade-offs and an evaluation method before selecting an implementation. Research
can proceed as input to later decisions; implementation and internal product
testing remain after Phase 4.
