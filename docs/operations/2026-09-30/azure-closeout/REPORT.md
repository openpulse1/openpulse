# Native Azure close-out — 30 September 2026

I deployed the repaired native backend and scheduler. The frontend remains on
Vercel; API execution and all eleven scheduled workloads now have native Azure
execution. The database remains on its existing managed PostgreSQL service.
The frontend proxy is published and verified against the native backend. The
reviewed 2026 answer cases now meet their core acceptance criteria; broader
document testing still identifies comparison and legal-enumeration gaps.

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
