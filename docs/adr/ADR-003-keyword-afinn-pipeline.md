# ADR-003 — Replace pipeline LLM usage with keyword classification and AFINN sentiment

## Status

Accepted.

## Context

The first pipeline design used LLM calls for article classification and sentiment scoring. That design was too expensive and too slow for the amount of content OpenPulse was ingesting.

The practical issue appeared in Groq usage: token burn came from pipeline work, not only from the agent.

The core mistake was using reasoning models for work that was mostly signal processing.

## Decision

Use a lightweight pipeline for most article processing:

1. hard political filter,
2. keyword-based entity/category classification,
3. AFINN sentiment with SA political domain words,
4. LLM escalation only for low-confidence or ambiguous items.

LLMs are reserved for reasoning tasks: the agent, briefs, summaries, narrative interpretation, and low-confidence classification.

## Alternatives considered

- Continue using Groq for the full pipeline.
- Move all pipeline work to Gemini.
- Use OpenRouter for all classification.
- Delay optimization until after launch.

## Rationale

Sentiment polarity and keyword classification do not need expensive reasoning for every article.

The system needed throughput, reliability, and cost control before it needed marginal accuracy gains. AFINN produced useful signal quickly and cheaply, and the keyword layer matched the practical shape of SA political content.

## Consequences

Positive:

- Large cost reduction.
- Higher throughput.
- Fewer rate-limit failures.
- Pipeline can process historical backfill faster.

Negative:

- Ambiguous articles may be under-classified.
- Per-entity scoring still needs careful implementation.
- The keyword list becomes an operational asset that must be maintained.
