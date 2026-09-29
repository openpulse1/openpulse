# Entity-name matcher — bounded correction

Prepared 2026-09-28 to 2026-09-29 (SAST). Status: **local and unreleased.** No
commit, push, deploy, migration or production entity change. The work is a
candidate for the lead engineer to review.

## Reproduced defect

`matchLLMEntityNamesToIds` in `app/api/backfill/classify/route.ts` bound an
extracted name to an entity when either

```ts
e.name.toLowerCase().includes(name.toLowerCase())          // substring
|| name.toLowerCase().includes(e.name.toLowerCase().split(' ')[0])  // first token
```

and picked the winner with `Array.prototype.find`, which returns the first
matching row in whatever order `loadEntities` supplied. `loadEntities`
(`lib/ai/keyword-classifier.ts`) issues `.from('entities').select('*').eq('active',
true)` with no `order by`, so that order is not defined.

Reproduced offline against the real collision groups (all three clauses live,
before any edit), from `/tmp/entity-matcher-work/repro.mjs`:

```
--- defect 1: first-token binding misattributes people ---
order e-khawe,e-mamabolo,e-zuma   => [ 'Jacob Khawe' ]
order e-zuma,e-mamabolo,e-khawe   => [ 'Jacob Zuma' ]
order e-mamabolo,e-zuma,e-khawe   => [ 'Jacob Mamabolo' ]

--- defect 2: the winner is non-deterministic (Array.find) ---
same input, two DB orders => [ 'Jacob Khawe' ] vs [ 'Jacob Zuma' ]

--- defect 3: substring binding misattributes organisations ---
"ANC" binds to: [ "ANC Women's League" ]
"ANC" reversed order: [ 'ANC Youth League' ]
```

Three distinct failures:

1. **A bare first name binds a real person.** `"Jacob"` resolves to one of the
   three active Jacobs, chosen by row order.
2. **A full name also binds by order.** Even `"Jacob Zuma"` resolved to
   `Jacob Khawe` under one ordering, because the first-token clause matched
   `Jacob` before the substring clause could.
3. **`"ANC"` binds to a league, never to the Congress.** There is no entity
   literally named `ANC`; the substring clause matched `ANC Women's League` or
   `ANC Youth League`, and which one depended on order.

This is the same failure class as the August 2026 alias fabrication: a
plausible-looking string was bound to a real identity with no evidence the
binding was correct, and the product could then state it as fact.

## Root cause

The predicate used substrings and first tokens rather than identity, and the
tie-break was the database's row order rather than a rule. There was no notion
of "this name does not identify anyone" and no notion of ambiguity.

## Exact changed paths

| Path | Change |
|---|---|
| `lib/ai/entity-name-matcher.ts` | **New.** Deterministic normalisation and exact matching against identity forms only, with abstention. |
| `app/api/backfill/classify/route.ts` | `matchLLMEntityNamesToIds` now delegates to `matchEntityNames`; signature, return type and call site unchanged. |
| `__tests__/entity-name-matcher.test.ts` | **New.** Focused unit tests, including topic-keyword regression cases. |
| `__tests__/entity-name-matcher-route.test.ts` | **New.** Route tests through the real handler. |

No other file changed. The classification provider, sentiment rules, frontend,
database schema and production entity data are untouched.

## Identity-alias contract (exact)

Only two sources are read, and both must be **identity** forms:

1. `entities.name` — the canonical name. Always an identity form.
2. `entities.metadata.aliases` (array) and `entities.metadata.alias` (string) —
   explicitly entered aliases. The key name states the purpose is identity.

`entities.keywords` is **deliberately not read**. That array mixes topic phrases
(`water`, `corruption`, `state capture`, `GNU stability`, `cadre deployment`,
`load shedding`) with occasional name forms, and its purpose is **topic
classification, not identity**. Two display helpers do merge keywords into an
alias list — `getEntityAliases` in `lib/ai/agent-context.ts` and `entityAliases`
in `app/api/entities/search/route.ts` — but that is a **search/display aid**, not
a statement that every keyword identifies the entity. Reusing that keyword
behaviour for identity matching would (a) let a topic word bind an entity, and
(b) make an entity carrying the keyword `water` match every `water` in the
corpus. That reuse was the flaw in the previous candidate of this matcher, and
it is removed here. The two display helpers are left unchanged: their purpose is
not identity and this task does not touch them.

The contract is enforced in code and in tests:

- `entityIdentityAliases(entity)` returns the normalised explicit aliases only.
- `entitySurfaceForms(entity)` returns the canonical name plus those aliases,
  and never a keyword.
- Regression tests assert `entitySurfaceForms` excludes keyword values, and that
  `matchEntityNames` returns `[]` for each of `water`, `sanitation`,
  `corruption`, `state capture`, `GNU stability` and `cadre deployment`, at both
  the unit level and through the route handler.

## Matching and abstention rules

Identity surface forms for an entity are its canonical `name` and its established
aliases (`metadata.aliases`, `metadata.alias`). Topic keywords are not identity
forms and are never matchable. Normalisation is mechanical and lossless for
letters: NFKC, lower-case, apostrophes and all other punctuation to spaces,
whitespace collapsed. Diacritics and non-Latin scripts are preserved, so `Fikile`
and `Fikilé` stay distinct and `Зума` is not emptied.

A name is bound only when its normalised form equals exactly one entity's
identity surface form.

- **No inferred first-name match.** `"Jacob"` matches no identity surface form, because
  the fixture carries no `jacob` identity form, so it resolves to nothing. An
  explicitly stored unique first-name alias would bind; token count is not a guard.
- **`"ANC"` binds to the African National Congress** only when `ANC` is entered
  as an explicit identity alias on that entity. It cannot bind a league, whose
  identity forms are their full names (and any explicit aliases), none of which is
  the bare string `anc`.
- **A topic keyword never binds.** `"corruption"` on two entities, or `"water"`
  on several, resolves to nothing; the fact that the word appears as a keyword is
  not evidence of identity.
- **Ambiguity abstains.** If two entities share an identity surface form, the name
  is dropped rather than guessed. This is the "two Jacob Mamabolos" case: two real
  people with the same name must be told apart by a human, not by row order.
- **Unmatched names are left unmatched.** They are not written anywhere. There
  is no discovery table: `entity_surface_forms`, `entity_candidates` and the
  observation tables described in `docs/phase-4/entity-discovery-design.md` do
  not exist and are not created here. An unmatched name is discarded exactly as
  before; this change only stops discarding it *incorrectly bound*.
- **Repeated names deduplicate by entity id**, in first-seen order.
- **Order independence.** The result is identical for any permutation of the
  entity array, which the tests assert over four orderings.

The matcher does not choose a confidence from the match; the route still supplies
`confidence: 0.6` and applies the LLM's sentiment, exactly as before.

## Tests

Required coverage, all present in the two test files:

- Multiple people sharing a first name (`Jacob` group).
- ANC versus its two leagues.
- Two distinct people with the same normalised full name (abstains).
- Exact full-name matches.
- **Topic keywords cannot identify an entity**: `water`, `sanitation`,
  `corruption`, `state capture`, `GNU stability`, `cadre deployment` each bind
  nothing; a keyword shared across several entities still binds nothing, in both
  orders; a real identity returned alongside a topic word still matches while the
  topic word is ignored (unit level and through the route handler).
- **Identity-alias contract**: `entitySurfaceForms` contains the canonical name
  and explicit aliases and excludes keyword values; `metadata.alias` (string) and
  `metadata.aliases` (array) are both read.
- Case, whitespace and punctuation normalisation, including apostrophe variants
  (`O'Sullivan`, `O’Sullivan`, `O Sullivan`).
- Diacritics (`Fikile` vs `Fikilé`) and non-Latin text (`Зума`, `祖马`).
- Ambiguous aliases: a shared surface form abstains; an alias the entity does not
  carry is not invented.
- Duplicate extracted names collapse to one mention.
- Randomised entity ordering (four permutations, identical result).
- Authorization denial with no downstream work: 401 for a missing, wrong or
  unconfigured secret, asserting no entity read, no LLM call and no writes.

## Validation

Focused tests (in the main worktree):

```
$ npx vitest run __tests__/entity-name-matcher.test.ts __tests__/entity-name-matcher-route.test.ts
 Test Files  2 passed (2)
      Tests  40 passed (40)          # exit 0
```

Isolated HEAD + matcher candidate (detached worktree at `686f489`, only the four
candidate files copied in, nothing else):

```
$ npx vitest run
 Test Files  91 passed (91)
      Tests  2536 passed (2536)      # exit 0

$ npx tsc --noEmit
(no output)                          # exit 0

$ npx eslint <four candidate files>
✖ 1 problem (0 errors, 1 warning)    # exit 0
# the warning is pre-existing cognitive complexity in the route's handle()

$ npx next build
✓ Compiled successfully             # exit 0
```

The candidate files were copied into the isolated worktree and verified
byte-identical to the main worktree copies (matcher SHA-256
`8486c6c855d2054327bbd92506191306a007a356eb0e52735ac572368a61c685`).

One caveat, reported not suppressed: on one earlier isolated run the full suite
showed a single failure in `__tests__/status-and-retry.test.ts` (a provider-mock
timing race, "Body is unusable: Body has already been read"), which does not touch
the matcher. Subsequent full-suite runs and three isolated runs of that file on
pristine HEAD all passed, so it is a pre-existing flake under concurrent load,
not a regression from this change. The final validated run above was clean.

## Limitations and unresolved questions

- **Alias provenance is not enforced by this matcher.** It trusts explicitly
  stored metadata alias fields. Absence of a repository writer does not prove
  absence of database values. A read-only production check on 29 September found
  176 active entities and one with alias keys: Electoral Commission of South
  Africa (3ee46beb-8cd4-4342-a755-eee5f6426e1f) carries `IEC`,
  `Electoral Commission` and `elections.org.za`. No production data was changed.
  The field name states identity intent but does not establish who reviewed an
  alias. A reviewed alias-entry/promotion workflow remains future work.
- **No candidate storage.** Names that do not match are still dropped, as before.
  Recording them requires the discovery tables, which this task does not build.
- **Single-token identity aliases.** A verified single-token alias such as `Zuma`
  binds by design once entered explicitly. The defence against mis-binding is
  exactness plus the identity/alias separation, not token count; a reviewer who
  enters a common word as an identity alias would reintroduce risk, so alias entry
  needs care and the dedicated alias field is recommended over the keyword array.
- **Two display helpers still merge keywords into their alias lists.** That is
  intended for search/display and left unchanged, but it means "alias" means two
  different things in the codebase. A future cleanup is to rename the display
  helper's output (for example `entitySearchTerms`) so it is not confused with the
  identity aliases this matcher relies on.
- **This is a matching fix only.** It removes a class of wrong binding; it does
  not add discovery, review or promotion.

## Confirmation

Remains local and unreleased. No commit, push, deploy, migration, ingestion or
production entity change. No discovery storage was claimed to exist, because it
does not.

## Independent current-baseline review — 29 September, 12:09 SAST

I reproduced the 40 focused passes and validated the four-file matcher candidate alongside schedule configuration on production baseline 2eceef1 in /tmp/openpulse-azure-release-20260928: 92 files, 2,540 tests passed; production webpack build exit 0; sequential typecheck exit 0; scoped lint zero errors with one existing route complexity warning. The first typecheck raced build regeneration of .next/types and failed; this is retained in the logs, and the sequential check passed. Logs are /tmp/openpulse-matcher-current-release-*.log.

The keyword regression is fixed. I independently demonstrated that an explicitly stored alias `Jacob` still binds, so the no-first-name claim is limited to inference from longer names. Production contains one active entity with aliases (IEC), disproving the earlier canonical-only assertion. Code comments and the relevant test description were corrected after the behavioral checks, without changing executable matcher logic. Earlier SHA-256 evidence describes the pre-review comments. Explicit alias provenance is a data-entry responsibility, not a guarantee implemented by this matcher. No new alias data, discovery workflow or production release is part of this review.
