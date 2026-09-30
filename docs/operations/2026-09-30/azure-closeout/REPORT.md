# Native Azure close-out — 30 September 2026

I deployed the repaired native backend and scheduler. The frontend remains on
Vercel; API execution and all eleven scheduled workloads now have native Azure
execution. The database remains on its existing managed PostgreSQL service.
Frontend proxy publication and its complete answer acceptance are the remaining
release gates at the time of this record.

## Deployed and verified

- Native backend: `app-openpulse-backend-prod`, paid Linux B2, Node 22,
  HTTPS/TLS 1.2, Always On, managed identity and object-scoped cron-secret access.
- Backend deployment: `2e10afa1-18e7-4c6c-94cb-a22f21322465`, active/successful.
  Archive SHA-256:
  `48400323e9911dbe900b0a9f22e6712fdc0e58503c29094c8de34fd6f7665c34`.
- Scheduler deployment: `6616cb0f-bf6e-49e1-8866-f030bd8b8903`, successful.
  Archive SHA-256:
  `5dd19cf1d47c4ec7d0cf768c00839bbebe569707d5097e316158e2de74dd9af4`.
- Scheduler read-back: native backend URL; PMG, video and brief flags enabled;
  fifteen functions registered (fourteen timer bindings plus extraction worker).
- Twenty-three log-based monitoring rules enabled. First-cadence heartbeat grace
  uses the fixed activation instant `2026-09-30T05:57:01Z`; subsequent deployments
  must preserve it. Failure alerts remain immediate. The attached nonsecret
  deployment parameters reproduce that configuration.
- All nine legacy repository schedule workflows are disabled. The release removes
  the eight remaining Vercel cron entries after verifying replacement bindings.

## Workload evidence

| Workload | Native verification |
|---|---|
| RSS | All 24 feeds succeeded; zero feed errors. Natural scheduler run at 07:15 SAST saved eleven articles. |
| Narrative | Natural run at 06:10 SAST checked all 176 entities without failure. |
| Alerts | Natural run at 06:40 SAST checked all 176 entities without failure. |
| Keyword | 65 processed, 23 matched, 42 unmatched, zero errors; later natural run healthy with no backlog. |
| Sentiment | 25 processed successfully, zero errors; natural scheduler evidence also successful. |
| Snapshots | 176 snapshots completed without failure. |
| Scrapers | Five sources succeeded, 34 records saved. |
| Bluesky | 3,355 items collected; no matching items; healthy completion. |
| PMG | Eight content types completed with zero errors; 158 premium items excluded. |
| Video | All four shards succeeded, covering 28 active channels; zero failures. One unavailable historical channel remains explicitly held. |
| Weekly briefs | Two eligible previously completed PDFs preserved; two clients without watchlists skipped. No duplicate generation claimed. |

Manual authenticated native-route verification is distinct from timer execution.
The newly enabled daily and weekly bindings still require their next natural
scheduled runs; successful manual route calls do not establish those future
runs. The extraction worker is registered and monitored, with its prior rollout
boundary preserved.

## Repairs and acceptance

PMG writes now use a service-role-only bounded conditional upsert and report real
changed rows. Per-content-type completion prevents a late failure from replaying
all successful types. The weekly execution window is permitted only for the
brief jobs; other jobs retain their one-day limit.

Brief generation reads actual watchlists, propagates data-query failures, applies
request deadlines to generation and rendering, and distinguishes absent storage
buckets from lookup failure. Video ingestion uses the verified publisher channel,
keeps the unavailable historical source held without reshuffling shard identity,
and distinguishes pending classification from failure.

The manifesto catalogue preserves year, election type, edition, party identity
and document restrictions across assembled retrieval results. I reproduced and
fixed additional lowercase party-name and separately qualified edition-comparison
regressions. The nine ingested 2026 manifestos were preserved without re-embedding.
A signed-in native request now delivers the correct 2026 ANC source and policies;
the complete 27-case deployed-frontend acceptance remains pending at this record.
IEC remains paused until that gate clears.

## Validation

- Isolated full suite: 103 files passed, one opt-in file skipped;
  2,666 tests passed, one skipped; exit 0.
- Typecheck: zero errors, exit 0.
- Scoped lint: zero errors, fourteen warnings; exit 0.
- Native production build: exit 0.
- Scheduler build: exit 0; scheduler test files: 3/3 passed.
- Completed native artifact: eight secret values checked, zero matches.
- Source manifest binds the deployed artifact to the reviewed candidate hashes.

A premature scheduler archive publication was rejected before activation. I
retained that failed attempt, waited for archive completion, verified ZIP integrity
and then published successfully. No unreviewed source work or original documents
were removed.

## Remaining boundaries

The next frontend production release must use `OPENPULSE_BACKEND_URL` and its
server-only proxy secret, with `OPENPULSE_AZURE_BACKEND` absent or false. Native
builds must keep the native flag true and must not configure an outbound backend
rewrite. Signed-out denials, streaming and correct source/cycle facts must pass
through the frontend URL before IEC execution is released.

The production typed vector RPC is still absent; filtered document requests retain
the existing fail-closed keyword/source-title path. Existing parliamentary noise,
PMG source-shortening reconciliation and the held historical video channel are
not represented as resolved by this release. Bedrock credential renewal and
retirement remain a separate follow-up; deep-analysis implementation is deferred.

Rollback: retain the previous frontend deployment
`dpl_BxbhdD7GKfx2V2Hsp5cfLMYwHFvA` and the active Azure deployment receipts. Do not
restore duplicate schedule ownership blindly. A rollback must explicitly choose
one scheduler, verify its target and preserve successful ingestion records.
