# Phase 3.7 golden set

`cases-v1.json` holds the milestone 2 golden set (design section 14): identity, matter and
relationship cases drawn from real South African reporting, each with the single correct answer and
the rule it tests. Draft 1 was approved by the founder on 25 November 2026.

- `evidence` lists production article ids (`public.articles.id`), publisher and date. Only the short
  mention phrase under test is quoted; the supporting passages are kept in the private evidence
  folder, not in this repository.
- `pending` marks cases whose anchor still needs an official capture (parliament.gov.za, gov.za, the
  commission or the institution's own page) or article references.
- `resolve: null` means the correct behaviour is to leave the mention unresolved.

The founder checks every case before it is used to measure anything. Later drafts add cases from the
official captures, towards about 80 identity, 20 matter and 20 relationship cases.
