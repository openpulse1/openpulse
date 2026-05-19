# ADR-005 — Treat geography as a first-class intelligence layer

## Status

Accepted.

## Context

OpenPulse started as a political sentiment and monitoring system. The roadmap changed after the IEC GIS API discovery.

The important realization was that geography should not be treated as a frontend map feature. It should be part of the intelligence engine.

## Decision

Treat geography as a first-class layer in the OpenPulse architecture.

The system should eventually understand:

- provinces,
- districts,
- municipalities,
- wards,
- voting districts,
- voting stations,
- geographic political events,
- regional sentiment shifts,
- geographic narrative spread.

## Alternatives considered

- Defer mapping until after the dashboard is polished.
- Keep the map as a simple visual layer.
- Use only national-level sentiment during the MVP period.

## Rationale

South African politics is spatial. Municipal failure, protest activity, service delivery issues, voting behaviour, coalition instability, and local narratives all have geographic shape.

The map is not the product. The intelligence behind the map is the product.

## Consequences

Positive:

- Pushes OpenPulse toward political intelligence infrastructure, not only monitoring.
- Creates future differentiation against generic media-monitoring tools.
- Supports ward, municipal, and electoral intelligence.

Negative:

- Requires more complex data modelling.
- Requires careful IEC compliance handling.
- Adds ingestion and normalization work before the visual layer becomes valuable.
