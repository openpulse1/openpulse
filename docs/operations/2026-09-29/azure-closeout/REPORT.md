# Azure close-out: 29 September 2026

## Live evidence

I reviewed the operations inbox. The snapshot failure email arrived at 00:26 SAST on 29 September, confirming delivery through the operational action group. The latest GitHub narrative failure email found in the two-day search refers to dacd8b7 and run 36378480593, completed before the narrative cutover. Email evidence is historical, not a current health probe.

The automatic narrative invocation fc475473-7a4e-4030-b6b0-59fe53473786 completed at 00:11:25 SAST on 29 September: 176 checked, zero failed/remaining, one shift. The automatic alerts invocation 24b454b4-a651-44e1-9336-7d8d0cb1102b completed at 00:40:32 SAST on 29 September: 176 checked, zero failed/remaining, zero alerts triggered. Both are healthy first-attempt Azure executions.

The live RSS heartbeat rule is route-scoped, unlike the older emailed query. It still counts successful outcomes only; degraded executions are therefore not heartbeat evidence under that rule. RSS remains degraded on one of 25 feeds. No monitoring rule was changed during this investigation.

## Snapshot repair candidate

The live API schema and information_schema agree: narrative_history lacks peak_magnitude and requires first_seen without a default. The entity/tag unique index exists. The route must seed new rows with first_seen and avoid resetting prior first_seen, peak_day or total_mentions on retries.

I prepared that repair in /tmp/openpulse-azure-release-20260928, based on 686f489. A live-schema contract regression reproduced three failures before the repair, then all four passed. Together with cron execution tests, 28 tests passed. Typecheck passed. Broader validation is recorded separately when finished.

Following the successful automatic alert run, the same isolated candidate removes only the GitHub alert schedule and the Vercel alert cron, preserving manual dispatch and snapshot recovery. JSON and whitespace checks passed. The original worktree, staged display changes and document work remain untouched.

No commit, push, application deployment, schema mutation or retry reset has occurred. Snapshot recovery for the exhausted 28 September window requires a separately reviewed replay that preserves completed work; running the current-day route would not repair the prior day. Snapshot heartbeat bootstrap state remains unchanged.

## Final candidate validation

- Focused snapshot and execution tests: 28 passed.
- Full suite with local socket access and two workers: 90 files, 2,500 tests passed, exit 0. The first sandbox run was not accepted: local socket EPERM, a timeout and subprocess-log failures occurred.
- Typecheck: exit 0.
- Repository lint after correcting a test-only prefer-const error: exit 0, 87 warnings, zero errors.
- Production webpack build with network access: exit 0. The default Turbopack attempt rejected the checkout's external node_modules symlink; the sandbox webpack attempt failed. The successful build retained existing middleware deprecation and missing Redis build-environment warnings.
- Whitespace and alert schedule preservation checks passed.

Candidate paths: app/api/cron/daily-snapshots/route.ts, __tests__/snapshot-history-contract.test.ts, .github/workflows/pipeline-alerts.yml, vercel.json. This is prepared and locally verified, not released or live-repaired.

## Release and recovery update — 29 September, SAST

The preceding sections record the preparation boundary. Commit 2eceef1ea64b56ba1e00a2c4883fd304a00d5be5 was pushed at approximately 06:17 SAST after explicit push/deploy approval. Vercel deployment dpl_BxbhdD7GKfx2V2Hsp5cfLMYwHFvA reached READY with app.openpulse.co.za and the other production aliases attached to that exact commit. The five-file release also includes the RSS heartbeat template correction. The main checkout was fast-forwarded; unrelated staged changes and stash identities were preserved.

The minimal incremental Azure deployment rss-heartbeat-20260929 succeeded. Read-back confirmed the heartbeat counts RSS execution telemetry independently of workload success; the separate failure rule remains intact.

Snapshot invocation 41b5cc04-f0f8-4d20-b3be-7e93641f849d completed successfully at 06:21:27 SAST: 17 entities checked, 159 previously completed, zero failed or remaining. The current daily parent succeeded on its second ledger attempt. Snapshot heartbeat monitoring was then enabled. No ledger reset was needed. The previous day's exhausted failure remains recorded: all 18 affected snapshot rows exist, but only 13 affected entities have a narrative-history row. Do not rewrite that historical failure as success or fabricate missing historical observations.

A fetch-only probe using the real RSS parser passed 24/25 feeds. Stats SA returned an Incapsula HTML challenge at its RSS URL, reproducing XML_PARSE_FAILURE. The challenge was retained locally as diagnostic evidence; no bypass, source removal or false healthy classification was performed. Production feed coverage remains degraded until an authorized accessible source path is established.

The reviewed Windows IEC supplement manifest matched fd80bd9092e3a334599a3d62baa7058098b981e48853c5182db013c96f4de5e1 and all 53 entries verified. The 18 IEC tests passed, including all 440 chunk hashes and omission integrity. No canonical ingestion occurred.

The entity-matching candidate is held: a local probe demonstrated that input 'water' binds to a municipality solely through its keyword list. Topic keywords are not verified identity aliases. This candidate was not included in the release.

The document queue was empty. A reviewed Microsoft public sample invoice (one page, source SHA-256 c2ce1edcbb91cf8f6685f4749a5eedcb752795e5e8f0a126f13953a0f3974f69) passed local staging dry-run. Automatic approval review rejected the required persistent operator RBAC grants. No upload, enqueue or OCR occurred. The temporarily enabled worker was returned to DOCUMENT_WORKER_ENABLED=false and that value was verified by read-back. Operator staging access, live extraction verification, historical reconciliation and snapshot schedule retirement remain open.

## Approved document-worker activation — 29 September, 06:52 SAST

The founder explicitly approved the four scoped operator assignments after the earlier review rejection: Blob Data Contributor on canonical-originals, Blob Data Reader on canonical-derivatives and document-work, and Service Bus Data Sender on document-extraction. All four assignments succeeded; their resource IDs are retained in /tmp/openpulse-document-smoke-20260929/operator-roles.json. No account keys were used.

I enabled DOCUMENT_WORKER_ENABLED and synchronized function triggers. The existing staging CLI uploaded and queued exactly one reviewed public Microsoft sample page. Job d1bfeb85f83b32528a64b72ab343fdc49731442a2c40030f700e1a9c63cc54eb reached complete. Downloaded derivative SHA-256 a54f5e8b931aeab6a3f841d90b0d8b666cc94b49271926d331984bb45a7c75ab independently matched its bytes; its sourceSha256 matches the reviewed original, pages is [1], the result has one page, and content includes CONTOSO LTD. and INV-100. The queue reported zero active and zero dead-letter messages. Evidence is retained under /tmp/openpulse-document-smoke-20260929/.

The two-resource incremental monitoring deployment enabled alert-document-dead-letters and alert-document-extraction-failure; both read back enabled=true. The worker remains active. This verifies one end-to-end extraction, not failure-injection, arbitrary PDF quality or canonical retrieval. No IEC/manifesto ingestion, embeddings or canonical-register mutation occurred.

The earlier RBAC block is resolved by explicit approval and successful verification. Remaining close-out items are Stats SA RSS access, historical narrative-history reconciliation and retiring duplicate snapshot schedules. The separate matcher correction remained under review.

## GitHub retirement candidate — 12:09 SAST

The four remaining scheduled workflows (briefs, daily snapshots, scrapers, YouTube) now retain only manual dispatch in the local candidate. Vercel's duplicate snapshot timer is removed locally; other Vercel schedules are unchanged. YAML/JSON comparison verified all nine workflows remain manually dispatchable and no automatic GitHub schedule remains in the candidate. This is not live until release. The local GitHub API credential could not access Actions, so no server-side workflow disable was performed.

Scrapers and YouTube retain daily Vercel execution rather than the former four daily GitHub chains. Their independent daily classification and sentiment schedules remain, but post-ingestion chain frequency is not preserved. Moving those jobs to Azure requires route-contract and execution-guard inspection; they are not currently Azure-owned.

Fresh Azure telemetry verified alerts at 06:40:34 SAST (176 checked, zero failed/remaining) and document extraction at 06:49:51 SAST (one page). RSS remains 24/25. Historical snapshot reconciliation remains open.
