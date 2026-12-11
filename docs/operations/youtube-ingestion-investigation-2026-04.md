# Operational Investigation — YouTube Ingestion, April 2026

## Context

YouTube is one of the key sources for OpenPulse because South African political content often appears in long-form video, interviews, Parliament clips, and political commentary before it is fully reflected in written articles.

The ingestion path uses curated channels rather than broad YouTube search.

## Findings

### Fetch size was too low

The pipeline was fetching too few videos per channel.

Impact:

- fewer videos available per run,
- older or already-ingested videos dominated results,
- fresh content was easier to miss.

Correction:

Increase the fetch limit for each curated channel.

### SA gate was applied too broadly

The SA relevance gate was useful for untrusted or broad sources, but it was being applied to manually curated channels.

Impact:

- videos from known SA political channels could be blocked if the title was indirect,
- Parliament sessions, interviews, or commentary with oblique titles could be filtered out,
- the curated-source assumption was being contradicted by a generic filter.

Correction:

If a channel is in the curated registry, skip the SA gate.

## Operational lesson

Source type matters.

A global firehose needs aggressive filtering. A manually curated source needs trust boundaries, deduplication, and logging, not the same generic relevance gate.

## Logging requirement

YouTube ingestion should log:

- channel name,
- videos fetched,
- videos gated,
- videos skipped as duplicates,
- videos saved,
- errors per channel.

Without that logging, the system cannot distinguish between:

- no new content,
- broken API call,
- over-aggressive filter,
- deduplication working correctly,
- quota failure.
