# Madlanga oral testimony · T1 · 16 December 2026 SAST

## Ruling and evidence

**Hold ingestion.** The [commission robots file](https://criminaljusticecommission.org.za/robots.txt)
returned 200 with a wildcard allow for / and no AI-specific group. The listed
sitemap returned 404. The [homepage](https://criminaljusticecommission.org.za/)
calls hearing records public. The home, about and hearings pages exposed no
usage-terms link or crawler meta rule. Both /terms and /terms-and-conditions
returned 404. The public catalogue host returned 404 for robots.txt. No
affirmative licence for indexing was established. Terms of reference describe
the inquiry's mandate.

All three public downloads returned HTTP 200, application/pdf and
**X-Robots-Tag: none**. This is [noindex and nofollow](https://developers.google.com/search/docs/crawling-indexing/robots-meta-tag#none).
It does not prohibit the initial fetch. Treat it as a hold for knowledge
indexing. Obtain explicit reuse clearance and an indexable official release
before acquisition. Do not use a mirror, cached copy, alternate agent or
captions to bypass the restriction. The reader refuses these hashes and
restrictive headers. No signed URL, credential or testimony text is retained.
Response headers, hashes and five redacted label lines per sample are in
`__tests__/fixtures/madlanga-transcripts/`. Only layout survives in the fixtures.

The [hearings index](https://criminaljusticecommission.org.za/hearings)
groups dates by month. A day opens recordings, transcripts, statements and
exhibits. Witnesses and evidence leaders appear in free-text summaries, sometimes
multiple or incomplete. Do not infer a full identity from a surname or title.
On 16 December the public listing showed 203 published dates from 17 September
2025 to 14 December 2026. Of 190 transcript-labelled entries, 189 were PDF
paths covering 186 distinct dates, with three extra entries and 17 dates
without a PDF. One entry was an MP3. Resolve duplicates by reviewed version
and hash before use. File links expire. Cite the stable dated hearing page.

| Day and witness label | Pages | Extracted words | Restriction cues |
|---|---:|---:|---:|
| [2 · Lt Gen Mkhwanazi](https://criminaljusticecommission.org.za/hearings/2025/09/18) | 188 | 42,467 | 1 |
| [4 · Gen Masemola](https://criminaljusticecommission.org.za/hearings/2025/09/22) | 177 | 39,705 | 2 |
| [45 · Minister Mchunu](https://criminaljusticecommission.org.za/hearings/2025/12/05) | 402 | 89,573 | 10 |

The counts include page furniture. Cues are matches for in-camera, closed
session, redaction, confidentiality or protected witness language. A reference
alone cannot establish whether proceedings were closed. All three require
review. The commission linked YouTube hosts on 177 dates, including [Day 2](https://www.youtube.com/watch?v=KqYE4kedRM8).
Commission and [EWN](https://www.youtube.com/watch?v=BO7dqdLD2GI)
broadcasts are metadata leads only. I found [SABC News coverage](https://www.youtube.com/watch?v=kEBLhMsW6a0) but could not verify a complete SABC feed. The project YouTube rules prohibit caption,
audio or video acquisition. Do not substitute commentary for testimony.

## Scope, cost and capacity

Use the founder-supplied 26,352 pages as a planning figure for oral testimony,
not a verified count of downloadable pages. The 767 sampled pages contain
171,745 whitespace words, roughly 224/page or 5.90 million words at that scale.
At 1.5 tokens/word plus 30 context tokens for each of 130,000–180,000
page-bounded turn fragments, allow 12.75–14.25 million tokens.
At [USD 0.02 per million](https://developers.openai.com/api/docs/models/text-embedding-3-small)
for text-embedding-3-small this is about **USD 0.26–0.29** for one pass.
Fragment counts are a sensitivity range based on roughly 5–7 labels/page
including continuations. Count tokens on the actual cleared package and
agree a cap before spending. Retries, OCR and other services are excluded.

At 1,536 float32 dimensions the raw vectors add 0.80–1.11 GB. With an
illustrative 30% graph allowance this is 1.04–1.44 GB. At 20–40 KiB per
indexed document including vector, searchable fields and serialized provenance,
allow 2.66–7.37 GB total incremental storage. Measure actual bytes in a small
approved pilot. [Basic limits](https://learn.microsoft.com/en-us/azure/search/search-limits-quotas-capacity)
for eligible recent South Africa North partitions are 15 GB total and 5 GB
vector per partition. Verify actual quotas, existing indexes and rebuild
headroom. Current reconciliation stops above 100,000 skip. Replace that
paging strategy and prove parity before a full load. No new index fields.

## Editorial order and controls

1. Start with the public testimony on alleged political interference, including
   the disbandment of the political killings task team, relevant instructions
   and responses. Review Days 2, 4 and 45 first, alongside cross-examination.
2. Add relevant investigators, decision makers and corroborating or conflicting
   testimony. Keep questions, answers, denials and findings distinct.
3. Complete other cleared days, identifying gaps and duplicate versions.
   The commission is authoritative for the record of what was said. A witness
   assertion remains testimony. Never treat a question as proof.

Hold any restricted, sealed, anonymised, redacted or uncertain session for
independent review. Never reconstruct omitted material, infer a protected
identity or expose private contact details. Reject full, masked or separated
identity numbers and suspect contact information before persistence. Require
visual comparison for hidden text, addresses, children, pseudonyms, dates,
speaker changes and page order. A mixed or unreadable source needs a separately
cleared public edition. No silent OCR or dropping of uncertain testimony.

## Preparing a cleared candidate

I followed the earlier Madlanga media statement release pattern. The 38
registered statements used reviewed chunks with individual release receipts.
T1 adds no approved register entries. The private register accompanies each
candidate. The date in a hearing URL identifies proceedings. Publication date
stays unknown until supported by separate evidence.

1. Recheck terms, both robots files, file headers, publication status, media
   kind and visibility. Require written reuse clearance, an indexable public
   edition, and visual privacy review of the complete PDF including metadata
   and hidden layers. Record the clearance document digest. Obtain the PDF
   digest independently. Never use a local file to evade a restriction.
2. Prepare a private JSON spec with ISO `date`, integer `day`, exact uppercase
   speaker label `witness` without colon, lowercase hex PDF `sha256`,
   `clearance_sha256` and boolean `public_reviewed` set to true. These are
   operator attestations. Verify the underlying evidence independently.
   An optional `cover_sha256` pins the exact UTF-8 first page returned by
   `pdftotext -layout` without its form feed. Only omit a checked cover.
   Hold multi-witness days until attribution can be confirmed per turn.
3. Run `python3 -B scripts/madlanga_transcripts.py --spec SPEC --spec-sha256 HASH --pdf PDF`
   with Python 3.10+ and Poppler. This returns counts and the PDF hash only.
   For a newly permitted public edition, `--fetch` replaces `--pdf PDF` and
   requires requests. It resolves one published day and one PDF through the
   public client listing. A changed API, redirect, missing pin or ambiguous
   listing stops preparation. No retries against alternative hosts.
4. Add `--prepare PRIVATE_DIRECTORY` and type `yes` only for a reviewed local
   candidate. Use a new private directory outside the checkout. Protect the
   PDF and review artifacts under the approved retention policy. Repeating
   the same preparation verifies the receipt and returns the prior release
   hash. A changed package or edition needs fresh review. Do not replace a
   released day silently.
5. Verify the physical page against the PDF. Each chunk holds one speaker
   and one physical page. A turn crossing pages retains its number. Long
   turns split without overlap at word boundaries under 400 words and 4,000
   characters including context. Keep the actual speaker distinct from the
   day's witness. Body-unit offsets exclude generated context. The release records whole-chunk word spans. Cite hearing date,
   day, witness, actual speaker, physical page and stable URL. Compare all
   boundaries and page furniture manually before signing. The three redacted
   layouts test label recognition only. Full-day accuracy remains unverified.
6. Bind `release/release.json` and its hash to a frozen, reviewed identity
   snapshot via `scripts/prepare-knowledge-enrichment.py`. Review enrichment
   and run `scripts/ingest-document-chunks.ts --dry-run` with release and
   enrichment directory plus both hashes. Require zero holds and inspect
   each unit of at most 500 chunks. Keep publication blocked until an exact
   receipt for each unit is signed. Check existing source identity and prior
   receipts before any replay.

## Production gates

Obtain separate founder approval for each production action. Check backups,
lock headroom and both validated type constraints before applying
`20261216213000_hearing_transcript_type.sql`. It validates existing rows
under table locks. Schedule a quiet window. Before any transcript writes,
rollback can restore both original checks in one transaction after verifying
zero transcript rows. With rows present, hold rollback for a reviewed recovery
plan. Release the matching type vocabulary separately.

Approve the exact embedding spend and each reviewed publication unit before
execution. The existing promotion writes `knowledge_chunks`. Its change
trigger records the chunk key. The existing sync rereads eligible rows into
`kc-v1`. Confirm the index, alias and consumer are ready before publication.
Check cursor progress, counts, rejected exclusions and sampled citations
after an approved pilot. Stop on drift. No direct index write or flag change
is part of T1.
