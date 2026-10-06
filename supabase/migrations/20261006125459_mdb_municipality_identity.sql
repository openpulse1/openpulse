-- Official municipality codes and dataset vintages define municipality identity.
-- Same-name municipalities must never replace each other during boundary imports.
CREATE UNIQUE INDEX idx_geo_municipalities_code_vintage_unique
  ON public.geo_municipalities (municipality_code, version_year) NULLS NOT DISTINCT
  WHERE municipality_code IS NOT NULL;

CREATE OR REPLACE FUNCTION public.import_mdb_boundary_feature(
  p_geo_type TEXT,
  p_source_authority_id UUID,
  p_source_file_id UUID,
  p_source_url TEXT,
  p_source_layer TEXT,
  p_source_feature_id TEXT,
  p_boundary_year INT,
  p_version_year INT,
  p_geometry JSONB,
  p_feature_checksum TEXT,
  p_attribution_text TEXT,
  p_license_notes TEXT,
  p_metadata JSONB,
  p_name TEXT DEFAULT NULL,
  p_slug TEXT DEFAULT NULL,
  p_municipality_code TEXT DEFAULT NULL,
  p_municipality_name TEXT DEFAULT NULL,
  p_municipality_type TEXT DEFAULT NULL,
  p_ward_number INT DEFAULT NULL,
  p_ward_code TEXT DEFAULT NULL,
  p_province_name TEXT DEFAULT NULL,
  p_district_code TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
  v_geom geometry(MultiPolygon, 4326);
  v_centroid geometry(Point, 4326);
  v_area_sq_km NUMERIC;
  v_geo_id UUID;
  v_boundary_id UUID;
  v_parent_municipality_id UUID;
  v_canonical_action TEXT;
  v_boundary_action TEXT;
  v_name TEXT;
  v_slug TEXT;
  v_municipality_code TEXT;
  v_warnings TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF p_geo_type NOT IN ('ward', 'municipality') THEN
    RAISE EXCEPTION 'UNSUPPORTED_GEO_TYPE';
  END IF;

  IF p_source_authority_id IS NULL OR p_source_file_id IS NULL THEN
    RAISE EXCEPTION 'SOURCE_LINKAGE_REQUIRED';
  END IF;

  IF p_geometry IS NULL THEN
    RAISE EXCEPTION 'GEOMETRY_REQUIRED';
  END IF;

  v_geom := ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON(p_geometry::TEXT), 4326));

  IF ST_IsEmpty(v_geom) THEN
    RAISE EXCEPTION 'EMPTY_GEOMETRY';
  END IF;

  IF NOT ST_IsValid(v_geom) THEN
    RAISE EXCEPTION 'INVALID_GEOMETRY';
  END IF;

  IF ST_SRID(v_geom) <> 4326 THEN
    RAISE EXCEPTION 'INVALID_SRID';
  END IF;

  v_centroid := ST_PointOnSurface(v_geom);
  v_area_sq_km := ST_Area(v_geom::geography) / 1000000.0;

  v_municipality_code := NULLIF(btrim(p_municipality_code), '');

  IF p_geo_type = 'municipality' THEN
    IF v_municipality_code IS NULL THEN
      RAISE EXCEPTION 'MUNICIPALITY_CODE_REQUIRED';
    END IF;

    -- Serialize repeat imports of one official identity without locking names.
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'mdb-municipality:' || v_municipality_code || ':' || COALESCE(p_version_year::text, 'unknown'), 0
    ));
    v_name := COALESCE(NULLIF(btrim(p_name), ''), NULLIF(btrim(p_municipality_name), ''), NULLIF(btrim(p_municipality_code), ''));
    v_slug := COALESCE(NULLIF(btrim(p_slug), ''), lower(regexp_replace(COALESCE(v_name, gen_random_uuid()::TEXT), '[^a-zA-Z0-9]+', '-', 'g')));

    IF v_name IS NULL THEN
      RAISE EXCEPTION 'MUNICIPALITY_NAME_OR_CODE_REQUIRED';
    END IF;

    SELECT id INTO v_geo_id
    FROM geo_municipalities
    WHERE municipality_code = v_municipality_code
      AND version_year IS NOT DISTINCT FROM p_version_year;

    IF v_geo_id IS NULL THEN
      INSERT INTO geo_municipalities (
        name,
        slug,
        municipality_code,
        municipality_type,
        source_authority_id,
        source_file_id,
        source_url,
        version_year,
        centroid,
        metadata
      ) VALUES (
        v_name,
        v_slug,
        v_municipality_code,
        NULLIF(btrim(p_municipality_type), ''),
        p_source_authority_id,
        p_source_file_id,
        p_source_url,
        p_version_year,
        v_centroid,
        COALESCE(p_metadata, '{}'::jsonb)
      )
      RETURNING id INTO v_geo_id;

      v_canonical_action := 'insert';
    ELSE
      UPDATE geo_municipalities
      SET
        name = v_name,
        slug = v_slug,
        municipality_code = v_municipality_code,
        municipality_type = COALESCE(NULLIF(btrim(p_municipality_type), ''), municipality_type),
        source_authority_id = p_source_authority_id,
        source_file_id = p_source_file_id,
        source_url = p_source_url,
        version_year = p_version_year,
        centroid = v_centroid,
        metadata = metadata || COALESCE(p_metadata, '{}'::jsonb)
      WHERE id = v_geo_id;

      v_canonical_action := 'update';
    END IF;
  ELSE
    IF v_municipality_code IS NOT NULL THEN
      SELECT id INTO v_parent_municipality_id
      FROM geo_municipalities
      WHERE municipality_code = v_municipality_code
        AND version_year IS NOT DISTINCT FROM p_version_year
      ORDER BY created_at ASC
      LIMIT 1;
    END IF;

    IF v_parent_municipality_id IS NULL THEN
      v_warnings := array_append(v_warnings, 'MUNICIPALITY_PARENT_NOT_FOUND');
    END IF;

    IF p_ward_code IS NOT NULL AND btrim(p_ward_code) <> '' THEN
      SELECT id INTO v_geo_id
      FROM geo_wards
      WHERE ward_code = p_ward_code
        AND version_year IS NOT DISTINCT FROM p_version_year
      ORDER BY created_at ASC
      LIMIT 1;
    END IF;

    IF v_geo_id IS NULL AND v_parent_municipality_id IS NOT NULL AND p_ward_number IS NOT NULL THEN
      SELECT id INTO v_geo_id
      FROM geo_wards
      WHERE municipality_id = v_parent_municipality_id
        AND ward_number = p_ward_number
        AND version_year IS NOT DISTINCT FROM p_version_year
      ORDER BY created_at ASC
      LIMIT 1;
    END IF;

    IF v_geo_id IS NULL THEN
      IF p_ward_code IS NULL AND (v_parent_municipality_id IS NULL OR p_ward_number IS NULL) THEN
        v_warnings := array_append(v_warnings, 'WEAK_WARD_MATCH_INSERTED');
      END IF;

      INSERT INTO geo_wards (
        municipality_id,
        ward_number,
        ward_code,
        source_authority_id,
        source_file_id,
        source_url,
        version_year,
        centroid,
        metadata
      ) VALUES (
        v_parent_municipality_id,
        p_ward_number,
        NULLIF(btrim(p_ward_code), ''),
        p_source_authority_id,
        p_source_file_id,
        p_source_url,
        p_version_year,
        v_centroid,
        COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object(
          'municipality_code', p_municipality_code,
          'municipality_name', p_municipality_name,
          'province_name', p_province_name,
          'district_code', p_district_code
        )
      )
      RETURNING id INTO v_geo_id;

      v_canonical_action := 'insert';
    ELSE
      UPDATE geo_wards
      SET
        municipality_id = COALESCE(v_parent_municipality_id, municipality_id),
        ward_number = COALESCE(p_ward_number, ward_number),
        ward_code = COALESCE(NULLIF(btrim(p_ward_code), ''), ward_code),
        source_authority_id = p_source_authority_id,
        source_file_id = p_source_file_id,
        source_url = p_source_url,
        version_year = p_version_year,
        centroid = v_centroid,
        metadata = metadata || COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object(
          'municipality_code', p_municipality_code,
          'municipality_name', p_municipality_name,
          'province_name', p_province_name,
          'district_code', p_district_code
        )
      WHERE id = v_geo_id;

      v_canonical_action := 'update';
    END IF;
  END IF;

  SELECT id INTO v_boundary_id
  FROM geo_boundaries
  WHERE geo_type = p_geo_type
    AND geo_id = v_geo_id
    AND source_file_id = p_source_file_id
    AND boundary_year IS NOT DISTINCT FROM p_boundary_year
  ORDER BY created_at ASC
  LIMIT 1;

  IF v_boundary_id IS NULL THEN
    INSERT INTO geo_boundaries (
      geo_type,
      geo_id,
      source_authority_id,
      source_file_id,
      source_url,
      source_layer,
      source_feature_id,
      boundary_year,
      version_year,
      geom,
      centroid,
      area_sq_km,
      checksum,
      attribution_text,
      license_notes,
      metadata
    ) VALUES (
      p_geo_type,
      v_geo_id,
      p_source_authority_id,
      p_source_file_id,
      p_source_url,
      p_source_layer,
      p_source_feature_id,
      p_boundary_year,
      p_version_year,
      v_geom,
      v_centroid,
      v_area_sq_km,
      p_feature_checksum,
      p_attribution_text,
      p_license_notes,
      COALESCE(p_metadata, '{}'::jsonb)
    )
    RETURNING id INTO v_boundary_id;

    v_boundary_action := 'insert';
  ELSE
    UPDATE geo_boundaries
    SET
      source_authority_id = p_source_authority_id,
      source_url = p_source_url,
      source_layer = p_source_layer,
      source_feature_id = p_source_feature_id,
      boundary_year = p_boundary_year,
      version_year = p_version_year,
      geom = v_geom,
      centroid = v_centroid,
      area_sq_km = v_area_sq_km,
      checksum = p_feature_checksum,
      attribution_text = p_attribution_text,
      license_notes = p_license_notes,
      metadata = metadata || COALESCE(p_metadata, '{}'::jsonb)
    WHERE id = v_boundary_id;

    v_boundary_action := 'update';
  END IF;

  RETURN jsonb_build_object(
    'geo_id', v_geo_id,
    'boundary_id', v_boundary_id,
    'canonical_action', v_canonical_action,
    'boundary_action', v_boundary_action,
    'warnings', to_jsonb(v_warnings),
    'boundary_srid', ST_SRID(v_geom),
    'boundary_valid', ST_IsValid(v_geom),
    'boundary_empty', ST_IsEmpty(v_geom),
    'source_file_linked', p_source_file_id IS NOT NULL,
    'source_authority_linked', p_source_authority_id IS NOT NULL,
    'has_boundary_or_version_year', p_boundary_year IS NOT NULL OR p_version_year IS NOT NULL,
    'area_sq_km', v_area_sq_km
  );
END;
$$;

REVOKE ALL ON FUNCTION public.import_mdb_boundary_feature(
  TEXT,
  UUID,
  UUID,
  TEXT,
  TEXT,
  TEXT,
  INT,
  INT,
  JSONB,
  TEXT,
  TEXT,
  TEXT,
  JSONB,
  TEXT,
  TEXT,
  TEXT,
  TEXT,
  TEXT,
  INT,
  TEXT,
  TEXT,
  TEXT
) FROM PUBLIC;

REVOKE EXECUTE ON FUNCTION public.import_mdb_boundary_feature(
  TEXT,
  UUID,
  UUID,
  TEXT,
  TEXT,
  TEXT,
  INT,
  INT,
  JSONB,
  TEXT,
  TEXT,
  TEXT,
  JSONB,
  TEXT,
  TEXT,
  TEXT,
  TEXT,
  TEXT,
  INT,
  TEXT,
  TEXT,
  TEXT
) FROM anon;

REVOKE EXECUTE ON FUNCTION public.import_mdb_boundary_feature(
  TEXT,
  UUID,
  UUID,
  TEXT,
  TEXT,
  TEXT,
  INT,
  INT,
  JSONB,
  TEXT,
  TEXT,
  TEXT,
  JSONB,
  TEXT,
  TEXT,
  TEXT,
  TEXT,
  TEXT,
  INT,
  TEXT,
  TEXT,
  TEXT
) FROM authenticated;

GRANT EXECUTE ON FUNCTION public.import_mdb_boundary_feature(
  TEXT,
  UUID,
  UUID,
  TEXT,
  TEXT,
  TEXT,
  INT,
  INT,
  JSONB,
  TEXT,
  TEXT,
  TEXT,
  JSONB,
  TEXT,
  TEXT,
  TEXT,
  TEXT,
  TEXT,
  INT,
  TEXT,
  TEXT,
  TEXT
) TO service_role;
