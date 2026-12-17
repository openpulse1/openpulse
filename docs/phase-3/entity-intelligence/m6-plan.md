# Milestone 6: PULSE answers through entities

Written 17 December 2026. This plan turns design sections 10, 11 and 14 into build steps.
It authorises nothing: each migration, flag change, deploy and paid call needs its own
founder approval.

Exit check (design section 17): the founder's target questions and the earlier failure
cases pass, with independent evidence (real questions, delivered passages, wrong-match
cases and a correction that reaches the answer).

## 1. Where PULSE stands today (read from code and production, 17 December)

- `lib/ai/agent-context.ts` still matches names against the old `entities` registry by
  string score (`scoreEntityMatch`) and finds articles through the old per-article
  `articles.entity_mentions` tags. Nothing from M2 to M5 reaches an answer.
- `lib/entities/retrieval.ts` (`retrieveWithEntityEvidence`) and
  `load_entity_query_context_v2` exist, but the chat route does not call the first.
- Published facts: `entity_m2_fact_heads` → `entity_m2_fact_versions` (office facts with
  `office_status`, `effective_date`, `departure_date`, `body_id`, capture and decision
  hashes), 548 heads, plus the institution-heads extension once installed.
- Discovery: `entity_discovery_v2_mentions.payload.entries` holds
  `[surface, kind, level, ref, reasons, spans]` per record. `ref` is the canonical UUID
  when resolved, so `payload->'entries' @> '[["<uuid>"]]'` finds every record that links
  a person. 1,063 records on 17 December, about 530 a day; M5 adds the 2024–2026 history.
- Founder corrections (M4): `entity_m4_current` and `entity_m4_effective_owners` override
  discovery decisions and must win over the stored payload.
- Evidence-first prompt assembly (B1) is live; the reranker and AI Search stay off until
  3.7 is moving (founder, 17 December).
- Article length: 53% of last week's articles are headline-only (under 60 words), 41%
  medium, 6% full (700 words or more). The tier is being added as `articles.length_tier`.

## 2. Answer flow

Every step logs its inputs and outcome (ids, counts, codes; never the question text).

1. **Resolve the subject.** Find persons, parties, institutions, matters, places and
   periods in the question and the conversation ("the second person" resolves to the
   earlier answer's second person). Deterministic first: exact name, alias and office
   phrase against the published registry (`entity_discovery_v2_registry`) and M2 facts.
   Several matches: use context (office at the question's date, party, place). Still
   several: say so and name the candidates. Decision-1 may propose between at most ten
   registry candidates; it never confirms an identity on its own, and a reranker never
   chooses one. A name that is not registered is still searched in the corpus as text.
2. **Classify the question** (rules, unit-tested): what happened, promises, what was said
   in Parliament, testimony and findings, office or role, relationship, results or
   numbers, definition ("what is X"), or general. The class sets the source types:
   news for what happened, manifestos for promises, PMG for Parliament, commission
   documents for testimony, M2 facts and structured records for offices and candidacy.
3. **Read entity evidence** through one new read-only function (section 3): offices
   with dates and sources, linked records in the period, and founder corrections.
4. **Sufficiency check** (deterministic, logged): identity level reached; required
   source types present; requested period covered; contradictions found (two offices
   at once, a departure after a later appointment). Outcomes: `sufficient`, `partial`
   (answer, and say plainly what is missing), `insufficient` (refuse with the exact
   refusal string, or queue research where allowed).
5. **Select and order evidence** inside the eligible set only: the resolved identity,
   the period, the place, then the source type. Headline-only articles count as weak:
   they can show that something was reported, never carry a claim alone. Similarity
   never overrides identity, dates or place.
6. **Answer** from delivered evidence only: plain language, citations, a dated timeline
   where it helps, preserved role history ("was X until March 2026, now Y"), and labels
   (confirmed is stated; probable is shown with its reason and never concluded;
   unresolved is never shown). No allegation by association; keep the exact legal
   status (allegation, charge, finding, conviction) and its date.
7. **Time limit.** Answer within the existing request budget from what is held. Research
   that must continue becomes a durable job; PULSE says research is continuing only
   when that job exists.

## 3. Data access

- Migration `m6_entity_read`:
  - GIN index `jsonb_path_ops` on `(payload->'entries')` of
    `entity_discovery_v2_mentions`; measure its size on the rehearsal copy.
  - `public.m6_entity_evidence(p_ids uuid[], p_from date, p_to date, p_limit int)`:
    security definer, fixed search path, service-only. It returns, per id: current and
    past office facts (with status, dates and the publication receipt); linked records
    in the period, newest first, capped (default 40, maximum 100), with record id,
    source, date, level and length tier; founder overrides applied from M4; counts by
    source type and month for the sufficiency check. Read-only, bounded and with a
    statement timeout.
  - No text copies: passages are read from their own tables at answer time, as today.
- Ids per question: at most four subjects.

## 4. Research jobs (built, switched off)

- Table and queue for query-time research jobs, written when a check is `insufficient`
  and research is allowed. Execution (Firecrawl, 5 to 10 sources, budget USD 2 a day and
  USD 50 a month) stays behind `ENTITY_RESEARCH_ENABLED`, off, until its own approval.
- With research off, PULSE answers from internal evidence and discloses the gap.

## 5. Switches and rollout

- `PULSE_ENTITY_FIRST`: `off` (default) | `shadow` | `on`.
  - `shadow`: build the entity context and the sufficiency outcome, log them, and send
    the answer exactly as today.
  - `on`: the new sections enter the prompt, evidence first.
- Rollout: rehearsal test, then production `shadow` for at least three days of real
  questions, then the founder's acceptance run, then `on`. Rolling back means setting
  the switch to `off`.

## 6. Acceptance pack

Run through the sealed retrieval harness (`f2f7cea`) extended with an entity pack. Each
case records the question, resolved subjects, sufficiency outcome, delivered passages
and the answer.

- Design targets: Ayanda Allie in the past year; Andrea Johnson's IDAC role and the
  Madlanga Commission; Julius Malema and the EFF over time; the ANC councillor for Ward 10
  in Knysna; the March and March Movement; a person not in the database.
- Earlier failures: Nasiphi Moya (single identity, title, party and office, not a
  same-name case); IDAC and Andrea Johnson; EFF news evidence; the 4 November Madlanga
  questions that lost their passages.
- Same-name pairs from the golden set (two Mkhwanazis, two Khumalos, two Ramokgopas):
  the wrong person's records must never be delivered.
- Role history: Mchunu (suspended) and Cachalia (acting Minister of Police).
- Matter false-merge tests (a) and (b) from design section 14.
- A correction: a founder M4 decision that moves a link must change the next answer.

Pass: every target and failure case answered correctly or refused correctly; zero
wrong-person passages delivered; zero allegations by association; each refusal names
what is missing. A better retrieval score does not count if the answer is about the
wrong person.

## 7. Build order

| Step | What | Gate |
| --- | --- | --- |
| M6a | `m6_entity_read` migration and its local PostgreSQL 17 test | Index used (plan shown), bounds hold, service-only grants, size measured |
| M6b | Subject resolution and question classes as pure modules | Unit tests from the golden set, including same-name and conversation references |
| M6c | Sufficiency check, evidence selection, prompt sections, `PULSE_ENTITY_FIRST` | Existing tests unchanged with `off`; `shadow` sends an identical answer |
| M6d | Research job table and queue, execution off | Local DB test; nothing runs while off |
| M6e | Entity acceptance pack in the harness | Runs offline on fixtures; production run needs approval (paid model calls) |
| M6f | Rehearsal, then production migration, `shadow`, acceptance, `on` | Founder approval at each step |

M6a to M6e are offline and can start before M3 acceptance. M6f follows the M4 and M5
installation.
