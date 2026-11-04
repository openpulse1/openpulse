---
name: openpulse-party-statements
description: Implement or audit OpenPulse Phase 3.6 statement ingestion, dedicated storage, explicit positioning retrieval and Elections display. Use when party-owned sources risk mixing with third-party reporting, sentiment or narratives.
---

# Party Statements

Read docs/roadmap-reference.md section 3.6 and current schema/consumers. Keep
party_statements and party_feed_sources separate from ordinary articles and document
chunks. Verify historical RSS/Firecrawl availability; discovery is not paid-call approval.

- Retain party/entity, title, body, URL, publication/ingestion times, method, content
  hash and URL uniqueness. Preserve provenance and truncation.
- Keep retries and content updates idempotent using current schema conventions;
  test URL variants, malformed feeds and partial text offline.
- Never enter sentiment-score computation or narrative-shift detection. Test actual
  consumer exclusions, not just an insert-path type name.
- Primary surface: Elections, chronological sourced plain rows grouped by party.
  Do not add to sentiment-based Dashboard, Entities or Narratives surfaces.
- Dedicated retrieval only for explicit party-position/statement questions, not
  ambient publicity context for general questions.
- Attribute claims: authority proves what the party said, not truth. Latest known
  by party/topic is not semantic supersession.

Test explicit/non-explicit questions, duplicates, attribution, consumer exclusion
and access boundaries through real callers. Do not bundle redesign or third-party
sentiment changes. Use openpulse-data-pipeline and openpulse-cron-admin-security for
job mechanics; openpulse-ui-refresh for authorized visuals. Run AGENTS.md checks/build
for production edits. Migrations, schedules and live paid calls need applicable
authority; planned schema is not evidence of deployed tables.
