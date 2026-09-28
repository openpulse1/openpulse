# Seven-service rollout

This package prepares seven service groups. Resource creation and startup-program
recognition are separate from verified operational use.

| Service | Product workload | Baseline / candidate |
| --- | --- | --- |
| Foundry | Answers, briefs and keyword extraction | Existing |
| Functions | RSS, narrative, alert and snapshot scheduling; document worker | RSS existing; additions opt-in |
| Storage | Scheduler state; retained original documents, provenance and derivatives | Account existing; private containers prepared |
| Key Vault | Scheduler credentials | Existing; retain references |
| Azure Monitor | Logs, failures and successful-job heartbeats | Existing; route-specific rules prepared |
| Service Bus | Reviewed document jobs, duplicate detection and dead letters | Standard namespace prepared |
| Document Intelligence | Selected scanned PDF pages | S0 resource prepared in South Africa North |

Application Insights and Log Analytics belong to the monitoring group in this
inventory. Multiple model deployments are not counted as separate services.
Actual grant eligibility must be checked in the startup portal; this inventory
does not establish seven qualifying sustained workloads.

## Execution changes

Narrative, alerts and snapshots reuse the existing database execution ledger.
They paginate active entities, process at most four concurrently, and retain
successful per-entity completion through a failed request. Requests stop admitting
work before 220 seconds; database work is bounded to 240 seconds and completion
bookkeeping to 280, within the 300-second route limit. Failed or unfinished work
returns a failure status with explicit counts. The narrative article window is
loaded once per run, preserving the existing latest-500-article selection.
Snapshots paginate the day's article set once instead of rereading it per entity.

The sentiment route participates in narrative ownership. Alert evaluation from
both entry points uses one durable attempt per rule per two-hour window. A failed
or uncertain delivery is visible and requires review; it is not automatically
sent again. This deliberately favours avoiding duplicate notifications over
automatic delivery retries. Successful earlier entities are skipped on resumption.
The ledger is not a transactional outbox and does not promise exactly-once effects.
All callers still require their existing machine authentication.

New response summaries expose entities_total, entities_checked,
entities_previously_completed, entities_failed, entities_remaining, work_items,
health and duration_ms. Counts describe this invocation; previously completed
entities are reported separately. Snapshot responses also retain date and retention.
The previous rolling five-minute resolved-shift count was removed because it was
not attributable to the current execution.

## Infrastructure and release sequence

1. Validate `infrastructure/document-foundation.json` and `job-monitoring.json`
   with `az deployment group validate`. Use incremental deployment only.
2. Release the reviewed application and scheduler revision through the normal
   repository process. New timer and document-worker flags default to false.
3. Deploy the foundation template. It adds a Standard Service Bus namespace,
   one queue, a Document Intelligence S0 account, three private containers and
   resource-scoped worker roles. It does not replace the storage account or
   existing Function App settings. Standard Service Bus has a standing base
   charge; OCR and storage are metered. No fixed monthly spend cap is claimed.
4. Deploy monitoring before activating any additional timer. Existing RSS rules
   become RSS-only. New narrative, alert and snapshot rules default to disabled;
   enable each rule pair with the corresponding timer. Heartbeats count success
   and already-completed windows, not a merely held lease. Snapshot heartbeat
   uses a 26-hour lookback. Existing action-group recipients are preserved.
5. Configure the nonsecret document endpoints from the template outputs and
   `DocumentServiceBus__fullyQualifiedNamespace`. Retain Key Vault cron-secret
   references. The worker uses managed identity; no account keys are introduced.
6. Activate one timer, verify its actual output freshness, failure telemetry and
   completion ledger, then remove its GitHub automatic schedule and matching
   Vercel entry in the next reviewed release. Keep workflow_dispatch. Until
   verification succeeds, existing schedules remain authoritative fallbacks.
7. Enable the document worker only with an approved bounded batch. Inspect dead
   letters and extraction results; document extraction never promotes content
   into the knowledge store automatically.

Settings: NARRATIVE_TIMER_ENABLED, ALERTS_TIMER_ENABLED,
SNAPSHOTS_TIMER_ENABLED and DOCUMENT_WORKER_ENABLED must equal `true` to register
those functions. The existing rssCanary setting and timer are unchanged.
Rollback: set the affected opt-in flag to false, restore the former scheduler
if it was removed, and retain the ledger and stored evidence. Do not delete queue
state or original documents as part of rollback.

## Document admission

Use a separate, reviewed manifest; do not edit acquisition packets in place:

```json
{
  "reviewed": true,
  "documents": [{
    "file": "original.pdf",
    "title": "Official document title",
    "sourceUrl": "https://official.example/document.pdf",
    "retrievedAt": "2026-09-27T12:00:00Z",
    "sha256": "<actual SHA-256>",
    "pages": [1, 2]
  }]
}
```

Paths resolve relative to this manifest. After building the scheduler package:

```bash
node azure/scheduler/dist/src/cli/stage-documents.js /path/to/reviewed.json
```

Default is a local dry run: validate every original, provenance and page selection
before any writes. `--apply` retains originals and append-only provenance;
`--apply --enqueue` also admits selected OCR pages. Omit pages for a digital PDF
that already has usable extracted text. Maximum: 100 documents per batch, 20 MiB
per original, 20 selected pages per job and 100 OCR pages per batch. These are
admission limits, not a monthly spending cap. The operator needs Blob Data
Contributor on the original container and Service Bus Data Sender on the queue;
the worker is not granted those admission permissions by this template.

Originals are addressed by SHA-256, verified on collision and never overwritten
by the uploader. Provenance retains title, source URL, retrieval time, original
filename, format, byte size and hash. Different provenance records for the same
bytes are retained separately. OCR derivatives retain the original hash, exact
selected pages, service result and their own hash. Selected-page OCR is not a
complete-document extraction. Keep existing acquisition metadata and local text
with the document review packet; the uploader does not replace that register.

Queue retries poll the same recorded operation. A lost submission acknowledgement
leaves `submitting` state and requires manual reconciliation; deleting that state
and retrying can incur duplicate charges. Failed jobs reach the queue's dead-letter
subqueue after three deliveries. Results require review before the existing
canonical ingestion command consumes them. Embedding configuration is unchanged.

## Current validation boundary

Local tests and template validation do not demonstrate production execution.
Do not report the additions as deployed, the old schedules as retired, or seven
services as qualifying for credits until those checks have actually occurred.
