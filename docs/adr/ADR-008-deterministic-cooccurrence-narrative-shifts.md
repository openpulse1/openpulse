# ADR-008 — Use deterministic statistics for co-occurrence and narrative shift detection

## Status

Accepted.

## Context

Groq was still being called from `cooccurrence.ts` and `narrative-shift.ts` after the pipeline had already shifted toward AFINN and keyword processing.

That caused unnecessary token burn and 429 errors.

## Decision

Remove Groq from co-occurrence and narrative-shift detection.

Use deterministic calculations:

- entity-pair frequency for co-occurrence,
- rolling-window comparison for narrative shift detection,
- threshold-based shift detection.

## Alternatives considered

- Keep Groq for narrative interpretation.
- Move the same logic to Gemini.
- Delay cleanup until after UI work.

## Rationale

Co-occurrence and shift detection are statistical tasks before they are language tasks. The system can calculate the signal first, then use an LLM later for explanation or briefing if needed.

## Consequences

Positive:

- Reduced token burn.
- Fewer rate-limit failures.
- More predictable pipeline behaviour.
- Cleaner boundary between signal detection and narrative explanation.

Negative:

- Deterministic shifts need calibration.
- Statistical signal can be noisy without enough articles.
- LLM-generated interpretation still needs a controlled place later in the stack.
