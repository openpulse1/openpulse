# OpenPulse tracker

One page for what is live, what is built but off, what is waiting and on whom. Updated with every
milestone; each line is checked against production, not memory. Last verified: 18 December 2026,
03:10 SAST.

## Knowledge library (production)

59,110 passages in 697 documents, every passage with an embedding; the search index holds 59,110.
Each package below was reconciled document by document against live counts on 18 December.

| Package | Documents | Passages | State |
| --- | --- | --- | --- |
| IEC certified candidates, 23 Oct 2026 | 1 (53 units) | 26,326 | live, exact |
| Official documents, 25 Nov | 38 | 65 | live, exact |
| Ligature repair, 26 Nov | 3 | 5 | live, exact |
| Official documents (OCR), 26 Nov | 2 | 14 | live, exact |
| Government Gazette, 27 Nov | 81 | 1,345 | live, exact |
| IEC elected councillors 2026 | 1 (2 units) | 662 | live, exact |
| Government Gazette, 16 Dec | 24 | 397 | live, exact |
| Madlanga media statement, 16 Dec | 1 | 2 | live, exact |
| Government Gazette, 17 Dec | 297 | 1,751 | live, exact |
| State Capture report, 7 volumes, 17 Dec | 7 | 2,428 | live, exact |

Held on purpose: 79 Gazette notices from the 17 December package (46 contain ID numbers, 7 estates
and unclaimed lists, 8 title or number problems, 5 duplicates, the rest unreadable scans).

Offline, not in the library: municipal and national election results 2009 to 2026 (structured
tables planned; 2026 first), Madlanga hearing transcripts (permission requested 17 December, no
fetching until a written yes).

## Phase 3.7 entity intelligence

| Milestone | State |
| --- | --- |
| M1 foundation, M2 identities and offices | live |
| M3 discovery worker | live since 15 Dec; acceptance run 23 Dec |
| M4 founder review, M5 history backfill | built, rehearsed 17 to 18 Dec, two fixes in; production install about 23 to 24 Dec |
| Article length tier | live 17 Dec on all 190,664 articles; discovery rule off until after 23 Dec |
| M6 PULSE answers through entities | built, switched off; install readiness and two fixes in progress |
| M7 provinces and municipalities | planned 18 Dec (`entity-intelligence/m7-plan.md`) |
| M8 close-out | not started |

## Waiting on the founder

- 23 Dec: label the M3 acceptance sample; approve the production install; M4 founder key
  setup; approve scheduled review admission and the M5 run.
- From 24 Dec: review queue (about 334 groups, at most 150 open) and the 385-link sample.
- After install: M6 shadow, then `on` (paid cap USD 5 approved 18 Dec).

## Decisions on record

- 18 Dec: M7 order mayors and MPLs first; deploy M6 code to the backend with switches off;
  USD 5 cap for M6 checks; next offline job after install readiness is the 2026 results tables.
- During the M5 run (about 10 days): no bulk rewrite, reclassification or rescore of articles
  from before 14 December.
