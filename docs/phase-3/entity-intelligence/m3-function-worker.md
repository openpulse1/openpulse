# Milestone 3 discovery worker

`entityDiscoveryWorker` runs extraction, resolution and compaction in the Azure
Functions scheduler process. It wakes every 15 minutes, at :07, :22, :37 and
:52. Timer registration requires `ENTITY_DISCOVERY_WORKER_ENABLED=true`. The
scheduler builds the timer as a standalone Node 22 bundle from the shared
`lib/entities/discovery-v2` source. Install the root and scheduler dependencies
before building the scheduler.

## Data path and permissions

The candidate migration is `20261209100000_m3_discovery_worker.sql`. Each new
`articles` row queues one record in `entity_discovery_v2_queue` in the source
insert transaction. The worker reads the stored title, followed by two newlines
and stored content when present. Spans refer to that concatenation and term
resolution uses the publication day in UTC.

Each new `official_document_versions` row at `ready_for_review` queues one
record per stored page. The page key combines the SHA-256 of the version's
six-field receipt key and the one-based page ordinal. Spans refer to the page's
stored text. An OCR-ready derivative enters through its own stored version once
existing ingestion produces it. An undated record uses a sentinel day so an
undated reference to an office cannot inherit a present-day office holder. The
worker consumes stored text and sends requests only to the Data API.

At each enabled tick the Function App uses `DISCOVERY_DATA_API_URL` and a bearer
credential for PostgreSQL role `openpulse_discovery_worker` from
`DISCOVERY_DATA_API_TOKEN`. Provision the credential separately via a Key Vault
reference. This non-login role reaches the source and discovery tables only
through three Data API functions.

| RPC | Reads | Writes |
| --- | --- | --- |
| `m3_discovery_registry` | Latest published row in `entity_discovery_v2_registry` | |
| `m3_discovery_claim` | Leased source records in `articles` and `official_document_versions` | Lease fields in `entity_discovery_v2_queue` |
| `m3_discovery_finish` | Registry revision, lease owner, today's mention bytes | `entity_discovery_v2_mentions` and terminal or deferred queue state |

Compact rows hold the source pointer and hash, extraction and resolver versions,
the registry revision, and encoded surfaces, spans, references and reason codes.
The worker logs a `scheduler_run` JSON line with outcome, elapsed milliseconds,
claim, save, park and mention counts. Logs carry no record text, credentials or
response bodies. The discovery tables are private and do not publish information
to the public site. The older backend scan and its observation tables are separate.

## Published registry

Install M2 before the candidate M3 migration, regardless of filename order.
After publishing, run `tsx scripts/project-m3-registry.ts plan <M2-receipt-hash>`
with the approved database connection in the environment. The corresponding
`apply` command runs as `service_role` and inserts the read projection in
`entity_discovery_v2_registry` only after successful canonical publication.
The row contains the publication revision hash, publish time, inclusive Police
review-until day, shared `buildRegistry` input, and canonical person IDs. The
input uses the production register path in `score-discovery-golden.ts` for
admitted Parliament links, cleared Cabinet offices, verified Police facts and
accepted institution heads. After the institution-head migration, each published
`institution_head` supplies its own term and review deadline. Without a published
claim that body has no projected holder. Golden-only names and Commission roles cannot
supply it. An unverified Police minister is excluded by canonical ID across
the directory and roster. The writer uses the source dates on the published records.
Profile gaps, label holds and fixture identities stay out. The Police facts
govern that portfolio and the registry bounds the term to the verified window.
Other undated terms apply from the source verification day. The worker compacts
the surfaces from `resolveRecord`. The office-phrase resolver remains a separate
entry point.

The canonical ID map must cover the builder's generated IDs exactly
(`mp:<authorityKey>`, `cabinet:<slug>`, `office:<slug>`,
`head:<body>:<slug>` where applicable). A roster-backed office uses the roster
authority key. Multiple builder IDs can join only if the published projection
binds them to the same canonical UUID. The projection writer must reject any
derived key shared by different canonical people. An absent or invalid
registry stops the tick before it claims work.

The writer takes the latest M2 receipt hash and creation time, reads the
current heads and checks the same snapshot under the M2 publication lock
during insert. An identical replay leaves the row untouched. Conflicting IDs,
stale receipts and dates that cannot fit the single-window format fail closed.
The script runs the same registry builder and loader as discovery, avoiding
a second implementation of key generation in SQL.

Enabling the worker requires an approved migration rehearsal and application,
a published projection and the scoped credential. The monitoring template's
`discoveryWorkerEnabled` parameter defaults to false. When enabled, its two
rules check every five minutes for failures or no run in the last 30 minutes.

An existing corpus
backfill, later edits to an already processed article, or reprocessing under a
new version would require a separate plan.

## Batching, leases and recovery

Each invocation claims up to four batches of 16 in queue order. Claim uses
`FOR UPDATE SKIP LOCKED` and a fresh, two-minute lease. The worker budgets 60
seconds with eight seconds per RPC. A finish transaction validates the lease
before saving a compact row and marking its queue item saved. A unique source
key and one compact row per job make rerunning a completed job a no-op.
Transport errors and interruptions leave uncommitted leases to expire.
Database pressure or an ambiguous network response after commit needs no
immediate retry. The next tick sees committed work as done and can reclaim
expired incomplete work.

A missing, malformed or oversized source or an extraction failure parks that
row with a stable code and allows the rest of the batch to commit. Page and
article text is bounded at 64 KiB per record and a compact result at 96 KiB.
The database enforces an 8 MiB daily compact-payload allowance with a
transaction lock. When a finish would exceed it, that batch waits until the
next SAST day and the timer reports a storage warning. Review queue lag,
parked counts and measured storage before enabling. Discovery rows accumulate
until a retention policy is applied.

## Estimated daily Functions cost

The 7 December catch-up measured 920 local articles over roughly four days,
about 230 per day in that copy, with Azure ingesting separately. I use 230
articles/day as a planning proxy, allow for 200 official-document pages/day,
and assume 300 aggregate billed seconds across 96 ticks at the scheduler's last
recorded 2 GiB Flex configuration. At USD 0.000026 per GB-second and USD 0.40 per million executions,
the gross estimate is **USD 0.016/day** before the shared free grant. If all
96 ticks used the full 60-second worker budget, the same model would be about
USD 0.30/day. The estimate excludes shared database, storage and telemetry
charges. Worker runtime, actual article volume and billing need measurement
during an approved pilot. [7 December catch-up](../../dev-logs/2026-12-07.md) ·
[7 November scheduler configuration](../../dev-logs/2026-11-07.md) · [Microsoft’s Flex Consumption cost example](https://learn.microsoft.com/azure/azure-functions/functions-consumption-costs)
