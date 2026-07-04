# OpenPulse — Project Intelligence

## What This Is
Real-time South African public sentiment intelligence terminal. Tracks what is being said about any SA entity (political parties first, JSE companies next) across news, social media, and video. Produces entity-level sentiment scores, trend detection, and issue-specific positioning data updated continuously.

## Stack
- Next.js 14 App Router, TypeScript, Tailwind CSS
- Supabase (PostgreSQL, Auth, Storage)
- Upstash Redis (AI call deduplication and caching)
- Groq (Llama 3.1 70B) as primary AI — free tier
- OpenRouter as first-class fallback (not afterthought)
- Recharts for data visualisation
- Vercel deployment

## Core Architectural Rules

### Entity-agnostic schema
A political party is an entity. A JSE company is an entity. A CEO is an entity. Never write party-specific logic. Always write entity logic with a type field.

### JSONB entity_mentions — critical
Every article and social post can mention multiple entities with opposing sentiment. entity_mentions is always JSONB array of objects:
```json
[{"entity_id": "uuid", "sentiment_score": 0.7, "confidence": 0.85}]
```
Never use a plain uuid array. Never store a single sentiment score per article.

### Model-agnostic AI service layer
All AI calls go through a single service function at `lib/ai/sentiment.ts`. The function accepts content and entity context, returns a standardised result object. Model selection is internal. Swapping Groq for Claude or OpenRouter requires one config change, zero caller changes.

### Redis deduplication
Before any AI processing, check Redis for url_hash. Cache hit = use result, skip API call. TTL 24 hours. Same article from multiple RSS sources = one LLM call total.

### OpenRouter is first-class
Never treat OpenRouter as an afterthought. Both Groq and OpenRouter paths must be fully implemented before any pipeline runs in production. Groq free tier limits have changed without notice historically.

### Two-stage classification
Stage 1: keyword classifier — instant, free, synchronous. Scans article against entity keyword arrays.
Stage 2: LLM classifier — async, Groq primary with OpenRouter fallback. Runs on keyword-tagged articles only.

### Bluesky filter layer
Jetstream firehose is global volume. SA political content is ~1-3% of it. Always filter before pipeline:
1. Keyword pre-filter — does post contain any entity keyword?
2. Geographic signal — author bio contains .za, South Africa, Mzansi, Joburg, Cape Town etc.
3. Language signal — English or SA languages
Only posts passing all three reach the LLM pipeline.

### YouTube transcript confidence
Auto-generated captions on SA political content degrade due to code-switching and accented English. Cap transcript-derived sentiment confidence at 0.4 maximum. Surface this in the UI.

## Database
Supabase project: https://ojmligvgxnliddutsxfu.supabase.co
Migrations live in: supabase/migrations/
Always run `npx supabase db push` after schema changes.

## Entity Types
- political_party
- company
- person
- industry

## Initial Tracked Entities
ANC, DA, EFF, MK Party, ActionSA, Patriotic Alliance, IFP, ATM, NFP, UDM

## File Structure Conventions
```
app/
  api/
    ingest/
      rss/route.ts        — RSS ingestion cron endpoint
      bluesky/route.ts    — Bluesky firehose handler
    sentiment/
      process/route.ts    — Async LLM processing job
lib/
  ai/
    sentiment.ts          — Model-agnostic AI service layer
    keyword-classifier.ts — Stage 1 classifier
  ingestion/
    rss.ts               — RSS feed parser
    bluesky.ts           — Bluesky firehose client
  redis/
    cache.ts             — Upstash Redis helpers
  supabase/
    client.ts            — Supabase client
    server.ts            — Supabase server client
types/
  entities.ts
  sentiment.ts
  ingestion.ts
```

## Build Phase Status
- [ ] Phase 1: Foundation (schema, env, project setup)
- [ ] Phase 2: RSS ingestion pipeline
- [ ] Phase 3: Keyword classification
- [ ] Phase 4: Groq sentiment processing with OpenRouter fallback
- [ ] Phase 5: Bluesky integration with SA filter layer
- [ ] Phase 6: Observe real data
- [ ] Phase 7: Dashboard UI
- [ ] Phase 8: YouTube integration
- [ ] Phase 9: Social expansion (Reddit, Twitter, TikTok)
- [ ] Phase 10: Advanced features (alerts, digest, narrative detector)

## Cost Constraints
MVP must run at R15-100/month. Do not add paid dependencies without flagging. Groq free tier is 14,400 requests/day — verify at console.groq.com before relying on it.

## Pending DB cleanup
Run against production when convenient (one-off SQL, no migration needed):
```sql
-- Remove duplicate Zululand Observer row (keep lowest id)
DELETE FROM sources WHERE name = 'Zululand Observer' AND id NOT IN (SELECT MIN(id) FROM sources WHERE name = 'Zululand Observer');
```

## Non-negotiables
- No party-specific logic anywhere
- No single sentiment score per article — always per-entity JSONB
- OpenRouter fallback always implemented alongside Groq
- Redis deduplication always runs before LLM calls
- Confidence scores always surfaced in UI, never hidden
- Province segmentation is Phase 11 — do not build it earlier

---

## Acceptance Criteria (Mandatory on Every Task)

Before considering any task complete:

1. Read every file you intend to modify before making changes.
2. Restrict changes to only the files required for this task.
3. Preserve existing functionality unless explicitly instructed otherwise.
4. Do not use @ts-ignore, @ts-expect-error, eslint-disable, or any unless explicitly instructed.
5. Run: npm run lint
6. Run: tsc --noEmit
7. If the task affects production code or the build system, also run: npm run build
8. If any command fails: identify root cause, fix, re-run, repeat until clean.
9. Do not state the task is complete unless every required command exits successfully.
10. Never assume the current implementation matches documentation. Read the actual code first.

Report at the end of every task:
- Files modified (with exact paths)
- Summary of changes
- Result of npm run lint
- Result of tsc --noEmit
- Result of npm run build (if executed)
- Any remaining warnings
- Any assumptions made

## Development Log Rule (Mandatory on Every Task)

Every completed task requires a devlog entry before the task is considered finished.

Location: docs/dev-logs/
Format: YYYY-MM-DD.md (one file per day, append if file exists)

Template:

# [Feature/Fix Name]

**Date:** YYYY-MM-DD
**Status:** ✅ Completed

## Summary
Concise explanation of what was implemented.

## Problem
What issue, limitation, or requirement prompted this work?

## Implementation
What changed. Key architectural decisions. Key files modified.

## Validation
- npm run lint ✅
- tsc --noEmit ✅
- npm run build ✅ (if executed)

## Files Changed
- path/to/file.ts

## Notes
Assumptions, remaining debt, known limitations.

## Git Commit Suggestion
feat(scope): description

## Next Recommended Task
Single highest-priority next task.

Do not skip this. The task is not complete until the devlog is written and committed.

## Development Standards

Every engineering task follows this process:
1. Read the existing implementation before making any changes.
2. Restrict changes to only files required for the task.
3. Run: npm run lint
4. Run: tsc --noEmit
5. Run: npm run build (if production code was affected)
6. Fix all errors before considering the task complete.
7. Update docs/dev-logs/YYYY-MM-DD.md before closing the task.

## OpenPulse Project Rules

- Always provide exact file paths.
- Explicitly list files that must NOT be modified.
- Keep each prompt focused on one concern.
- Read the existing implementation before editing.
- Do not refactor unrelated code.
- Preserve the existing architecture unless explicitly instructed.

---
