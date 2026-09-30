# Native Azure close-out — 30 September 2026

I deployed the repaired native backend and scheduler. The frontend remains on
Vercel; API execution and all retained scheduled workloads now have native Azure
execution. The database remains on its existing managed PostgreSQL service.
The frontend proxy is published and verified against the native backend. The
reviewed 2026 answer cases now meet their core acceptance criteria; broader
document testing still identifies comparison and legal-enumeration gaps.

## Initial native cutover evidence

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
| Bluesky | Retired; the initial transport result did not justify ongoing collection. Historical records are preserved. |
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
A signed-in native request delivers the correct 2026 ANC source and policies.
All 27 reviewed manifesto cases were subsequently exercised through the deployed
frontend, native backend, real provider and streamed delivery. The EFF allocation
answer preserves the distinction between free basic services and the proposal to
raise the municipal funding share from about 9% to at least 15%.

The deployed catalogue now reads the complete shared public document inventory,
with pagination and visible failure on an incomplete read. It lists 23 manifestos
(14 from 2024 and nine from 2026), preserving exact years and editions, or all
34 canonical documents. It does not infer inventory from sampled passages or
read private client material.

Named-source priority fixes the previous substitution of the 2026 infrastructure
address with the budget speech. The 2025 address now delivers the complete
fourteen-person tribute. Constitution questions no longer trigger Chapter 9
priority merely because they name the Constitution.

Sixty authenticated deployed requests completed with HTTP 200, Azure runtime
headers and complete streams. Representative coverage includes every stored
document, not every claim in every document. The wider quality gate remains open:
an ANC comparison using both full manifesto titles loses 2024 evidence; the
section 152 answer omits community involvement; the POPIA purpose answer omits
the rights/remedies and regulator clauses. These are recorded as failures or
incomplete coverage, never converted into passes by source-title checks.
IEC remains paused while those repairs and the broader acceptance are reviewed.

## Validation

- Isolated full suite: 103 files passed, one opt-in file skipped;
  2,666 tests passed, one skipped; exit 0.
- Typecheck: zero errors, exit 0.
- Scoped lint: zero errors, fourteen warnings; exit 0.
- Native production build: exit 0.
- Scheduler build: exit 0; scheduler test files: 3/3 passed.
- Completed native artifact: eight secret values checked, zero matches.
- Source manifest binds the deployed artifact to the reviewed candidate hashes.

Final document repair: 231 focused tests passed; full suite 108 files passed and
one opt-in file skipped, with 2,692 tests passed and one skipped. Typecheck and
native production build exited 0. Scoped lint reported zero errors and five
warnings. Backend deployment `fdc80404-0917-48c7-a5b4-8e9bfeafd452` is active and
successful; final archive SHA-256 is
`5a74cd86ed296d3f3608f734780965727e5c8b93d44e6d8ef3a28e54fab436ca`.
The completed archive passed ZIP integrity and an eight-value secret scan with
zero matches. `document-source-manifest.json` binds this repair; the earlier
manifest is retained for the prior backend artifact.

Frontend deployment `dpl_2PtTLCqUDFjwwuKXvNrHyuUzaGmU` is READY on commit
`978e19c4f56bc955619a5390cbcfbd507dde7dfd`. Dashboard status returns HTTP 200
from Azure. Unsigned chat does not deliver an answer stream; this identity
configuration returns an HTML authentication challenge, not a claimed HTTP 401.

Temporary Bedrock access was verified from the ignored local environment. Sonnet
returned HTTP 200 and `READY.` with the saved token; Cohere returned HTTP 200,
two results and the expected water passage first using signed temporary
credentials from the same renewable identity. The bearer token itself does not
authenticate Agents Runtime. Two authentication test files passed, including
actual SDK signing across credential renewal; the locked helper audit reports
zero known vulnerabilities. A local environment snapshot is not production
credential rotation. The founder reports retiring old keys; none were deleted here. The generated
local bearer/alias/expiry entries were then removed to let the newly created key
be saved in `.env` without being shadowed by `.env.local`. All twenty-six
original local entries remain unchanged. The refresh command now refuses to
shadow a bearer key already saved in `.env`. The new manually created key has
not been verified until its local value is supplied.

A premature scheduler archive publication was rejected before activation. I
retained that failed attempt, waited for archive completion, verified ZIP integrity
and then published successfully. No unreviewed source work or original documents
were removed.

## Remaining boundaries

Frontend production uses `OPENPULSE_BACKEND_URL` and its server-only proxy
secret, with `OPENPULSE_AZURE_BACKEND` absent. Native
builds must keep the native flag true and must not configure an outbound backend
rewrite. Signed-out denials, streaming and correct source/cycle facts must pass
through the frontend URL. Broader document acceptance must clear before IEC
execution is released.

The production typed vector RPC is still absent; filtered document requests retain
the existing fail-closed keyword/source-title path. Existing parliamentary noise,
PMG source-shortening reconciliation and the held historical video channel are
not represented as resolved by this release. Primary answering, classification,
briefs and keywords use Foundry; the existing Gemini answer fallback, identity
provider and managed PostgreSQL service are still external dependencies.
Production Cohere reranking is not activated by the authentication helper: the
existing implementation is a separate evaluation harness. Unattended Bedrock
rotation requires a renewable workload identity; the helper renews local
credentials while the AWS login remains refreshable. Deep analysis remains
deferred.

Rollback: retain the previous frontend deployment
`dpl_BxbhdD7GKfx2V2Hsp5cfLMYwHFvA` and the active Azure deployment receipts. Do not
restore duplicate schedule ownership blindly. A rollback must explicitly choose
one scheduler, verify its target and preserve successful ingestion records.


## Bluesky retirement correction — 12:04 SAST

The approved roadmap retires Bluesky because of insufficient South African political presence and reserves the planned Social surface for curated Twitter/X. The earlier 3,355-item transport result did not justify continuing that collector. I disabled BLUESKY_TIMER_ENABLED, set AzureWebJobs.blueskyTimer.Disabled=true and disabled both Bluesky monitoring rules. Historical records are retained. The legacy function name remains in platform metadata; this is verified disablement, not a claimed deployed code removal.

The scheduler source now excludes the retired timer even when the obsolete activation flag is true. Typecheck, the three scheduler test files and the scheduler build all exited 0. This source change is a candidate until its publication is verified. The monitoring parameter file now keeps Bluesky disabled for redeployment; other activation values and the fixed activation instant are preserved.

The manually saved Bedrock key is present in .env.local and has an encoded expiry of 21:58 SAST. A later duplicate expired entry shadowed it in the actual environment loader. I retained the new key byte-identically, removed the expired duplicate and legacy alias, and aligned its region and analysis profile to us-east-1. Live authentication returned HTTP 403 with Authentication failed; the CLI separately reports an expired login session. Local configuration is repaired, while renewed model access remains unverified pending sign-in.

## Published retirement and current close-out

The retirement source guard is published, not merely configured. Scheduler
deployment `b941900d-6137-417a-a454-a3ea8187105a` completed successfully at
13:49 SAST. Its completed archive SHA-256 is
`ec5e810ddd15c62557e42e3feb73b810c487baa4b0ffb8a28ea3ca42a9c6f430`.
Read-back lists fourteen functions and excludes the retired timer. Twenty-one
monitoring rules remain enabled; only its two dedicated rules are disabled.
The native backend target, four video shards, other workload flags and original
heartbeat activation instant are preserved. Historical social data is unchanged.

The 14:15 SAST RSS run identified a timeout at the old Pretoria Rekord redirect.
The old and direct publisher URLs returned byte-identical XML. I updated only
that existing feed's URL and audit metadata. Native verification at 14:33 SAST
successfully fetched it and its normal success transition cleared the error
counter. The run saved and classified sixteen articles; a different publisher
timed out, so the actual fleet result was degraded at 23/24. That publisher
subsequently recovered during normal scheduled execution. No health counter was
manually reset and no already-served ingestion window was replayed.

At 17:45 SAST RSS remained degraded at 22/24 because the two Eastern Cape
publishers' old Arc feed URLs had begun returning 404. The publisher announced
its new website on 30 September, and the live homepages advertise replacement
RSS links. The real parser verified fifty recent, dated items from each new
feed with no future dates. I updated only the two existing active rows and
their migration metadata, retaining all article history and the separate
manually disabled historical feed. Native acceptance of those changes is
recorded separately in the final feed-repair receipt.

The 17:53 SAST telemetry read confirms successful narrative processing of all
176 entities, alerts processing of all 176, sentiment processing of 25 articles,
keyword processing without backlog and all five scrapers. The daily video and
parliamentary timers returned `skipped_completed` after the earlier verified
manual executions; those results confirm the duplicate guard, not new data
ingestion. The weekly brief remains subject to its next natural cadence.
The historical retired-source failure remains visible and is not an active
collector or a current health claim.

## Renewable model access boundary

I completed the scoped runtime role and user permission setup. The runtime
profile can assume `OpenPulseBedrockRuntime` from the existing `lunga-cli` IAM
user and is restricted to the reviewed analysis profile and reranking model.
The helper checks the assumed identity before exporting temporary credentials,
renews its token before the role session expires, and preserves manually saved
keys unless replacement is explicitly requested. Reranking uses signed temporary
credentials from the same provider, not an unsupported bearer header.

Both existing CLI profiles currently authenticate as root. The service rejects
root role assumption; the temporary bootstrap trust was removed. Runtime
validation therefore remains pending `aws login --profile lunga-cli`, signed
in as that IAM user. No long-term credential was created. The founder's saved
key remains byte-identical. A root analysis probe timed out without a successful
receipt, was not retried and is recorded as uncertain, not zero cost or success.
This setup does not activate production reranking or deep analysis.

## Independent reliability acceptance tooling

The separate acceptance toolkit records 84 diagnostic cases and 108 scheduled
requests, including multi-turn corrections, year/type changes, document coverage,
legal qualifications, complete lists, source identity and tenant isolation.
Its 21 scorer tests pass. It grades transport, delivered evidence and factual
support separately and refuses to pool candidate and deployed results.
Independent reviews bind to the exact frozen pack and answer capture. Missing
source bindings, missing repetitions and unknown critical checks block release.
The frozen pack hash is
`6f5ac3215c84d03141bef78d1ecd3978faad24918b2673bc73a76833eed189b6`.

All 34 retained public files are hashed; 21 match reviewed ingestion bindings,
and selected full-chunk bindings cover sixteen sources. The remaining gaps are
explicit unknowns. This is prepared tooling, not a new live factuality pass.
The observed sixty cases remain regressions, not a blind benchmark. No tenant
content or full private traces are committed.

The separate two-file reliability candidate passes 232 focused tests and fixes
three lookup checks locally. Independent boundary checks still lose enumeration
items at short excerpt budgets. Its snapshot has no Git metadata and has not
been committed or deployed here. The exact conversation, list coverage and
deployed-answer gates remain open. Nine ingested 2026 manifestos are preserved;
the seven prepared election documents remain paused.

## Final isolated validation

- Application suite, one worker: 108 files passed, one opt-in file skipped;
  2,692 tests passed, one skipped; exit 0.
- Typecheck and production build: exit 0.
- Scoped lint: zero errors, five warnings; exit 0.
- Scheduler typecheck, build and all three separate test files: exit 0.
- Authentication helper: nine assertion tests passed; syntax checks exit 0.
- Acceptance toolkit: 21 assertion tests passed; syntax checks exit 0.
- Synthetic acceptance deliberately returns unknown and exit 1; it cannot
  establish a live answer-quality pass.

Vitest excludes the separate Node test packages; they are tested with their own
runner rather than misreported as missing-credential failures. The shared
checkout's unrelated staged display repair, stashes, source-register work,
document libraries and worker snapshots are outside this release.

## Final RSS execution — 18:30 SAST

The native Azure RSS route returned HTTP 200 and healthy at 18:30:56 SAST:
24/24 configured and attempted feeds succeeded, with no errored, blocked or
unattempted feeds. It saved 104 articles and classified all 104, with zero
classification errors, zero pending classifications and zero health-write
failures. Production read-back confirms zero nonzero error counters among
serving feeds, including both migrated publishers, Pretoria Rekord and Review.
Their counters cleared through normal successful fetching, not manual resets.

The advertised Dispatch alias redirected to a hostname that no longer resolved
from Azure. The current canonical publisher endpoint is
`https://dailydispatch.co.za/rss/`; the Herald uses
`https://theherald.co.za/rss/`. Only the existing feed URLs and audit metadata
were repaired; source history and the disabled historical row remain intact.

This acceptance used an authenticated manual request to the native route in its
next normal eligible execution window, with the normal duplicate guard intact.
It proves a real successful fetch, save and classification; it does not claim a
future scheduled fresh-fetch receipt. The next timer may correctly skip that
completed window. The final counts and URL diagnostics are retained in
`publisher-feed-migration.json`.
