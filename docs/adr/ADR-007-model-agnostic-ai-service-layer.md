# ADR-007 — Route AI calls through a model-agnostic service layer

## Status

Accepted.

## Context

OpenPulse uses multiple AI providers and may change providers over time. Provider lock-in at the call-site level would make the codebase brittle.

The project also needs different models for different workloads: pipeline work, agent reasoning, knowledge-base retrieval, summaries, and future multimodal tasks.

## Decision

All AI calls should go through a service layer rather than being scattered through route handlers and feature files.

The model-specific implementation can change, but callers should use a stable internal interface.

## Rationale

Provider routing is an infrastructure concern. It should be visible and testable in one place.

This also supports cost control. If one model becomes too expensive, unreliable, or unsuitable, OpenPulse should be able to change routing without rewriting product features.

## Consequences

Positive:

- Easier provider switching.
- Cleaner fallback handling.
- Better cost control.
- Better observability around AI usage.

Negative:

- The service layer needs discipline.
- Direct SDK calls in feature code create drift and must be removed.
- Logging must be consistent enough to debug provider failures.
