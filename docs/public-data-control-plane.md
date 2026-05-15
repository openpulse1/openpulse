# OpenPulse Public Data Control Plane

Date: 2026-05-15

## Purpose

The Public Data Control Plane is the audit and compliance backbone for future OpenPulse public-data imports. It prepares OpenPulse to ingest public IEC result downloads, MDB boundary datasets, HDX boundary references, and reference material such as OpenUpSA without making raw files product-facing or weakening tenant security.

This phase does not import IEC data. It does not import MDB boundaries. It does not create spatial tables. It creates the source authority, file registry, and import logging layer that future importers will depend on.

## Why Source Authority Comes Before Imports

OpenPulse needs to know where every public data file came from before it parses anything into intelligence tables. Source authority records capture:

- source identity
- authority level
- official/reference/commentary/social classification
- attribution requirements
- license and commercial-use notes
- raw retention policy
- scraping and automated-download posture
- raw cache allowance

This allows future importers to make conservative decisions before storing files, parsing records, or showing derived outputs in the product.

## Seeded Source Authorities

The migration seeds four initial authorities.

### IEC

`source_slug`: `iec`

The Electoral Commission of South Africa is the official primary election authority. It is the primary source for official election results and public election reports. Public downloads should be handled with attribution, controlled raw retention, and transformed analytical output. Private API access may be commercially restricted and is not part of this phase.

### MDB

`source_slug`: `mdb`

The Municipal Demarcation Board is the official primary source for South African municipal, ward, and demarcation boundary data. MDB boundary files should be imported with dataset version, source URL, file hash, attribution, and boundary year.

### HDX

`source_slug`: `hdx`

The Humanitarian Data Exchange is treated as a structured dataset reference. HDX can be useful as backup/reference boundary data where appropriate, but it should not override current MDB official data unless specifically justified.

### OpenUpSA

`source_slug`: `openupsa`

OpenUpSA is treated as a civic technology reference implementation. It may inform parser and API design where licensing permits, but it is not authoritative for OpenPulse election results. All election data should be verified against official IEC public downloads.

## Source Files Lifecycle

`source_files` tracks every manually downloaded or future imported public data file before parsing.

Lifecycle:

1. A researcher or admin identifies a public data file.
2. The file is downloaded manually or through an approved future control path.
3. The file is stored in a controlled archive, not exposed to the frontend.
4. OpenPulse records the source authority, source URL, original filename, stored filename, file format, hash, size, source date, attribution, and compliance notes.
5. The file starts with `import_status = 'pending'`.
6. A future parser can update the status to `parsed`, `failed`, `ignored`, or `archived`.

The `file_hash` unique index prevents the same raw file from being registered repeatedly.

## Import Logs Lifecycle

`public_data_import_logs` tracks every parser attempt against a registered source file.

Lifecycle:

1. A parser starts and creates a log with `status = 'started'`.
2. The parser records the import type, parser name, parser version, and source file.
3. The parser records counts for rows read, inserted, updated, rejected, and skipped.
4. Validation details are stored in `validation_summary`.
5. If the parser fails, a safe summary is stored in `error_summary`.
6. The final status becomes `completed`, `failed`, or `completed_with_warnings`.

This keeps future public-data imports auditable without exposing raw data or parser internals to the browser.

## Why Raw Files Are Controlled

Raw public files can carry licensing, attribution, retention, and redistribution risk. Even when files are publicly downloadable, OpenPulse should not assume unrestricted commercial reuse or product-facing redistribution.

The control-plane approach is:

- store raw files only in a controlled archive
- keep source metadata and file hashes
- parse into transformed analytical tables later
- expose normalized facts and derived intelligence, not raw file mirrors
- preserve attribution and source URLs
- keep import logs for auditability

## Frontend Access Boundary

The frontend does not access these tables directly.

RLS is enabled on:

- `source_authority_profiles`
- `source_files`
- `public_data_import_logs`

No broad public policies are created. Future admin/local import scripts or server-side routes may use the service role or controlled authenticated admin access. This phase adds no frontend routes, no dashboard components, and no browser-facing access to the control-plane tables.

## Next Phase

The next phase should add one controlled import path, not a map.

Recommended next build sequence:

1. Add a local/admin-only importer for one manually downloaded IEC result file.
2. Add a local/admin-only importer for one manually downloaded MDB boundary file.
3. Create the first geography tables and PostGIS-backed boundary table.
4. Parse one small source file end to end.
5. Validate totals and geometry metadata against the original source file.
6. Only after normalized data exists, expose read-only server-side APIs for IEC/spatial intelligence.

Do not build scrapers, Firecrawl automation, frontend maps, private IEC API integrations, or election-night views before the source authority and import audit trail are proven.
