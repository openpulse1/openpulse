# Milestone 7: widen coverage to provinces and municipalities

Status: plan, 18 December 2026. Founder decision the same day: metro and district mayors and the
nine provincial legislatures first, then the 2026 councillors, civil society last. Governing
design: `design-2026-11-03.md` sections 5.6, 6 and 7 (row "Widen"). Nothing here changes the
non-negotiables: one permanent identity, false merges worse than unresolved, automatic links only
with exactly one match and a confirming fact, no ID numbers, social posts never authority.

## 1. Scope and order

| Wave | Group | Size (approx.) | Authority | Confirming fact for discovery |
| --- | --- | --- | --- | --- |
| 7.1 | Premiers and MECs | 9 + about 90 | provincial government and legislature pages, gov.za | province and portfolio on the source date |
| 7.1 | Provincial legislature members (MPLs) | 430 | the nine legislatures' member pages; IEC 2024 provincial candidate lists | province and party |
| 7.2 | Executive and ordinary mayors (metros, districts, then locals) | 8 + 44 + up to 205 | council records, municipal pages, gov.za statements; curated and founder-checked | municipality on the source date; must also be a 2026 elected councillor of that municipality |
| 7.3 | 2026 elected councillors | about 10,000 | IEC 2026 elected councillor list (already held and in the library) | municipality, ward or PR seat, party |
| 7.4 | Civil society | to be scoped | organisation's own pages, registers | organisation role on the source date |

Waves 7.1 and 7.2 are curated collections first, as the design states, and become refreshable
connectors later. Wave 7.3 is a bulk load with stricter linking (section 5). Wave 7.4 gets its
own short plan after 7.3.

Not used: pa.org.za and TimesLIVE pages (blocked by founder ruling, 20 November). Party-supplied
lists are evidence of party office only, not of public office.

## 2. What already exists

- M2 publishes identities, office facts and institution heads through reviewed, hash-pinned
  captures (`lib/entities/connectors/*`, `reviewed-office-terms.ts`), with founder attestation
  where no machine-readable source exists.
- Geography tables cover province, district, municipality and ward. Every mayor and councillor
  office carries a municipality code from them; every MPL, premier and MEC a province code.
- The IEC 2026 elected councillor list is held offline
  (`~/openpulse-acquisition/2026-12-09-iec-elected-councillors/`, 662 library passages) and the
  23 October candidate list (139,060 candidates) is a reference register, not profiles.
- The 2024 national and provincial results we hold contain seat calculations only, not the names
  of elected members. The IEC 2024 provincial candidate lists must be acquired (public IEC
  documents) before MPL identities are checked.
- M3 discovery reads the published registry; M4 rechecks unmatched mentions when the registry
  changes (`changedKeys`); M5 backfills history for accepted identities.

## 3. Data model

One additive migration, `m7_subnational_offices`:

- Office kinds added to M2 office facts: `provincial_member` (province, party, list or
  constituency), `premier` (province), `mec` (province, portfolio), `mayor` (municipality code,
  executive or ordinary), `councillor` (municipality code, ward number or PR, party). Deputy
  mayors and speakers wait until 7.2 is accepted.
- Each fact keeps effective and departure dates, the source passage, URL, retrieval time and
  digest, exactly as M2 facts do. Mayoral terms after the November 2026 elections start on the
  date of the council's first sitting, which the source must state.
- A uniqueness rule per office slot and date range (one executive mayor per municipality at a
  time; one premier per province) so a second claimant goes to review, never overwrites.
- Read paths for M6 (`m6_entity_evidence` offices) already select by kind; the new kinds are
  added to its list.

## 4. Collection, waves 7.1 and 7.2

1. **Inventory**: list each legislature's member page and provincial executive page, and each
   metro and district's council or mayoral page, with fetch policy (robots, terms) checked.
   Capture through the existing reviewed-capture path: bytes, hash, retrieval time.
2. **Extraction**: deterministic parsers per site where the markup allows; otherwise a reviewed
   extraction sheet. Each row: name as printed, office, province or municipality, party, dates,
   passage.
3. **Identity matching**: against existing identities (many MPLs and MECs were MPs or ministers,
   so link before creating), then against the IEC reference registers. A row becomes a new
   identity only when no existing identity matches and the IEC register confirms party and
   province (MPLs) or council seat and municipality (mayors).
4. **Founder check**: one batch per wave as a sheet: proposed identity, office, source link, any
   same-name candidates. About 530 rows for 7.1 and 52 for the first part of 7.2; locals follow.
5. **Publication**: through the M2 publication path, cumulative, with dependency records, then a
   registry revision so M3 and M4 pick the new people up.

## 5. Wave 7.3: councillors

About 10,000 people, many with common names and many sharing names with people already
registered. Rules:

- Every elected councillor becomes an identity with a `councillor` office from the IEC list
  (municipality, ward or PR, party). ID numbers in the source are never read into OpenPulse.
- Discovery never links a news mention to a councillor on name alone, even when the name is
  unique in the registry. It needs the municipality or ward, or the party plus the municipality's
  district, in the same record. Otherwise the mention stays unresolved.
- A councillor who is also an MPL, mayor or MP keeps one identity; the IEC row attaches as
  another office fact after the same identity checks as 7.1.
- Measured before publication: same-name pairs inside the list and against existing identities,
  and the M3 match rate change on a sample of recent articles. Load only with founder approval.

## 6. History for new identities

M5's window and freeze are fixed for the M5 run. After it completes, a delta run of the same
machinery covers only the identities added in M7 (new registry revision, same 21-day ceiling,
same review cap of 150 open groups). It does not reopen people already backfilled.

## 7. Acceptance

The design's exit test is a weekly report showing accuracy holding as coverage grows. Measured
per wave:

- Sampled link precision for the new identities at least 97% lower bound, on the M5 method.
- Wrong-person links in the golden set: 0. Golden cases added: a metro mayor elected in the 2026
  councils (confirm the Tshwane mayoralty after the elections before reusing the Nasiphi Moya
  case), an MEC who was previously an MP, two councillors with the same name in different
  municipalities, an MPL who shares a name with a national figure, and "the ANC councillor for
  Ward 10 in Knysna" resolving to one person.
- No drop in precision for existing identities on the M3 daily sample.
- PULSE (with M6 on) answers "Who is the mayor of eThekwini?" and "Who is the Gauteng MEC for
  health?" from published office facts with dates and sources, and says plainly when an office
  is not covered.

## 8. Build order

| Step | What | Who | Gate |
| --- | --- | --- | --- |
| M7a | `m7_subnational_offices` migration, office kinds, slot rule, M6 read list | engineering | local PostgreSQL 17 tests; rehearsal first |
| M7b | IEC 2024 provincial candidate lists acquired; reference register loader for 2024 and 2026 lists | engineering | offline; hashes recorded |
| M7c | Wave 7.1 inventory, captures, extraction, matching | engineering | founder check of the batch |
| M7d | Wave 7.2 metros and districts | engineering | founder check of the batch |
| M7e | Weekly accuracy report (new and existing identities) | engineering | runs on rehearsal data |
| M7f | Wave 7.3 councillors: linking rule, same-name measurement, load plan | engineering | founder approval to load |
| M7g | Delta history run for M7 identities | after M5 completes | same gates as M5 |

M7a to M7c are offline and can run alongside the M5 backfill and M6 acceptance. Each
publication to production needs its own founder approval.
