# OpenPulse System Overview

OpenPulse is a South African political intelligence system. It ingests public political signals, normalizes them around entities, scores sentiment and narrative movement, and exposes the result through dashboards, alerts, briefs, and an AI agent.

The product has moved beyond a news dashboard. The direction is political intelligence infrastructure: ingestion, entity modelling, sentiment, narrative tracking, geographic context, knowledge-base grounding, and operational security.

## Current stack

- Next.js App Router
- TypeScript
- Clerk authentication
- Supabase PostgreSQL
- Supabase Storage
- pgvector for knowledge-base search
- Vercel hosting
- Upstash Redis
- Gemini for agent reasoning
- AFINN/keyword pipeline for high-volume signal processing
- OpenAI embeddings
- Groq/OpenRouter as fallback or specialized paths

## Main system layers

### 1. Signal ingestion

Current and planned sources include:

- RSS feeds from South African news publishers,
- YouTube Data API for curated political channels,
- Bluesky public posts,
- future Twitter/X ingestion,
- future Reddit and other social sources,
- IEC and public government datasets,
- uploaded knowledge-base documents.

### 2. Entity layer

The system is entity-first, not party-first.

Entities can be political parties, people, companies, public bodies, movements, industries, and future geographic or institutional actors.

This avoids rebuilding the platform when the product expands beyond political-party monitoring.

### 3. Classification and sentiment layer

The pipeline uses cheap deterministic processing first:

- hard SA political filter,
- keyword-based entity matching,
- keyword classification,
- AFINN sentiment,
- confidence thresholds,
- LLM escalation only where needed.

This keeps the pipeline fast and affordable.

### 4. AI reasoning layer

The agent uses Gemini as the primary reasoning model. It should answer with context from recent articles, entity history, knowledge-base chunks, watchlist state, narrative history, and client preferences.

The agent is not the ingestion pipeline. It is the analyst interface.

### 5. Knowledge-base layer

OpenPulse has a document ingestion path for legislation, manifestos, public reports, IEC documents, governance material, and other long-form sources.

The purpose is to give the agent historical and legal context instead of making it rely only on recent articles.

### 6. Spatial intelligence layer

The roadmap now treats geography as infrastructure.

Future geographic intelligence should support provinces, municipalities, wards, voting districts, voting stations, political events, regional sentiment movement, and narrative spread.

## System principle

Do not make the dashboard the product.

The dashboard is only the interface. The product is the intelligence system behind it.
