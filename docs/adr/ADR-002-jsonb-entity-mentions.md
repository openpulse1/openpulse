# ADR-002 — Store `entity_mentions` as JSONB objects

## Status

Accepted.

## Context

South African political articles often mention several entities in the same story. A single article can contain positive sentiment toward one entity and negative sentiment toward another.

Example: an ANC win can be framed as a DA loss. One article, two entities, opposite sentiment.

A plain list of entity IDs would lose the per-entity signal.

## Decision

Store `entity_mentions` as a JSONB array of objects.

Example:

```json
[
  {
    "entity_id": "uuid",
    "sentiment_score": 0.7,
    "confidence": 0.85
  }
]
```

## Alternatives considered

- A single article-level sentiment score.
- A UUID array of mentioned entities.
- Party-specific tables.

## Rationale

The system must remain entity-agnostic. Political parties are only the first domain. The schema must also support people, companies, industries, municipalities, commissions, and future non-political entities.

Per-entity sentiment belongs next to the mention because that is where the analytical meaning sits.

## Consequences

Positive:

- Keeps the product entity-agnostic.
- Supports multiple entities per article.
- Supports per-entity sentiment and confidence.
- Avoids rebuilding the schema when OpenPulse expands beyond parties.

Negative:

- JSONB queries are easier to get wrong.
- PostgREST filters must be written carefully.
- Application code must not assign the same sentiment score to every entity in an article.
