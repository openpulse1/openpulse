# Historical proposal — Entity Discovery Design

Status: **design proposal, retained on 8 November 2026.** This document records
an earlier design and its dated observations; it is not an implementation status
report or authorization. Entity intelligence and discovery belong to **Phase 3.7**
in the authoritative [roadmap v2.4](../roadmap-v2.4/OpenPulse-Roadmap-v2.4.txt).
The `docs/phase-4/` path is retained for historical references; it does not assign
this proposal to Phase 4 or change the founder-approved sequence. The
founder-approved foundation, roadmap and later approved designs
govern scope. Tables, routes, provider choices and readiness claims below must be
reconciled with current code before implementation.


## Why this exists

The pipeline already asks an LLM to name the entities in an article, and then
throws the names it cannot bind away.

`app/api/backfill/classify/route.ts:93` calls `matchLLMEntityNamesToIds()`. That
function (`:10-24`) walks the LLM's `entities: string[]` and keeps only the names
it can bind to a row in `public.entities`. Every name it cannot bind is dropped —
not logged, not stored, not counted. If nothing binds, the article is written back
as `classifier_stage = 'no_match'`.

**Correction to an earlier draft of this document.** That draft claimed a
`no_match` article is thereafter never reconsidered. That is wrong. The skip test
at `:64-79` is

```ts
const shouldSkip = article.classifier_stage === 'llm'
  && Array.isArray(article.entity_mentions)
  && article.entity_mentions.length > 0;
```

so it excludes only articles already fully LLM-classified *with* mentions.
`no_match` articles are re-examined by every later backfill pass that reaches
their offset range.

The real defect is worse than a one-time loss, and the correction sharpens it:
the same article is re-processed, the LLM names the same entities again, and the
same unmatched names are discarded again, every single pass. The system pays for
the extraction repeatedly and retains nothing from it. Nothing accumulates,
because there is nowhere for an unmatched name to accumulate *into*.

One practical caveat: reconsideration is not automatic in the sense of a job that
sweeps the backlog. The route is offset-paginated
(`.order('published_at', {ascending: false}).range(offset, offset + batchSize - 1)`),
so which articles get re-examined depends on the offsets an operator runs.

**The extractor is OpenRouter, not Groq.** `lib/ai/classifier.ts` builds an
`OpenAI` client against `https://openrouter.ai/api/v1/` and calls model
`google/gemma-4-31b-it:free`. (Groq appears elsewhere in the codebase —
`lib/knowledge/extract-keywords.ts` calls `callGroq` — but it is not what names
entities.) This matters for the provider comparison below: the incumbent is a
free-tier hosted Gemma, so its throughput ceiling is a rate limit set by
OpenRouter rather than a cost line.

Verified against production on 2026-08-29:

| classifier_stage | total | last 90d | last 30d |
| --- | --- | --- | --- |
| `no_match` | 71,826 | 33,527 | 7,681 |
| `llm` | 40,322 | 16,454 | 3,993 |
| `failed` | 5,952 | 0 | 0 |
| `keyword` | 134 | 134 | 134 |

`public.entities` holds 176 active rows: 143 `person`, 29 `political_party`,
3 `institution`, 1 `context`.

7,681 `no_match` articles in the last 30 days is the discovery backlog — and
because they are re-examined rather than retired, that is a recurring extraction
cost producing nothing, not a one-off loss.

## The matcher is also wrong, and must be fixed before it is reused

Discovery reads the same LLM output the matcher reads, so the matcher's defects
are in scope. Two of them are load-bearing.

**1. First-token binding misattributes people.** The second clause of the
predicate is `name.toLowerCase().includes(e.name.toLowerCase().split(' ')[0])` —
an LLM name is bound to an entity if it merely contains that entity's *first*
token. Verified: 13 first-token collision groups exist among the 176 active
entities, including

- `jacob` → Jacob Khawe | Jacob Mamabolo | Jacob Zuma
- `african` → African Christian Democratic Party | African National Congress | African Transformation Movement
- `paul` → Paul Mashatile | Paul O'Sullivan
- `solly` → Solly Mapaila | Solly Msimanga
- `nhlanhla` → Nhlanhla Lux Dlamini | Nhlanhla Mkhwanazi

**2. The winner is non-deterministic.** `matchLLMEntityNamesToIds` uses
`Array.prototype.find`, which returns the first element in load order, and
`loadEntities` (`lib/ai/keyword-classifier.ts`) issues
`.from('entities').select('*').eq('active', true)` with **no `order by`**.
Postgres is free to return those three Jacobs in any order, so the same article
reclassified twice can be attributed to two different people.

**3. Substring binding misattributes organisations.** The first clause is
`e.name.toLowerCase().includes(name.toLowerCase())`. There is no entity named
`ANC`; there are `ANC Women's League` and `ANC Youth League`. An LLM output of
`"ANC"` therefore binds to one of the two leagues — never to the African National
Congress — and which league it picks is again load-order dependent.

This is the same failure class as the alias fabrication of 2026-08: a
plausible-looking string was bound to a real person with no evidence that the
binding was correct, and the product then stated it as fact. **Discovery must not
be built on top of this matcher.** Replacing it with exact, case-folded,
punctuation-normalised matching against a name plus an explicit alias set — and
recording a *candidate* rather than guessing whenever the match is not exact — is
a precondition of the work below, not a follow-on.

## Data model

**Three tables, because there are three different things here, and an earlier
draft of this document collapsed two of them.**

That draft made `entity_candidates.normalised_name` unique and treated it as the
candidate's identity. That is wrong, and wrong in the direction that produced the
August fabrication. A normalised surface form is a *string*, not a person:

- **One string, many people.** There is more than one Jacob Mamabolo in South
  African public life over a long enough window, and more than one person called
  "Nkosi". Making the normalised string unique would silently merge every person
  who shares a rendering into a single candidate, and the reviewer would see one
  queue item with contradictory evidence attached.
- **One person, many strings.** "Cyril Ramaphosa", "President Ramaphosa",
  "Pres. Ramaphosa" and "Matamela Ramaphosa" are four surface forms of one
  identity. Keyed by string, they are four unrelated candidates.

So surface-form **normalisation** (a deterministic, mechanical string operation)
is separated from identity **clustering** (a judgement about who is being
referred to). The first is done by code. The second is done by a human.

### `entity_surface_forms` — the string layer

Purely mechanical. No claim about identity is made or implied here.

| column | type | notes |
| --- | --- | --- |
| `id` | uuid pk | |
| `normalised_name` | text | **unique here, and only here** — case-folded, punctuation- and whitespace-collapsed, diacritics preserved |
| `display_name` | text | most frequently observed raw rendering |
| `first_observed_at` / `last_observed_at` | timestamptz | |
| `observation_count` | integer | distinct articles, maintained by trigger |
| `distinct_source_count` | integer | distinct connector keys |
| `state` | text | see state machine |
| `suggested_type` | text | extractor's guess, advisory only |

Uniqueness on `normalised_name` is correct at this layer precisely because the
layer makes no identity claim: it says "this string was seen", nothing more.

### `entity_candidates` — the identity layer

A proposed *person, party or institution*. Created when a reviewer decides that
some set of surface forms refers to one identity, or provisionally by the system
as a one-form cluster awaiting that judgement.

| column | type | notes |
| --- | --- | --- |
| `id` | uuid pk | |
| `canonical_name` | text | typed by a reviewer on promotion; **not** unique — two real people may share a name |
| `state` | text | see state machine |
| `promoted_entity_id` | uuid | set on `approved` |
| `resolved_entity_id` | uuid | set on `merged` — the existing entity this belongs to |
| `rejected_reason` | text | required when `rejected` |
| `reviewed_by` / `reviewed_at` | text / timestamptz | required for any terminal state |

**No unique constraint on any name column.** Disambiguation between two real
people with the same name is a human act, recorded as two candidate rows.

### `entity_candidate_surface_forms` — the clustering join

Many-to-many, and deliberately so: a form may be linked to more than one
candidate while a reviewer is deciding which "Jacob Mamabolo" a given article
meant.

| column | type | notes |
| --- | --- | --- |
| `candidate_id` | uuid fk | |
| `surface_form_id` | uuid fk | |
| `linked_by` | text | `'system'` for the provisional one-form cluster, otherwise a named reviewer |
| `linked_at` | timestamptz | |
| primary key | `(candidate_id, surface_form_id)` | |

### `entity_candidate_observations` — the evidence

One row per (surface form, article). This is what a reviewer reads, and the
reason a candidate can never be approved on assertion alone.

| column | type | notes |
| --- | --- | --- |
| `id` | uuid pk | |
| `surface_form_id` | uuid fk | evidence attaches to the STRING that was seen, not to an identity nobody has confirmed yet |
| `article_id` | uuid fk | |
| `source_id` | uuid | the feed/connector that carried the article |
| `raw_name` | text | exactly what the extractor emitted |
| `context_snippet` | text | bounded (≤ 400 chars) span around the mention |
| `extractor` | text | e.g. `openrouter:google/gemma-4-31b-it:free` |
| `extractor_version` | text | |
| `observed_at` | timestamptz | |

Unique on `(surface_form_id, article_id)`, so re-running the classifier over the
same article cannot inflate the evidence count. That constraint is the whole
integrity story: without it a single article re-processed 40 times looks like 40
independent corroborations — and as established above, re-processing is exactly
what the existing backfill does.

`context_snippet` is what makes review possible in seconds instead of minutes, and
it is also the guard against the alias failure: a reviewer approving *Ayanda
Allie* sees the sentences she was named in, and no sentence anywhere will say she
was "previously known as" anything.

## State machine

Two machines, one per layer. An earlier draft of this document had a single
machine, which is what made the string/identity conflation invisible.

### Surface forms

```
                  ┌──────────────┐
   extractor ────▶│   observed   │  seen at least once; below every threshold
                  └──────┬───────┘
                         │ volume threshold met (automatic)
                         ▼
                  ┌──────────────┐
                  │ provisional  │  ◀── EXPLICIT STATE. Real enough to show an
                  └──────┬───────┘      operator, NOT real enough to assert.
                         │ independence + time thresholds met (automatic)
                         ▼
                  ┌──────────────┐
                  │ corroborated │  queued for human review
                  └──────┬───────┘
                         │ a reviewer clusters it into a candidate
                         ▼
                  ┌──────────────┐
                  │  clustered   │  linked to ≥1 candidate; the candidate
                  └──────────────┘  machine takes over
                         │
                         └── or ──▶ ┌──────────┐  extractor noise, not a name
                                    │ rejected │  (sticky; see below)
                                    └──────────┘
```

**`provisional` is a first-class state, not a label.** It exists because the gap
between "we have seen this string a few times" and "a human has confirmed who
this is" is operationally real and was previously unrepresented. A provisional
form may be counted, charted, and shown on an internal "emerging names" view so
the team can see what the news is surfacing before anyone has reviewed it. It may
**not** be attached to an article as an entity mention, may not appear in a brief,
and may not be stated back to a user as a fact about anyone. Nothing downstream
may read a provisional form as an entity.

### Candidates

```
   reviewer clusters forms ──▶ ┌──────────────┐
                               │   proposed   │  an identity under review
                               └──┬────┬───┬──┘
                     human ───────┘    │   └─────── human
                        ▼              ▼           ▼
                  ┌──────────┐  ┌──────────┐  ┌────────┐
                  │ approved │  │ rejected │  │ merged │
                  └──────────┘  └──────────┘  └────────┘
                   creates an    not a distinct  belongs to an
                   entity row    entity          existing entity
```

Every transition that changes what the product will say about a real person
requires a named human, recorded in `reviewed_by`. **Nothing automatic ever
reaches `approved`**, and no threshold, score or corroboration count is permitted
to substitute for that step. Thresholds decide what a human is asked to look at;
they never decide what is true.

`rejected` is sticky but not permanent: a rejected form observed again does not
reopen automatically, it increments its counters and stays rejected. Re-opening
is a human action. This stops a persistently mis-extracted string from re-entering
the queue every week.

## Corroboration thresholds

Thresholds apply to a **surface form**, not to an identity — nothing has decided
who the identity is yet.

`observed → provisional` requires:

- `observation_count >= 3` — three distinct articles

`provisional → corroborated` (queue for human review) additionally requires:

- `distinct_source_count >= 2` — at least two independent publishers
- span between `first_observed_at` and `last_observed_at` `>= 24 hours`

The two-source rule is the one that matters. A single outlet that mis-renders a
name, or one syndicated wire story republished under three mastheads, will clear
an article-count threshold on its own; it cannot clear a distinct-publisher
threshold. The 24-hour span rule kills the same-day syndication burst.

These are starting values, chosen to be tightened. They should be reviewed against
the first month of real queue volume, not defended.

## Scan window recommendation

**Recommendation: a rolling 30-day forward window, plus one bounded historical
backfill of 90 days, run once, offline.**

Because the existing backfill re-examines `no_match` articles rather than
retiring them, the discovery write path must be idempotent per article — which
the `(surface_form_id, article_id)` unique constraint provides — and the window
bounds cost, not correctness.

- **Forward window — 30 days.** Discovery runs over articles classified in the
  last 30 days. Verified volume: 7,681 `no_match` articles in the last 30 days.
  That is the natural cadence of a news entity becoming notable; anyone genuinely
  prominent will be named repeatedly inside a month, and the corroboration
  thresholds then have real evidence to work with.
- **Historical backfill — 90 days, once.** 33,527 `no_match` articles. Run once,
  as an explicitly authorised offline job, to seed the queue with entities that
  are already prominent and already missing. Not on the cron path.
- **Not the full 71,826.** The remaining ~38k are older than 90 days, and the
  candidates they contain are either already covered by the 90-day window or are
  no longer newsworthy. Extracting them costs LLM spend for a queue nobody will
  work through.

The forward window should run on the existing durable cron ledger
(`public.cron_job_executions`, `lib/cron/execution.ts`) under its own `job_key`,
so that adding a second or third scheduler cannot double-spend LLM calls.

## Promotion policy

**No automatic promotion into `public.entities`. Ever.**

This is not caution for its own sake. On 2026-08 this system published the claim
that a real, named public figure "was previously known as" a name she has never
used, because a machine-generated string was written into an entity's keyword
array and the agent surfaced it as fact. An entity row is not a cache entry; it is
the thing the product asserts about a person by name.

Promotion requires a human to supply, and the record to store:

0. **A candidate, clustered by a human.** Surface forms do not promote; only a
   reviewed identity does. Clustering is where "which Jacob Mamabolo is this?"
   gets answered, and it must be answered before anything is asserted.
1. **`reviewed_by`** — a named person, not a service account.
2. **A canonical `name`** typed by the reviewer, not copied from the extractor.
3. **`type`** chosen from the *database* enum. Note `types/index.ts:7` declares
   only 4 of the 6 values the enum actually holds (`institution` and `context` are
   missing from the TypeScript union); the review UI must read the enum, and the
   union needs correcting regardless.
4. **Aliases entered explicitly, or none.** An alias is a claim about identity.
   It is never inferred from co-occurrence, never derived from a party
   abbreviation, and never harvested from the candidate's observed surface forms
   without the reviewer affirming each one.
5. **A source URL** the reviewer actually opened.

`merged` exists so that "Cyril Ramaphosa" and "President Ramaphosa" resolve to one
entity instead of two, and it is the *only* sanctioned path by which an alias
enters the system.

Approval writes the new entity inside the same transaction that sets
`state = 'approved'` and `promoted_entity_id`, so a promoted candidate can never
point at an entity that does not exist.

## NER provider comparison

| option | where it runs | precision on SA names | offsets & confidence | hallucination risk | new cost | new infra |
| --- | --- | --- | --- | --- | --- | --- |
| **Existing LLM extractor** — OpenRouter `google/gemma-4-31b-it:free` (`lib/ai/classifier.ts`) | already in the request path | moderate — knows SA politics, but free-forms names | none | **yes** — invents plausible names | **none** today; a free-tier rate limit, not a bill | none |
| **spaCy** (`en_core_web_trf`) | separate Python service | weak — SA person and party names are thinly represented in training data | yes | no | hosting | **yes** — a Python service the stack does not have |
| **GLiNER / transformers.js ONNX** | in-process in Node | unproven for this domain | yes | no | compute only | model artifact in the deploy |
| **Azure AI Language NER + entity linking** | Azure | good, and links to a knowledge base | yes | no | **per-document, unverified** | uses the existing subscription, but not the scheduler RG or its budget |
| **Google Cloud NL / AWS Comprehend** | GCP / AWS | comparable to Azure | yes | no | per-document, unverified | a third cloud account |

**Recommendation: add no NER provider now.**

The extractor is already running, costs nothing today, and its output is already
being discarded on every pass. Harvesting what exists costs one table write per observation and
buys a real measurement — the actual precision of LLM-named entities against
human review decisions — that no vendor comparison can give in advance. Buy an NER
only if that measured precision is too low to review efficiently, and choose it
against that number.

Two constraints on any later choice:

- The hallucination column is why the corroboration thresholds and the human gate
  exist regardless of provider. A deterministic NER removes invented names; it
  does not remove wrong bindings.
- Azure AI Language would be the natural candidate given the subscription that
  already exists, but it must not be attached to the scheduler resource group or
  its budget. The scheduler is an orchestration plane with a deliberately small,
  isolated cost envelope; a per-document NER is a workload, and workloads get
  their own resource group and their own budget.

## Sequencing

1. Fix `matchLLMEntityNamesToIds` — exact normalised matching, explicit aliases,
   deterministic ordering. Ship with tests covering all 13 collision groups.
2. Add the four tables and the extractor write path. Discovery observes; it
   changes nothing about how articles are classified, and nothing downstream may
   read a `provisional` surface form as an entity.
3. Build the review queue. Measure precision over the first 200 decisions.
4. Only then decide about an NER provider, against that measurement.

Step 1 is a correctness fix that stands alone and should not wait for the rest.
