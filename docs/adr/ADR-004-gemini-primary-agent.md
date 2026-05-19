# ADR-004 — Use Gemini as the primary agent model

## Status

Accepted.

## Context

The agent is not the same workload as the ingestion pipeline.

Pipeline work needs cheap, repeatable signal processing. The agent needs long context, useful reasoning, and enough responsiveness to support analyst-style questions.

Groq was initially treated as a major model provider, but rate limits and unintended pipeline calls made it unsuitable as the primary operational path.

## Decision

Use Gemini 2.5 Flash as the primary agent model.

Keep Groq as a fallback. Keep OpenRouter as a final fallback path where appropriate.

## Alternatives considered

- Groq as primary model for the agent.
- OpenRouter as primary model.
- One model for both pipeline and agent work.

## Rationale

Gemini offered a large context window and a better fit for conversational agent work. It could take more history, knowledge-base context, and analyst instructions per call.

The decision separated model roles:

- AFINN/keyword logic for pipeline work,
- Gemini for agent reasoning,
- Groq/OpenRouter as fallback paths.

## Consequences

Positive:

- Better agent context handling.
- Cleaner separation between signal processing and reasoning.
- More space for knowledge-base context.

Negative:

- Gemini outages still affect the agent.
- Billing and quota behaviour must be monitored.
- Fallback handling must be tested and logged clearly.
