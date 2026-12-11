# ADR-006 — Use Vercel and Supabase for the MVP phase

## Status

Accepted for MVP. To be revisited during the GCP migration phase.

## Context

The first priority was to get OpenPulse working quickly with real ingestion, real dashboard surfaces, real authentication, and real AI calls.

The system needed speed of iteration more than infrastructure purity.

## Decision

Use Vercel for application hosting and Supabase for PostgreSQL, storage, RLS support, pgvector, and rapid backend iteration.

## Alternatives considered

- Start directly on GCP.
- Start directly on Azure.
- Build a separate backend service from the beginning.
- Self-host infrastructure.

## Rationale

Vercel and Supabase reduced setup time and allowed the product to reach operational proof faster.

This mattered because the hardest early risk was not infrastructure scale. The hardest early risk was whether the product could ingest enough relevant SA political signal and turn it into useful intelligence.

## Consequences

Positive:

- Fast iteration.
- Low cost during MVP.
- PostgreSQL and pgvector available early.
- Deployment was simple enough to keep focus on the product.

Negative:

- Cron reliability and scheduling need workarounds.
- Service-role usage can bypass RLS if not contained.
- Long-term platform control is limited.
- A later GCP migration will need deliberate planning.
