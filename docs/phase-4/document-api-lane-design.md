# Historical proposal — Document and API Lane Integration Contract

Status: **design proposal, retained on 8 November 2026.** This document records
an earlier design and its dated observations; it is not an implementation status
report or authorization. Entity intelligence and discovery belong to **Phase 3.7**
in the authoritative [roadmap v2.4](../roadmap-v2.4/OpenPulse-Roadmap-v2.4.txt).
The `docs/phase-4/` path is retained for historical references; it does not assign
this proposal to Phase 4 or change the founder-approved sequence. The
founder-approved foundation, roadmap and later approved designs
govern scope. Tables, routes, provider choices and readiness claims below must be
reconciled with current code before implementation.


## The problem this solves

There are now five ingestion lanes under `app/api/ingest/` — `rss`, `bluesky`,
`pmg`, `scrapers`, `youtube` — plus the canonical document lane
(`supabase/migrations/20260814170000_add_canonical_ingestion_staging.sql`). Each
knows its own sources, its own schedule, its own failure handling. There is no
`source_connector` concept anywhere in the repo: `grep -rn "connector"` over
`lib/`, `app/`, `supabase/migrations/` and `docs/phase-3/` returns nothing.

The consequences are already visible:

- **Source governance lives in one lane's table.** `rss_feeds` carries
  `credibility_tier`, `political_lean`, `source_weight`, `source_tier` — real
  editorial policy. A PMG record or a canonical document has no equivalent, so
  those signals silently do not exist for anything that is not an RSS item.
- **Circuit-breaking is per-lane.** `rss_feeds` has `error_count`,
  `circuit_breaker_tripped_at`, `reset_cycle_count`. Nothing else does.
- **Adding a sixth lane means writing a sixth scheduler, a sixth breaker and a
  sixth ad-hoc source table**, and entity discovery would then need to learn all
  six.

## Part 1 — the `source_connectors` registry

One table describing *every* place content enters the system, whatever the lane.

| column | type | notes |
| --- | --- | --- |
| `id` | uuid pk | |
| `key` | text unique | stable slug, e.g. `rss:news24`, `api:pmg`, `doc:zondo` |
| `kind` | text | `feed` \| `api` \| `document_root` \| `scraper` |
| `display_name` | text | |
| `endpoint` | text | URL, API base, or document root path |
| `auth_mode` | text | `none` \| `api_key` \| `oauth` \| `signed_url` |
| `secret_ref` | text | **name** of the env var or vault key — never the secret |
| `enabled` | boolean | |
| `cadence_minutes` | integer | advisory; the scheduler still owns timing |
| `credibility_tier` | smallint | lifted from `rss_feeds`, now lane-agnostic |
| `political_lean` | numeric | " |
| `source_weight` | numeric | " |
| `terms_status` | text | `unreviewed` \| `permitted` \| `restricted` \| `prohibited` |
| `terms_reviewed_by` | text | |
| `terms_reviewed_at` | timestamptz | |
| `error_count` | integer | breaker state, now lane-agnostic |
| `circuit_breaker_tripped_at` | timestamptz | |
| `last_success_at` | timestamptz | |
| `last_error` | text | bounded |

Three things this deliberately does:

**`secret_ref` holds a name, never a value.** The registry is read by service-role
code and is exactly the kind of table that ends up in a debug dump. It records
*which* credential a connector uses so the operator can find it; the credential
itself stays in the environment or the vault.

**`terms_status` defaults to `unreviewed` and blocks ingestion.** Nothing is
fetched from a connector whose terms have not been reviewed by a named human.
Licensing and POPIA conclusions are the founder's lawyer's to make; this column is
where that decision is *recorded*, not where it is made. `docs/phase-3/`
already carries a manual-review gate for canonical documents — this generalises
the same gate to APIs and feeds.

**Editorial signals move up out of `rss_feeds`.** The migration path is additive:
`source_connectors` is created and backfilled from `rss_feeds`, `rss_feeds` gains
a nullable `connector_id`, and the RSS route reads through it. `rss_feeds` keeps
its feed-specific columns and is not dropped. No lane is rewritten to land the
registry.

## Part 2 — the post-ingestion discovery contract

Discovery must not be called inline by an ingestion lane. Two reasons, both
concrete:

1. `app/api/ingest/rss/route.ts` already declares `maxDuration = 300` and already
   fires classification as fire-and-forget
   (`classifyWithLLM(...).then(...).catch(...)`, ~line 120 — pre-existing). Adding
   a synchronous discovery call puts a second unbounded LLM dependency inside a
   bounded HTTP request.
2. A fire-and-forget call in a serverless function is not durable. The instance
   can be frozen or reclaimed once the response is returned; work started that way
   and not awaited may simply never finish, and nothing records that it didn't.

So the contract is: **a lane records that content arrived. It does not process
the consequences.**

```ts
/** Emitted by every ingestion lane, exactly once per ingested item. */
interface IngestionEvent {
  /** 'article' | 'document_chunk' | 'api_record' */
  subject_type: string;
  /** primary key of the row the lane just wrote */
  subject_id: string;
  /** source_connectors.key — never a raw URL */
  connector_key: string;
  /** what the lane did: 'created' | 'updated' | 'reclassified' */
  action: string;
  /** bounded, lane-specific, no content bodies and no secrets */
  payload: Record<string, unknown>;
}
```

Constraints that make this safe to consume:

- **`payload` carries identifiers, not content.** No article body, no chunk text,
  no credential, no full source URL. A consumer that needs the text reads the row
  by `subject_id`, under its own authorisation.
- **`connector_key` is a registry key, not a URL.** Consumers cannot be tricked
  into fetching an attacker-supplied endpoint by a field in an event.
- **The event is written in the same transaction as the row it describes.** If the
  article write rolls back, so does the event. This is the entire reason the
  outbox is a table and not a queue client.

Entity discovery is then just one consumer: it subscribes to
`subject_type = 'article'`, reads the stored extractor output, and writes
`entity_candidate_observations` (see `entity-discovery-design.md`). Adding a
second consumer later — re-embedding, alerting, geocoding — requires no change to
any lane.

## Part 3 — the durable outbox boundary

### `ingestion_outbox`

| column | type | notes |
| --- | --- | --- |
| `id` | bigserial pk | monotonic; drain order |
| `subject_type` | text | |
| `subject_id` | uuid | |
| `connector_key` | text | fk to `source_connectors.key` |
| `action` | text | |
| `payload` | jsonb | bounded by a size check constraint |
| `created_at` | timestamptz | |
| `available_at` | timestamptz | backoff on retry |
| `locked_by` | text | worker identity, server-minted |
| `lock_expires_at` | timestamptz | |
| `attempts` | integer | |
| `state` | text | `pending` \| `processing` \| `done` \| `dead` |
| `last_error` | text | bounded, no payload echo |

Unique on `(subject_type, subject_id, action)` so a lane that retries cannot
enqueue the same work twice.

### Where the boundary sits

```
  scheduler (Vercel / GitHub / Azure timer)
        │
        ▼
  cron_job_executions ─── window gate  (EXISTS: lib/cron/execution.ts)
                         at-most-once RECORDED SUCCESS per window,
                         NOT at-most-once execution — see below
        │
        ▼
  ingestion lane ── writes article  ┐
                                    ├─ ONE transaction
                    writes outbox   ┘
        │
        ▼  (returns; request over)
  ─────────────────────────────────────────────
        │
  outbox drainer ── its own cron job_key, its own window
        │
        ▼
  consumers: entity discovery, re-embedding, alerting
```

Two separate durability mechanisms, doing two different jobs:

- **`cron_job_executions`** answers *"has this scheduled window already been
  served?"* It is keyed to a server-derived time window, so three schedulers
  firing minutes apart collapse to one execution.

  Precisely: it guarantees **at most one recorded success** per window and at
  most one live claim at a time. It does **not** guarantee the work runs at most
  once. A worker whose lease expires mid-run does not stop, so a takeover worker
  can run concurrently with it; and a worker that finishes but cannot record
  completion leaves the window to be retried. Duplicate work is made rare and
  bounded, not impossible, and nothing downstream may assume otherwise. This is
  a second, independent reason every consumer must be idempotent — the outbox's
  at-least-once delivery is not the only source of repetition.
- **`ingestion_outbox`** answers *"has the consequence of this specific item been
  processed?"* It is keyed to an item, and it survives the request that created
  it.

They are not substitutes. The cron ledger cannot express per-item progress; the
outbox cannot express "this half-hour is already done".

### Drain semantics

The drainer claims a batch with `for update skip locked` and a lease, mirroring
the lease discipline already proven in `acquire_cron_execution`:

```sql
update public.ingestion_outbox o
   set state = 'processing',
       locked_by = p_worker,
       lock_expires_at = now() + p_lease,
       attempts = o.attempts + 1
 where o.id in (
   select id from public.ingestion_outbox
    where state = 'pending'
      and available_at <= now()
    order by id
    for update skip locked
    limit p_batch
 )
returning o.*;
```

- **At-least-once, never exactly-once.** No mechanism here provides exactly-once,
  and none is claimed: the drain lease can expire mid-work exactly as the cron
  lease can, and a consumer that finishes but crashes before marking `done` will
  see its row redelivered. Consumers must be idempotent. Entity
  discovery already is: `entity_candidate_observations` is unique on
  `(candidate_id, article_id)`, so a redelivered event cannot inflate the
  corroboration count — which is exactly the constraint the thresholds depend on.
- **Expired leases are reclaimable**, so a worker killed mid-batch parks its rows
  for one lease TTL, not forever.
- **`dead` after a bounded attempt count**, with `last_error`. Dead rows are
  operator-visible and never silently dropped; a poison event must not be able to
  stall the drain head.
- **Completion is worker-scoped** — `where id = ... and locked_by = p_worker` — so
  a worker whose lease expired and was reclaimed cannot mark the new owner's row
  done. This is the same defect class the cron ledger's owner-scoped completion
  closes.

### RLS and privileges

Both tables follow the pattern established by
`20260829011657_add_cron_execution_ledger.sql`:

```sql
alter table ... enable row level security;
revoke all on ... from public, anon, authenticated;
revoke all on ... from service_role;   -- the bare grant is ADDITIVE; revoke first
grant select, insert, update on ... to service_role;
```

The explicit `revoke all ... from service_role` is not redundant. Production runs
`alter default privileges for role postgres in schema public grant all on tables
to service_role`, so every new table arrives with `arwdDxtm` — including
`TRUNCATE`, `REFERENCES`, `TRIGGER` and PG17's `MAINTAIN`. A bare `grant` on top
of that changes nothing. `DELETE` is withheld from both tables: the outbox is an
audit trail of what the system was asked to do.

## What this does not do

- It does not rewrite any existing lane. `rss_feeds` keeps working unchanged until
  a connector row is pointed at it.
- It does not introduce a queue broker. The outbox is a Postgres table because the
  transactional guarantee — event and row commit together or not at all — is the
  only property that makes the contract trustworthy, and no external broker can
  provide it.
- It does not decide licensing. `terms_status` records a human's decision; it does
  not make one.
