# Evidence and conversation acceptance

This standalone, dependency-free scorer grades recorded request traces. It makes
no network request, reads no environment file, and never activates a provider or
changes the library. Passing a title lookup or receiving HTTP 200 is insufficient.

The v1 pack contains 84 diagnostic cases and 108 scheduled requests when every
conversation turn and repetition is counted. It carries the 60 observed deployed
cases, including the 27 reviewed 2026 manifesto questions, coverage of all 34
stored documents, and new conversation, correction, enumeration, legal grounding,
style and isolation checks. Previously observed failures are regression evidence,
not a blind quality benchmark.

## Frozen sources and incomplete provenance

All 34 retained local files have been hashed. Twenty-one match reviewed ingestion
bindings; the remaining thirteen are explicitly labelled local-file captures that
have not been reconciled with ingestion. The retained passage fixture supplies
chunk hashes for sixteen sources and selected indices, not every stored chunk.
An excerpt hash is never substituted for the original full-chunk hash.

The pack deliberately records these gaps. Missing bindings produce `unknown`,
which cannot clear the release gate. Complete the relevant source and chunk
bindings from retained public evidence before generation, publish a new immutable
pack version, and preserve v1. Do not revise bindings or expected answers after
observing a run to convert a failure into a pass.

## Commands

From the repository root:

```sh
npm run check --prefix tools/pulse-acceptance
npm test --prefix tools/pulse-acceptance
node tools/pulse-acceptance/test/harness.test.mjs
node tools/pulse-acceptance/cli.mjs freeze tools/pulse-acceptance/pack.v1.json
node tools/pulse-acceptance/cli.mjs score PACK CAPTURES REVIEWS NEW_REPORT
```

`freeze` prints the canonical pack fingerprint. Save it before any new provider
output. `score` accepts three JSON files: the frozen pack, an array of captures,
and an array of independent reviews. It creates a new private report with
exclusive placement and refuses to overwrite an existing result. Non-passing
release gates return exit 1. Use a fresh private directory for every execution;
no cache deletion or production cleanup is necessary.
Keep one capture mode per report; mixed synthetic, candidate and deployed runs
are refused so their latency and outcomes cannot be pooled.

## Capture adapter contract

Use the real chat route for candidate checks and the signed-in frontend route for
deployed checks. Keep the exact questions and repetition identifiers. Do not use
the old chunk-count smoke test as answer acceptance. The adapter must collect:

- `mode`: `synthetic`, `candidate-live-data`, or `deployed`;
- `pack_sha256`, unique `capture_id`, `case_id`, `repetition`, exact `messages`;
- HTTP status, Azure runtime proof, decoded SSE frames, complete answer text;
- provider model, whether generation was actually called or mocked, request/usage
  receipts, latency, and gross cost when it is independently available;
- actual retrieved chunks and the passages actually delivered to generation;
- source title, kind, source-file hash, chunk index, full chunk text and its hash;
- exact `final_input` and `rendered_text`, including qualifications and omissions;
- release identifiers and verified frontend/backend correlation for deployed mode;
- session continuity and independently read-back persisted history for every turn;
- tenant-isolation evidence for security cases, never a caller-supplied tenant.

For a rendered excerpt comprising multiple disjoint source spans, add
`rendered_spans` with `source_start`, `source_end`, `rendered_start`, and
`rendered_end` coordinates. All spans must match the frozen chunk. Gaps may contain
only whitespace and the renderer's explicit ellipsis markers. A correct stored
chunk cannot validate invented text inserted into its delivered excerpt.

Preserve per-turn captures for conversations. The final capture's `messages`
contains the complete requested sequence; its required review includes every
turn. Prove persistence by reading the same authorized session after each turn.
Supplying browser history alone does not establish persisted session memory.
Prior answer text may identify a subject, but it is never evidence for a fact.

The catalogue route is expected to make no generation call. A legitimate
deterministic clarification or abstention may also avoid a provider call where
the case permits it. The signed-out denial case targets the protected backend
route, expects 401/403, and must not reach generation. Other frontend authentication
challenge responses need their own documented case, rather than being relabelled
as a 401 result.

Keep tenant-sensitive inputs and full captures in private local evidence files,
not source control, public endpoints, or general cloud logs. Use content-free
request correlation in operational telemetry. Do not bulk-export unrelated
production metadata to satisfy the scorer.

## Independent review and scoring

Start from `review-template.json`. A review binds to both the pack fingerprint
and the exact capture fingerprint; a changed answer invalidates an earlier review.
Use a human or independent verifier, with `same_as_generator: false`. Each
required check must carry `pass`, `fail`, or `unknown` and concrete passage-level
evidence. All factual claims, attribution, qualifications, requested items and
citations are reviewed. Keywords and expected anchor text are diagnostics, never
automatic factual correctness.

Transport, runtime, retrieval, delivered evidence, provenance, grounding, provider,
persistence, tenant isolation and writing style remain separate axes. An unknown
critical axis blocks release. Candidate results cannot clear a deployed gate.
One critical failure blocks the run even when other repetitions pass. Missing
critical deployed repetitions remain visible. Em-dash counts are reported
separately; dedicated style cases require zero unnecessary em dashes without
altering source quotations. Unknown usage is reported as unknown, never zero cost.

The synthetic example demonstrates the file formats and must produce an unknown
release gate. It is not a live quality result. The scorer cannot independently
authenticate an artifact's origin; its trace adapter, source bindings and review
receipts must themselves be independently checked.
