-- OpenPulse Geography Boundary Foundation
-- Additive schema for canonical geography records and versioned PostGIS boundaries.

CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE geo_provinces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  province_code TEXT,
  iso_code TEXT,
  source_authority_id UUID REFERENCES source_authority_profiles(id) ON DELETE SET NULL,
  source_file_id UUID REFERENCES source_files(id) ON DELETE SET NULL,
  source_url TEXT,
  version_year INT,
  valid_from DATE,
  valid_to DATE,
  centroid geometry(Point, 4326),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT geo_provinces_name_not_empty
    CHECK (length(btrim(name)) > 0),
  CONSTRAINT geo_provinces_slug_not_empty
    CHECK (length(btrim(slug)) > 0)
);

COMMENT ON TABLE geo_provinces IS
  'Canonical province reference records for spatial political intelligence.';

CREATE INDEX idx_geo_provinces_slug ON geo_provinces(slug);
CREATE INDEX idx_geo_provinces_province_code ON geo_provinces(province_code);
CREATE INDEX idx_geo_provinces_iso_code ON geo_provinces(iso_code);
CREATE INDEX idx_geo_provinces_source_authority_id ON geo_provinces(source_authority_id);
CREATE INDEX idx_geo_provinces_source_file_id ON geo_provinces(source_file_id);
CREATE INDEX idx_geo_provinces_version_year ON geo_provinces(version_year);
CREATE INDEX idx_geo_provinces_centroid_gist ON geo_provinces USING GIST(centroid);

ALTER TABLE geo_provinces ENABLE ROW LEVEL SECURITY;

CREATE TRIGGER trigger_geo_provinces_updated_at
  BEFORE UPDATE ON geo_provinces
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE geo_districts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  province_id UUID REFERENCES geo_provinces(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  district_code TEXT,
  district_type TEXT,
  source_authority_id UUID REFERENCES source_authority_profiles(id) ON DELETE SET NULL,
  source_file_id UUID REFERENCES source_files(id) ON DELETE SET NULL,
  source_url TEXT,
  version_year INT,
  valid_from DATE,
  valid_to DATE,
  centroid geometry(Point, 4326),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT geo_districts_name_not_empty
    CHECK (length(btrim(name)) > 0),
  CONSTRAINT geo_districts_slug_not_empty
    CHECK (length(btrim(slug)) > 0)
);

COMMENT ON TABLE geo_districts IS
  'Canonical district reference records for spatial political intelligence.';

CREATE INDEX idx_geo_districts_province_id ON geo_districts(province_id);
CREATE INDEX idx_geo_districts_slug ON geo_districts(slug);
CREATE INDEX idx_geo_districts_district_code ON geo_districts(district_code);
CREATE INDEX idx_geo_districts_district_type ON geo_districts(district_type);
CREATE INDEX idx_geo_districts_source_authority_id ON geo_districts(source_authority_id);
CREATE INDEX idx_geo_districts_source_file_id ON geo_districts(source_file_id);
CREATE INDEX idx_geo_districts_version_year ON geo_districts(version_year);
CREATE INDEX idx_geo_districts_centroid_gist ON geo_districts USING GIST(centroid);

ALTER TABLE geo_districts ENABLE ROW LEVEL SECURITY;

CREATE TRIGGER trigger_geo_districts_updated_at
  BEFORE UPDATE ON geo_districts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE geo_municipalities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  province_id UUID REFERENCES geo_provinces(id) ON DELETE SET NULL,
  district_id UUID REFERENCES geo_districts(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  municipality_code TEXT,
  municipality_type TEXT,
  source_authority_id UUID REFERENCES source_authority_profiles(id) ON DELETE SET NULL,
  source_file_id UUID REFERENCES source_files(id) ON DELETE SET NULL,
  source_url TEXT,
  version_year INT,
  valid_from DATE,
  valid_to DATE,
  centroid geometry(Point, 4326),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT geo_municipalities_name_not_empty
    CHECK (length(btrim(name)) > 0),
  CONSTRAINT geo_municipalities_slug_not_empty
    CHECK (length(btrim(slug)) > 0)
);

COMMENT ON TABLE geo_municipalities IS
  'Canonical municipality reference records for municipal-level political intelligence.';

CREATE INDEX idx_geo_municipalities_province_id ON geo_municipalities(province_id);
CREATE INDEX idx_geo_municipalities_district_id ON geo_municipalities(district_id);
CREATE INDEX idx_geo_municipalities_slug ON geo_municipalities(slug);
CREATE INDEX idx_geo_municipalities_municipality_code ON geo_municipalities(municipality_code);
CREATE INDEX idx_geo_municipalities_municipality_type ON geo_municipalities(municipality_type);
CREATE INDEX idx_geo_municipalities_source_authority_id ON geo_municipalities(source_authority_id);
CREATE INDEX idx_geo_municipalities_source_file_id ON geo_municipalities(source_file_id);
CREATE INDEX idx_geo_municipalities_version_year ON geo_municipalities(version_year);
CREATE INDEX idx_geo_municipalities_centroid_gist ON geo_municipalities USING GIST(centroid);

ALTER TABLE geo_municipalities ENABLE ROW LEVEL SECURITY;

CREATE TRIGGER trigger_geo_municipalities_updated_at
  BEFORE UPDATE ON geo_municipalities
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE geo_wards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  province_id UUID REFERENCES geo_provinces(id) ON DELETE SET NULL,
  district_id UUID REFERENCES geo_districts(id) ON DELETE SET NULL,
  municipality_id UUID REFERENCES geo_municipalities(id) ON DELETE SET NULL,
  ward_number INT,
  ward_code TEXT,
  source_authority_id UUID REFERENCES source_authority_profiles(id) ON DELETE SET NULL,
  source_file_id UUID REFERENCES source_files(id) ON DELETE SET NULL,
  source_url TEXT,
  version_year INT,
  valid_from DATE,
  valid_to DATE,
  centroid geometry(Point, 4326),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT geo_wards_ward_number_positive_check
    CHECK (ward_number IS NULL OR ward_number > 0)
);

COMMENT ON TABLE geo_wards IS
  'Canonical ward reference records for ward-level political intelligence.';

CREATE INDEX idx_geo_wards_province_id ON geo_wards(province_id);
CREATE INDEX idx_geo_wards_district_id ON geo_wards(district_id);
CREATE INDEX idx_geo_wards_municipality_id ON geo_wards(municipality_id);
CREATE INDEX idx_geo_wards_ward_number ON geo_wards(ward_number);
CREATE INDEX idx_geo_wards_ward_code ON geo_wards(ward_code);
CREATE INDEX idx_geo_wards_source_authority_id ON geo_wards(source_authority_id);
CREATE INDEX idx_geo_wards_source_file_id ON geo_wards(source_file_id);
CREATE INDEX idx_geo_wards_version_year ON geo_wards(version_year);
CREATE INDEX idx_geo_wards_centroid_gist ON geo_wards USING GIST(centroid);

ALTER TABLE geo_wards ENABLE ROW LEVEL SECURITY;

CREATE TRIGGER trigger_geo_wards_updated_at
  BEFORE UPDATE ON geo_wards
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE geo_voting_districts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  province_id UUID REFERENCES geo_provinces(id) ON DELETE SET NULL,
  district_id UUID REFERENCES geo_districts(id) ON DELETE SET NULL,
  municipality_id UUID REFERENCES geo_municipalities(id) ON DELETE SET NULL,
  ward_id UUID REFERENCES geo_wards(id) ON DELETE SET NULL,
  vd_number TEXT NOT NULL,
  vd_code TEXT,
  source_authority_id UUID REFERENCES source_authority_profiles(id) ON DELETE SET NULL,
  source_file_id UUID REFERENCES source_files(id) ON DELETE SET NULL,
  source_url TEXT,
  version_year INT,
  valid_from DATE,
  valid_to DATE,
  centroid geometry(Point, 4326),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT geo_voting_districts_vd_number_not_empty
    CHECK (length(btrim(vd_number)) > 0)
);

COMMENT ON TABLE geo_voting_districts IS
  'Canonical voting district reference records for future IEC result joins.';

CREATE INDEX idx_geo_voting_districts_province_id ON geo_voting_districts(province_id);
CREATE INDEX idx_geo_voting_districts_district_id ON geo_voting_districts(district_id);
CREATE INDEX idx_geo_voting_districts_municipality_id ON geo_voting_districts(municipality_id);
CREATE INDEX idx_geo_voting_districts_ward_id ON geo_voting_districts(ward_id);
CREATE INDEX idx_geo_voting_districts_vd_number ON geo_voting_districts(vd_number);
CREATE INDEX idx_geo_voting_districts_vd_code ON geo_voting_districts(vd_code);
CREATE INDEX idx_geo_voting_districts_source_authority_id ON geo_voting_districts(source_authority_id);
CREATE INDEX idx_geo_voting_districts_source_file_id ON geo_voting_districts(source_file_id);
CREATE INDEX idx_geo_voting_districts_version_year ON geo_voting_districts(version_year);
CREATE INDEX idx_geo_voting_districts_centroid_gist ON geo_voting_districts USING GIST(centroid);

ALTER TABLE geo_voting_districts ENABLE ROW LEVEL SECURITY;

CREATE TRIGGER trigger_geo_voting_districts_updated_at
  BEFORE UPDATE ON geo_voting_districts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE geo_voting_stations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  voting_district_id UUID REFERENCES geo_voting_districts(id) ON DELETE SET NULL,
  station_id TEXT,
  name TEXT NOT NULL,
  address TEXT,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  point geography(Point, 4326),
  status TEXT,
  source_authority_id UUID REFERENCES source_authority_profiles(id) ON DELETE SET NULL,
  source_file_id UUID REFERENCES source_files(id) ON DELETE SET NULL,
  source_url TEXT,
  version_year INT,
  valid_from DATE,
  valid_to DATE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT geo_voting_stations_name_not_empty
    CHECK (length(btrim(name)) > 0),
  CONSTRAINT geo_voting_stations_latitude_check
    CHECK (latitude IS NULL OR (latitude >= -90 AND latitude <= 90)),
  CONSTRAINT geo_voting_stations_longitude_check
    CHECK (longitude IS NULL OR (longitude >= -180 AND longitude <= 180))
);

COMMENT ON TABLE geo_voting_stations IS
  'Canonical voting station point records for future IEC result and turnout analysis.';

CREATE INDEX idx_geo_voting_stations_voting_district_id ON geo_voting_stations(voting_district_id);
CREATE INDEX idx_geo_voting_stations_station_id ON geo_voting_stations(station_id);
CREATE INDEX idx_geo_voting_stations_status ON geo_voting_stations(status);
CREATE INDEX idx_geo_voting_stations_source_authority_id ON geo_voting_stations(source_authority_id);
CREATE INDEX idx_geo_voting_stations_source_file_id ON geo_voting_stations(source_file_id);
CREATE INDEX idx_geo_voting_stations_version_year ON geo_voting_stations(version_year);
CREATE INDEX idx_geo_voting_stations_point_gist ON geo_voting_stations USING GIST(point);

ALTER TABLE geo_voting_stations ENABLE ROW LEVEL SECURITY;

CREATE TRIGGER trigger_geo_voting_stations_updated_at
  BEFORE UPDATE ON geo_voting_stations
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE geo_boundaries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  geo_type TEXT NOT NULL,
  geo_id UUID NOT NULL,
  source_authority_id UUID REFERENCES source_authority_profiles(id) ON DELETE SET NULL,
  source_file_id UUID REFERENCES source_files(id) ON DELETE SET NULL,
  source_url TEXT,
  source_layer TEXT,
  source_feature_id TEXT,
  boundary_year INT,
  version_year INT,
  valid_from DATE,
  valid_to DATE,
  geom geometry(MultiPolygon, 4326),
  simplified_geom geometry(MultiPolygon, 4326),
  centroid geometry(Point, 4326),
  area_sq_km NUMERIC,
  checksum TEXT,
  attribution_text TEXT,
  license_notes TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT geo_boundaries_geo_type_check
    CHECK (geo_type IN ('province', 'district', 'municipality', 'ward', 'voting_district')),
  CONSTRAINT geo_boundaries_area_sq_km_check
    CHECK (area_sq_km IS NULL OR area_sq_km >= 0)
);

COMMENT ON TABLE geo_boundaries IS
  'Versioned spatial boundary geometry linked to canonical geography records and controlled source files.';

CREATE INDEX idx_geo_boundaries_geo_type ON geo_boundaries(geo_type);
CREATE INDEX idx_geo_boundaries_geo_id ON geo_boundaries(geo_id);
CREATE INDEX idx_geo_boundaries_source_authority_id ON geo_boundaries(source_authority_id);
CREATE INDEX idx_geo_boundaries_source_file_id ON geo_boundaries(source_file_id);
CREATE INDEX idx_geo_boundaries_source_layer ON geo_boundaries(source_layer);
CREATE INDEX idx_geo_boundaries_source_feature_id ON geo_boundaries(source_feature_id);
CREATE INDEX idx_geo_boundaries_boundary_year ON geo_boundaries(boundary_year);
CREATE INDEX idx_geo_boundaries_version_year ON geo_boundaries(version_year);
CREATE INDEX idx_geo_boundaries_checksum ON geo_boundaries(checksum);
CREATE INDEX idx_geo_boundaries_geom_gist ON geo_boundaries USING GIST(geom);
CREATE INDEX idx_geo_boundaries_simplified_geom_gist ON geo_boundaries USING GIST(simplified_geom);
CREATE INDEX idx_geo_boundaries_centroid_gist ON geo_boundaries USING GIST(centroid);

ALTER TABLE geo_boundaries ENABLE ROW LEVEL SECURITY;

CREATE TRIGGER trigger_geo_boundaries_updated_at
  BEFORE UPDATE ON geo_boundaries
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
