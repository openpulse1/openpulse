# Spatial Intelligence Roadmap

OpenPulse now treats geography as a first-class intelligence layer.

This changed the product direction. The map is not a visual add-on. The geographic layer should become part of how OpenPulse understands political signal.

## Why this matters

South African political signal is local.

Service delivery failure, protests, coalition instability, municipal dysfunction, candidate disputes, turnout decline, xenophobia, and unrest often appear first as local signals before they become national narratives.

A national dashboard alone loses that structure.

## Long-term geographic objects

OpenPulse should eventually model:

- provinces,
- districts,
- municipalities,
- wards,
- voting districts,
- voting stations,
- political events,
- article-to-location references,
- entity-to-location references,
- event-to-location references.

## IEC GIS implication

The IEC GIS API discovery changed the roadmap because it showed that the underlying spatial backbone already exists in public infrastructure.

Relevant endpoint categories include:

- ward lookup,
- municipality lookup,
- voting district lookup,
- reverse coordinate lookup,
- historical election-year geography,
- geometry-returning endpoints.

The platform should use this carefully and in line with IEC terms.

## Product implication

The future value is not a map.

The value is being able to answer questions like:

- Where is a narrative spreading?
- Which municipalities are becoming politically unstable?
- Which wards show repeated governance pressure?
- Where does media attention diverge from electoral risk?
- Where does protest activity overlap with sentiment decline?
- Where does an entity's support appear to be weakening?

## Build order

1. Audit current data for location signals.
2. Create canonical geographic tables.
3. Normalize article/event location references.
4. Ingest or reference IEC geographic structures.
5. Build political event normalization.
6. Add province-level views.
7. Move toward ward and municipality intelligence.
8. Add visual surfaces only after the data model is stable.

## Constraint

Do not build map polish before building the intelligence layer.

A beautiful map without normalized political geography is only decoration.
