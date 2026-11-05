# GCP Migration Notes

This file is the starting point for the future OpenPulse migration from the current MVP stack toward Google Cloud.

The purpose of the migration is not to move infrastructure for its own sake. The purpose is to reinforce production engineering depth and make the system more controllable as the platform matures.

## Current MVP posture

Current platform:

- Vercel application deployment,
- Supabase PostgreSQL,
- Supabase Storage,
- pgvector,
- Clerk authentication,
- Upstash Redis,
- scheduled ingestion routes,
- model provider APIs.

This was the correct MVP posture because it allowed the product to move quickly.

## Migration motivation

A GCP migration becomes useful when OpenPulse needs:

- more reliable scheduling,
- better queueing,
- better logging and monitoring,
- stronger IAM boundaries,
- clearer service separation,
- better event-driven ingestion,
- stronger infrastructure-as-code practice,
- platform-level security controls.

## Candidate GCP services

Potential target services:

- Cloud Run for API workers and ingestion jobs,
- Cloud Scheduler for scheduled triggers,
- Pub/Sub for ingestion queues,
- Cloud SQL or managed Postgres decision point,
- Cloud Storage for document storage,
- Secret Manager for secrets,
- Cloud Logging and Monitoring,
- Cloud Armor for edge protection,
- Artifact Registry for container images,
- Workload Identity / service accounts for least privilege.

## Terraform role

Terraform should be used to define:

- environments,
- IAM,
- service accounts,
- networks,
- secrets references,
- Cloud Run services,
- schedulers,
- Pub/Sub topics,
- storage buckets,
- monitoring resources.

The goal is reproducible infrastructure, not a one-off migration.

## Migration rule

Do not migrate everything at once.

Move one operational boundary at a time:

1. document the current component,
2. define its replacement,
3. migrate in isolation,
4. verify logs and failure behaviour,
5. update docs,
6. then move the next component.
