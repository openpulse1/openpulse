# AI Pipeline Architecture

The OpenPulse pipeline is deliberately split into two kinds of work:

1. signal processing,
2. reasoning.

Signal processing should be cheap, fast, repeatable, and observable. Reasoning should be reserved for tasks where language understanding and synthesis matter.

## Pipeline principle

Do not use LLMs for work that can be handled reliably by deterministic code.

This decision came after early token burn and rate-limit failures. The system originally used LLMs too broadly. That made the pipeline expensive and fragile.

## Current high-volume path

For most articles:

1. ingest article,
2. deduplicate by URL hash,
3. run hard political relevance filter,
4. match entity keywords,
5. classify by keyword rules,
6. score sentiment with AFINN and SA political domain words,
7. store results,
8. update downstream snapshots and dashboard views.

## LLM escalation path

LLMs are used only where they are worth the cost:

- low-confidence classification,
- agent answers,
- morning briefs,
- narrative summaries,
- knowledge-grounded analysis,
- future higher-level intelligence synthesis.

## Model roles

### AFINN and keyword rules

Used for high-volume classification and sentiment scoring.

Reason: cheap, fast, no API dependency, good enough for large parts of news-style political text.

### Gemini

Used as the primary reasoning model for the agent and brief generation.

Reason: large context window and better fit for conversational analyst workflows.

### Groq

Reserved for fallback or narrow usage. It should not sit in the high-volume ingestion path.

### OpenRouter

Used as an optional fallback or low-cost escalation path.

### OpenAI embeddings

Used for knowledge-base vector search.

## Operational lesson

The main mistake in the first design was treating every article as if it needed reasoning.

Most articles do not.

The correct pattern is:

detect first, reason later.
