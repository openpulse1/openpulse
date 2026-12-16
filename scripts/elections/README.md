# Stage 1 election archive loader

Use Python 3.10 or later, xlrd 2 and psql. Only local Unix socket URLs are accepted. Use a private socket for a disposable PostGIS database with the geography foundation, the three application roles and the stage 1 migration. The connecting user must be able to set role to service_role. That role needs read access to the geography tables and permission to create temporary tables. No remote connection or downloader is provided.

```sh
python3 scripts/elections/load.py plan by-elections --receipt /private/plan.jsonl
export ELECTION_DATABASE_URL="postgresql://postgres@/postgres?host=$PRIVATE_SOCKET"
python3 scripts/elections/load.py apply by-elections --receipt /private/first.jsonl
python3 scripts/elections/load.py apply by-elections --receipt /private/replay.jsonl
```

Enter `yes` when asked. Both commands create a new private receipt and refuse overwrite. The default source root is `$HOME/openpulse-acquisition`. Other selectors are `municipal-2011`, `municipal-2016`, `municipal-2021`, `municipal-2026` and `national-2009`, `national-2014`, `national-2019`, `national-2024`. The loader verifies each consumed file against its local manifest or workbook digest. Preserve those source manifests separately. Each by-election event ID is a separate election transaction. Rejected inputs never replace a previous election. Plan checks files without opening a database. Apply records the initial batch digest in the database and reports unlinked wards by code. Resolve changed batches and boundary revisions through a separately reviewed correction.

## Reading the results

- A municipal contest counts both ward and PR ballots in the IEC council summary. Its turnout is the IEC turnout ratio. Do not divide combined ballots by registered voters or add ward rows back into this total. District seats cover only the directly elected 40% ballot. The 2011 archive lacks district summaries. Its scope here is councils and wards.
- Ward votes aggregate station rows by official party label. Detailed CSV rows are compared with the provincial export and rolled up against the council report. Where a 2016 ward file is missing, only the provincial detail and the council roll-up are available. Only the full council turnout report is used. Several audited ward extracts are partial. The ward seat column must admit a complete allocation consistent with votes. A tie or pooled independent count can leave several feasible allocations. Unresolved seats and unreliable margins stay null. Never interpret an independent pool as a candidate.
- By-election candidates come from the verified worksheet and structured extraction. Blank party labels stay null. An empty workbook is an event without a contest. By-elections before the 2026 municipal poll use the 2021 boundary edition. Missing or ambiguous code and year matches stay unlinked.
- National batches cover the national ballot only. The 2009 and 2014 ZIPs also contain provincial ballots, which need separate provincial seat evidence. The 2024 national totals must exclude the regional ballot. The loader refuses any disagreement between the national station and summary totals.
- A source identifies its archive-relative file, SHA-256, sheet or CSV member and location. CSV lists and workbook rows are one-based. By-election `rNcN` cells retain the source parser's zero-based convention. Compare identical official party labels and geography codes with care across boundary changes.

Run `ELECTION_DB_TEST=isolated-local node_modules/.bin/vitest run __tests__/election-tables.test.ts` with the pinned image already present. The test uses a fresh disconnected database. After loading the accepted December archive batches, run `scripts/elections/verify.sql` read-only on that disposable database. It checks known answers and returns one row per election. This migration is deliberately absent from the production migration list.
