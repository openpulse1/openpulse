# OpenPulse MDB Boundary Import v1

Date: 2026-05-15

## Purpose

The MDB Boundary Import v1 script proves the controlled public-data import workflow for one manually downloaded Municipal Demarcation Board boundary file.

This is a local/admin-only import path. It is not a frontend upload feature, not a public API, and not a scheduled job.

The importer connects the Public Data Control Plane to the Geography Boundary Foundation:

1. Register or reuse a file in `source_files`.
2. Create a `public_data_import_logs` row.
3. Parse a GeoJSON FeatureCollection.
4. Upsert canonical `geo_wards` or `geo_municipalities`.
5. Insert or update `geo_boundaries`.
6. Validate geometry and source linkage.
7. Mark the import log as completed, completed with warnings, or failed.

## Supported Formats

v1 supports GeoJSON only:

- `.geojson`
- `.json` containing a GeoJSON `FeatureCollection`

Shapefile is intentionally not supported in v1 because the repo does not currently include a Shapefile parser dependency. MDB/ArcGIS exports can usually be downloaded as GeoJSON, so GeoJSON is the safest first format.

## Supported Geo Types

v1 supports:

- `ward`
- `municipality`

It does not yet support province, district, voting district, or voting station imports.

## Required Environment Variables

The script uses server-side Supabase access only.

Required:

- `SUPABASE_SERVICE_ROLE_KEY`
- `SUPABASE_URL` or `NEXT_PUBLIC_SUPABASE_URL`

Do not print or commit these values. The script does not use browser auth, Clerk auth, client IDs, or cron secrets.

## Expected Command

The repo does not currently include `tsx` in `package.json`, so `package.json` is unchanged in this phase.

Use a local TypeScript runner such as `tsx` when available:

```bash
npx tsx scripts/public-data/import-mdb-boundary.ts \
  --file ./data/mdb/wards-2020.geojson \
  --geo-type ward \
  --source-authority mdb \
  --source-url "https://dataportal-mdb-sa.opendata.arcgis.com/datasets/e0223a825ea2481fa72220ad3204276b" \
  --dataset-name "MDB Wards 2020" \
  --dataset-year 2020 \
  --boundary-year 2020 \
  --downloaded-by "manual"
```

Optional:

```bash
  --source-layer "MDB_Wards_2020" \
  --dataset-version "2020"
```

A permanent package script can be added later if the project adopts `tsx` or another TypeScript script runner as a dependency.

## File Hash Behavior

The script calculates a SHA-256 hash of the local file.

If a `source_files` row already exists with the same hash:

- the existing file row is reused
- a duplicate `source_files` row is not created
- a new import log is still created against the existing file
- the import fails if the existing file belongs to a different source authority

## Source Files Behavior

For new files, the script inserts:

- `source_authority_id`
- `source_name`
- `source_url`
- `original_filename`
- `stored_filename`
- `storage_path`
- `file_format`
- `mime_type`
- `file_hash`
- `file_hash_algorithm = sha256`
- `file_size_bytes`
- `dataset_name`
- `dataset_year`
- `boundary_year`
- `downloaded_by`
- attribution/compliance fields copied from `source_authority_profiles`
- `import_status = pending`
- metadata containing CLI options and parser details

On successful or warning-completed import, the file status is updated to `parsed`. On failed import, it is updated to `failed`.

## Import Log Behavior

Before parsing, the script inserts a `public_data_import_logs` row:

- `import_type = mdb_boundary`
- `parser_name = import-mdb-boundary`
- `parser_version = 1`
- `status = started`

On success:

- `status = completed` or `completed_with_warnings`
- `completed_at` is set
- row counts are recorded
- validation summary is recorded

On failure:

- `status = failed`
- `completed_at` is set
- safe `error_summary` and `error_log` values are recorded
- secrets are not logged

## Field Mapping Assumptions

MDB field names can vary. v1 uses candidate fields.

### Ward

Ward number candidates:

- `WARDNO`
- `WARD_NO`
- `ward_number`
- `WardNumber`
- `ward_no`

Ward code candidates:

- `WARD_CODE`
- `WARDCODE`
- `ward_code`
- `MDB_CODE`

Municipality code candidates:

- `MUNICODE`
- `MUNI_CODE`
- `municipality_code`
- `CAT_B`
- `MDB_MUNICODE`

Municipality name candidates:

- `MUNINAME`
- `MUNI_NAME`
- `municipality_name`
- `MUNICIPALITY`

Province candidates:

- `PROVINCE`
- `PROV_NAME`
- `province_name`

### Municipality

Municipality code candidates:

- `MUNICODE`
- `MUNI_CODE`
- `municipality_code`
- `MDB_CODE`

Municipality name candidates:

- `MUNINAME`
- `MUNI_NAME`
- `municipality_name`
- `MUNICIPALITY`
- `NAME`

District code candidates:

- `DISTRICT_CODE`
- `DIST_CODE`
- `DC_CODE`

Province candidates:

- `PROVINCE`
- `PROV_NAME`
- `province_name`

Raw properties are stored in metadata for traceability.

## Geometry Handling

The script accepts `Polygon` and `MultiPolygon`.

`Polygon` is converted to `MultiPolygon` before sending it to PostGIS.

Geometry construction and validation happen inside the database helper function using:

- `ST_GeomFromGeoJSON`
- `ST_SetSRID(..., 4326)`
- `ST_Multi`
- `ST_IsValid`
- `ST_IsEmpty`
- `ST_SRID`
- `ST_PointOnSurface`
- `ST_Area(...::geography)`

`geo_boundaries.geom` stores the full `MultiPolygon`.

`geo_boundaries.centroid` is computed with PostGIS.

`area_sq_km` is computed through PostGIS where geometry is valid.

## Upsert Strategy

### Municipality

Primary match:

- `municipality_code + version_year`

Fallback match:

- `slug + version_year`

If neither is safe, a new municipality record is inserted.

### Ward

Primary match:

- `ward_code + version_year`

Fallback match:

- `municipality_id + ward_number + version_year`

If a parent municipality cannot be found, the ward can still be inserted with `municipality_id = null`. The parent names/codes are stored in metadata and the import is marked with warnings.

No fake province, district, or municipality records are created.

### Boundary

Before inserting a boundary, the helper checks for an existing boundary with:

- same `geo_type`
- same `geo_id`
- same `source_file_id`
- same `boundary_year`

If found, it updates the boundary instead of inserting a duplicate.

## Validation Checks

The importer validates:

- source authority exists
- source file is registered or safely reused
- import log is created
- file parses as a GeoJSON `FeatureCollection`
- at least one feature is read
- geometry is Polygon or MultiPolygon
- PostGIS SRID is 4326
- geometry is valid
- geometry is not empty
- source_file_id is linked on boundaries
- source_authority_id is linked on boundaries
- boundary_year or version_year exists
- all rows cannot fail silently

If all rows fail, the import log is marked `failed`.

## Local/Admin-Only Boundary

This script is not exposed through an API route.

It does not accept `client_id`.

It does not use `CRON_SECRET`.

It does not expose service-role keys.

It does not create frontend access to geography tables.

It should be run only by an operator with access to the local source file and server-side Supabase credentials.

## Known Limitations

- GeoJSON only.
- Ward and municipality only.
- No Shapefile support yet.
- No province/district auto-creation.
- No voting district or voting station import yet.
- No frontend/API read surface.
- No raw-file upload endpoint.
- No external download automation.
- No cron integration.

## What Comes Next

Recommended next phase:

1. Run the script against one manually downloaded MDB GeoJSON file in a controlled environment.
2. Review `source_files`, `public_data_import_logs`, `geo_wards` or `geo_municipalities`, and `geo_boundaries`.
3. Validate row counts and geometry metadata against the original file.
4. Add a small admin/local validation report if needed.
5. Only after this path is proven, add another controlled importer or read-only internal API.
