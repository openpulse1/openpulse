# Model Stack and Provider Decisions

This file tracks how OpenPulse uses model providers and why.

## Current principle

Do not use one model for everything.

OpenPulse has different workloads:

- high-volume signal processing,
- agent reasoning,
- document retrieval,
- summarisation,
- fallback handling,
- future multimodal analysis.

Each workload needs a different cost and reliability profile.

## Canonical roles

### AFINN and keyword rules

Used for most article classification and sentiment scoring.

Reason: the high-volume pipeline needs speed, low cost, and predictable behaviour.

### Gemini 2.5 Flash

Used as the primary agent model.

Reason: agent work needs context and synthesis. Gemini's larger context window makes it a better fit for analyst-style interaction and knowledge-base grounding.

### Groq

Used only as fallback or narrowly scoped model support.

Reason: Groq was previously burned by pipeline calls. It should not be used for high-volume deterministic work.

### OpenRouter

Used as a fallback and low-cost escalation path.

Reason: it gives flexibility when low-confidence items need a cheap second pass.

### OpenAI embeddings

Used for knowledge-base embeddings.

Reason: stable embedding path for pgvector-backed retrieval.

## Operational lessons

The early system spent model tokens on the wrong work.

The strongest correction was moving article processing away from LLM calls and reserving model reasoning for where it improves the product.

The model stack should be judged on:

- cost,
- latency,
- reliability,
- context length,
- output quality,
- failure behaviour,
- ease of fallback,
- security implications.

## Rule

Every new model integration must have a role.

If the role is unclear, do not add the model.
