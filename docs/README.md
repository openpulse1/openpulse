# OpenPulse Engineering Memory

This directory is the private engineering record for OpenPulse.

It is not a marketing folder. It exists to keep the reasoning behind the system visible: what was built, why it was built that way, what broke, what was fixed, and what still needs hardening.

OpenPulse has moved from a political monitoring dashboard toward a South African political intelligence infrastructure system. The important parts of the system are not only the UI. The important parts are the ingestion rules, entity model, security boundaries, model routing, spatial intelligence layer, and operational decisions behind the product.

## Directory structure

- `archive/` — long-form source history and canonical background records.
- `adr/` — architecture decision records. One decision per file.
- `architecture/` — current and planned system design.
- `security/` — security findings, remediation plans, and threat-model notes.
- `devlogs/` — chronological engineering logs.
- `models/` — model/provider decisions, routing, costs, and reliability notes.
- `operations/` — operational incidents, investigations, runbooks, and ingestion notes.
- `migrations/` — cloud, infrastructure, and platform migration planning.

## Writing rule

Document real decisions only.

Do not write filler. Do not write polished startup language. Every file should preserve one of these:

- a decision,
- a constraint,
- a failure,
- a tradeoff,
- an operational lesson,
- a security finding,
- a migration reason,
- a model/provider choice.

## Current status

The first pass of this documentation was reconstructed from Gmail state-save drafts, ChatGPT project history, the existing OpenPulse architectural record, and the current repository state.

The archive should stay factual. Where something is uncertain, mark it as uncertain instead of rewriting history.
