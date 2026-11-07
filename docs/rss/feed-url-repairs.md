# RSS URL Repairs

Status: public endpoints verified from the local host on 5 September 2026;
production feed rows have NOT been changed. These are news publishers, not party sources.
The later source ruling excludes blocked publishers from these mappings and probes.
The retained endpoints have not been rechecked in this reconciliation.

## Verified Replacements

The machine-readable mappings are in `feed-url-repairs.json`. They are proposals,
not database identities or an executable migration.

| Source | Broken path | Verified replacement | Parsed items | Newest publication (UTC) |
| --- | --- | --- | ---: | --- |
| The Herald | heraldlive.co.za/feed/ (404) | https://www.theherald.co.za/arc/outboundfeeds/rss/ | 44 | 2026-09-04 14:31:41 |
| Daily Dispatch | dispatchlive.co.za/feed/ (404) | https://www.dailydispatch.co.za/arc/outboundfeeds/rss/ | 39 | 2026-09-04 14:28:19 |

The [old Herald homepage](https://www.heraldlive.co.za/) redirects to The Herald's
current domain. The [old Dispatch homepage](https://www.dispatchlive.co.za/)
redirects to Daily Dispatch's current domain.

## Repeatable Verification

```bash
node --import tsx scripts/probe-rss-repairs.ts --probe
```

This script calls the existing `fetchFeed` path, including DNS pinning, TLS and
redirect checks, the 10-second total timeout and 5 MiB response limit. It does
not load environment files, construct a database client, change feed state,
store articles, classify content or call any paid service. No arguments or
`--help` only print usage. Unknown arguments fail without fetching.

Output contains source keys and aggregate publication metadata, not article
text or raw errors. Exit 1 means at least one fetch or parse failed; exit 0
does NOT establish production ingestion, freshness, relevance or novelty.
`recent_items` counts valid timestamps within 48 hours, excluding future dates;
it is not the route's filtered or deduplicated insertion count.

## Still Blocked or Stale

| Source | Observed result | Disposition |
| --- | --- | --- |
| SIU | Local TLS verification fails with `UNABLE_TO_VERIFY_LEAF_SIGNATURE` | Keep disabled. Recheck the certificate chain from production egress; do not disable certificate verification. Check existing scraper ownership before adding another ingestion path. |
| IOL Cape Times | `/cape-times/rss` returns 403 through `fetchFeed` | Keep disabled. Seek a publisher-supported feed or permission; do not bypass the block. Other IOL titles were not independently rechecked in this task. |
| Corruption Watch | `/feed/` forces gzip despite requesting identity; `/feed/rss/` parses | Keep the working alternate. A bounded diagnostic decode of the primary also yielded 10 items, newest 4 August, so compression support would not recover newer articles. |

The SIU error currently maps to `INTERNAL_ERROR` in the shared taxonomy. That is
a separate classification gap, not grounds to accept its TLS connection.
Neither a stale investigative publisher nor an empty valid feed is necessarily
a transport failure. Historical backfill remains out of scope.

## Production Handoff

1. Read the live inventory with authorized access. Match exact stored URLs and
   confirm publisher identity, existing direct/proxy duplicates and current
   lifecycle state. Do not guess row IDs or overwrite a concurrent operator change.
2. Preserve before-images of the affected rows. Never reactivate a
   `manual_disabled` or `quarantined` row as a side effect. No party or PMG feeds
   are included. If a mapping matches no row, reconcile it before proposing an insert.
3. Recheck each replacement through `fetchFeed` from production egress. The local
   results do not establish Vercel reachability or production classification.
4. In a narrowly scoped, conditional transaction, update approved existing rows
   to the verified URL and probation with the documented lifecycle fields,
   clean breaker counters and zero probation successes. Preserve publisher
   weights and record the authorization reason. Do not run `supabase db push`:
   the unrelated unapplied retention migration is still a release hazard.
5. Leave the Azure schedule and the working fleet unchanged. Observe two
   distinct scheduled windows, not two manual fetches. Verify actual fetches,
   persisted new articles or legitimate deduplication, classification, ledger
   uniqueness and promotion only after two probation successes.
6. On a regression, disable only the affected additions with an explicit
   operator reason. Do not restore stale health counters over newer writes or
   erase successfully ingested articles. Report production counts and timestamps
   separately from this endpoint probe.

This session's Supabase connector denied access, so no live row reconciliation,
activation or database verification was possible. Existing on-disk credentials
were not used to bypass that boundary.
