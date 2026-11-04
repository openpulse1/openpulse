---
name: openpulse-p0-security
description: Audit or fix OpenPulse authentication, tenant isolation, membership and role enforcement, client_id spoofing, database row access, browser secrets, cloud credentials and POPIA handling. Pair with openpulse-cron-admin-security for jobs; preserve read-only scope when requested.
---

# Authentication, Tenant and Data Security

Trace route → identity → membership → query → side effects. A helper or migration file
does not prove every caller or live policy is safe. Read-only audits produce findings,
not silent fixes.

## Application
- Identity and tenant are resolved on the server (`getCurrentClientOrThrow`, Clerk).
  Browser-supplied IDs, documents, sessions and organisation selectors need ownership
  checks. Fail closed on auth errors, missing membership, pending/inactive status and
  insufficient role; keep intentional response contracts (including concealment).
- Deny before retrieval, generation or writes. Never add shared fallback tenants or widen
  service-key queries to recover from a missing identity.
- Check returned content as well as row access: history, chunks, exports and logs.

## Platform boundaries (Azure)
- The backend reaches the database through the Data API, usually with a service-role
  client: service-role access is not tenant isolation, so server-derived tenant and
  ownership checks must constrain every privileged query. Anonymous reads of protected
  tables must stay refused.
- Backup and restore use direct Postgres connections: the backup identity has BYPASSRLS
  and `pg_read_all_data` for complete snapshots. Verify the exact identity and grant before
  changing either. Private endpoint and the single workstation firewall rule are recorded
  invariants to re-check, not permanent guarantees.
- The service key never reaches the browser or any `NEXT_PUBLIC_*` variable; `NEXT_PUBLIC_*`
  values are inlined into bundles at build time.
- Managed identities (backend, backup jobs) get the narrowest role: per-secret Key Vault
  access, AcrPull only, Blob container scope. AWS users are scoped per purpose
  (backup writer write-only to `azure-nightly/`, reader read-only, rerank-only for Bedrock).
- `.env.local` holds no production keys, but older loaders still read it for unset
  values: inject and validate their environment explicitly; scripts fetch secrets at run time.
- Never print secrets; compare by sha256. Never pass a secret as a visible command-line
  argument.

## POPIA
- Minimum necessary personal data, for a stated purpose.
- No identity numbers (masked or full) in application records, chunks, release or
  enrichment files, logs or outputs; remove at extraction and check without printing
  matches. Original private source documents and locked archives keep their own access and
  retention rules; this does not authorise altering them.
- Private individuals only in their public role; public figures in their public capacity.
- Customer emails under the approved purpose, consent and retention policy; do not invent a
  legal basis here. Correction and takedown requests go through the process that exists
  today; the Phase 3.7 correction automation is planned, not yet operational.

## Testing and reporting
Test valid access, wrong tenant, missing rows and auth exceptions with side-effect spies
proving denied requests do nothing privileged. Report severity, file/line, preconditions,
actual path and limits; separate static review from verified production behaviour. Live
permission changes and destructive tests need explicit approval.
