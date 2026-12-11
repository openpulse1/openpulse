# ADR-001 — Use Next.js App Router for the application shell

## Status

Accepted.

## Context

OpenPulse needed a web application structure that could support a dashboard, authenticated routes, API routes, server-side data access, and future public-facing pages.

The project was not only a frontend. It needed ingestion endpoints, dashboard APIs, agent routes, knowledge-base APIs, and future SEO surfaces.

## Decision

Use Next.js App Router with TypeScript.

## Alternatives considered

Vite was considered indirectly through the WorldMonitor reference project. That route was rejected because it would have required a separate backend and would have carried assumptions from a different global monitoring system.

## Rationale

Next.js gave the project:

- file-based routing,
- API routes in the same codebase,
- server components,
- SSR options for future public sentiment pages,
- a deployment path that worked quickly on Vercel.

The decision favoured fast iteration and fewer moving parts during the MVP stage.

## Consequences

Positive:

- Frontend and API work can move together.
- Vercel deployment stays simple.
- The dashboard and ingestion endpoints live in one repo.

Negative:

- The application can accumulate too many responsibilities in one codebase.
- Public/private route boundaries must be handled carefully.
- Middleware mistakes can expose powerful API routes if not designed defensively.
