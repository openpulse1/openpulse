# OpenPulse Geography Boundary Foundation

Date: 2026-05-15

## Purpose

The Geography Boundary Foundation creates the canonical geography schema that future spatial political intelligence will use. It provides province, district, municipality, ward, voting district, voting station, and boundary tables without importing any data yet.

This phase supports the OpenPulse principle:

The map is not the product. The intelligence behind the map is the product.

The schema is designed so future imports can answer where a political signal happened, which jurisdiction it belongs to, which boundary version was used, and which public source file supports the record.

## What This Phase Does

This phase creates:

- `geo_provinces`
- `geo_districts`
- `geo_municipalities`
- `geo_wards`
- `geo_voting_districts`
- `geo_voting_stations`
- `geo_boundaries`

It also adds geography type skeletons in `lib/geo/types.ts`.

## What This Phase Does Not Do

This phase does not import MDB data.

This phase does not import IEC data.

This phase does not build maps.

This phase does not create IEC result tables.

This phase does not add API routes, cron jobs, scrapers, importers, or frontend access.

## Why MDB Is The Primary Future Boundary Source

The Municipal Demarcation Board is the official South African authority for municipal and ward demarcation data. Future OpenPulse boundary imports should use MDB as the primary source for:

- provinces where available in the MDB stack
- districts
- municipalities
- wards
- boundary version/year metadata

MDB data should be imported with source URL, source authority, source file, boundary year, dataset version, and attribution preserved.

## Why HDX Is Backup / Reference

HDX can be useful as a secondary or reference boundary source, especially when a packaged administrative boundary dataset is easier to inspect or compare. It should not override current MDB data unless a specific HDX dataset is verified as more appropriate for a particular analytical use case.

HDX records should retain license, source, source file, and version metadata.

## Why IEC Private GIS Is Optional

IEC private GIS endpoints may be useful later for official voting district or voting station workflows, but they are not required for the core geography foundation. Public MDB boundaries and controlled public file imports can support most ward, municipality, district, and province-level intelligence.

If private IEC GIS access is ever used, it should go through a documented adapter, cache policy, sync log, and compliance review.

## Source Authority And Source File Linkage

Every geography table includes:

- `source_authority_id`
- `source_file_id`
- `source_url`

These fields link geography records back to the Public Data Control Plane:

- `source_authority_profiles` identifies the authority and compliance posture.
- `source_files` identifies the exact controlled public data file.
- `source_url` preserves the original public source location.

This keeps future geography imports auditable and prevents anonymous spatial records from entering the intelligence layer.

## Version Fields

### `version_year`

Use `version_year` for the dataset or geography version year. For example, a 2020 MDB ward layer should use `version_year = 2020`.

### `boundary_year`

Use `boundary_year` in `geo_boundaries` for the year of the boundary geometry. This matters because ward and municipal boundaries can change between election cycles.

### `valid_from` and `valid_to`

Use `valid_from` and `valid_to` to represent the period when a geography record or boundary is valid. Do not overwrite old boundaries when a new demarcation cycle arrives. Add a new version instead.

## Boundary Storage

Canonical records store descriptive fields and centroids. Actual polygons live in `geo_boundaries`.

`geo_boundaries` supports:

- `geom geometry(MultiPolygon, 4326)`
- `simplified_geom geometry(MultiPolygon, 4326)`
- `centroid geometry(Point, 4326)`
- `area_sq_km`
- `checksum`
- source layer and source feature IDs

This allows OpenPulse to store precise boundaries and lightweight simplified boundaries for future read APIs.

## Voting Station Points

`geo_voting_stations` uses:

- `latitude`
- `longitude`
- `point geography(Point, 4326)`

Latitude and longitude checks prevent invalid coordinates. Voting stations remain optional until an authoritative public or permitted source is imported.

## RLS And Frontend Boundary

RLS is enabled on all geography tables.

No broad public policies are created.

The frontend does not access these tables directly in this phase. Future read APIs should be server-side and should only expose normalized, safe geography or analytical outputs needed by the product.

## Next Phase

The next implementation phase should import one small, controlled geography layer.

Recommended sequence:

1. Select one MDB boundary source file.
2. Register the file in `source_files`.
3. Build a local/admin-only parser.
4. Insert canonical geography records and `geo_boundaries`.
5. Validate geometry SRID, row counts, source attribution, and file hash.
6. Add read-only internal APIs only after the import path is proven.

Do not build frontend maps, Firecrawl automation, IEC private GIS integration, or election-night visualizations before the import path and validation trail are stable.
