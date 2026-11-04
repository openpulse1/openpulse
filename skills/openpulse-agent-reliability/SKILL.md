---
name: openpulse-agent-reliability
description: Diagnose and fix OpenPulse PULSE grounding, retrieval, context budgets, provider failures, streaming, conversation history, document follow-ups, morning briefs and query logging. Use for runtime reliability; use openpulse-evidence-evaluation for experiment validity and acceptance planning.
---

# PULSE Reliability

Read AGENTS.md and the current route, context builder, final request assembly and
provider adapter. Discover models and fallback behavior from code; historical
model names and prices are not current configuration.

1. Trace auth -> server-derived tenant -> retrieval -> selection -> rendered
   passages -> complete provider request -> stream -> persistence.
2. Reproduce offline through the real route with a mocked provider. Include stored
   and browser history, not only instruction-string assertions.
3. Repair the narrow cause. Inspect later appended instructions for conflicts:
   reporting must not acquire mandatory analysis or actionable insights. Permit
   honest insufficient-evidence answers and attribute source claims.
4. Test negative paths; remove each repair in an isolated copy to establish that
   its regression test detects it. Never mutate shared work for a mutation test.

## Evidence and History

- Facts require delivered supporting passages. Undelivered titles and title-bearing
  URLs are not evidence; source-list requests may expose metadata as metadata only.
- Mark feed-cut text; never complete a teaser from a headline. Derived watchlist,
  proxy and narrative annotations must not become primary evidence.
- History resolves references but is not a factual source. Missing current support
  means unverified now, not proof an earlier answer was false. Correct only errors
  established by evidence when relevant to the request.
- Preserve the current question and its evidence before optional history. Compare
  rendered IDs, contents and provenance against the question-only request. Use the
  route's real allowance, boundary sweeps and over-limit refusal checks.
- Cover document follow-ups without breaking document-only or tenant boundaries.
  Test morning-brief assembly separately; chat coverage does not prove brief safety.
- Test split UTF-8/SSE chunks, final events, fallback/error states, persistence
  failure, history order and single query-log emission.
- Auth failures precede retrieval and paid calls. Never accept client_id as
  authority. Preserve streaming and intentional access-response contracts.

Run focused and relevant root regressions, lint and typecheck; build when production
code changes as AGENTS.md requires. Continue routine authorized fixes without new
approval requests. Separate request-contract results from generated answer quality.
Do not send paid requests or deploy without applicable authorization.
