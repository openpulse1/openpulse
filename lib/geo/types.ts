export type GeoType =
  | 'province'
  | 'district'
  | 'municipality'
  | 'ward'
  | 'voting_district';

export type GeometryJson = {
  type: string;
  coordinates: unknown;
  crs?: unknown;
  bbox?: number[];
  [key: string]: unknown;
};

export type GeographyPoint = {
  type: 'Point';
  coordinates: [number, number];
  [key: string]: unknown;
};

type JsonRecord = Record<string, unknown>;

interface GeoSourceFields {
  source_authority_id: string | null;
  source_file_id: string | null;
  source_url: string | null;
  version_year: number | null;
  valid_from: string | null;
  valid_to: string | null;
  metadata: JsonRecord;
  created_at: string;
  updated_at: string;
}

export interface GeoProvince extends GeoSourceFields {
  id: string;
  name: string;
  slug: string;
  province_code: string | null;
  iso_code: string | null;
  centroid: GeometryJson | null;
}

export interface GeoDistrict extends GeoSourceFields {
  id: string;
  province_id: string | null;
  name: string;
  slug: string;
  district_code: string | null;
  district_type: string | null;
  centroid: GeometryJson | null;
}

export interface GeoMunicipality extends GeoSourceFields {
  id: string;
  province_id: string | null;
  district_id: string | null;
  name: string;
  slug: string;
  municipality_code: string | null;
  municipality_type: string | null;
  centroid: GeometryJson | null;
}

export interface GeoWard extends GeoSourceFields {
  id: string;
  province_id: string | null;
  district_id: string | null;
  municipality_id: string | null;
  ward_number: number | null;
  ward_code: string | null;
  centroid: GeometryJson | null;
}

export interface GeoVotingDistrict extends GeoSourceFields {
  id: string;
  province_id: string | null;
  district_id: string | null;
  municipality_id: string | null;
  ward_id: string | null;
  vd_number: string;
  vd_code: string | null;
  centroid: GeometryJson | null;
}

export interface GeoVotingStation extends GeoSourceFields {
  id: string;
  voting_district_id: string | null;
  station_id: string | null;
  name: string;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  point: GeographyPoint | GeometryJson | null;
  status: string | null;
}

export interface GeoBoundary {
  id: string;
  geo_type: GeoType;
  geo_id: string;
  source_authority_id: string | null;
  source_file_id: string | null;
  source_url: string | null;
  source_layer: string | null;
  source_feature_id: string | null;
  boundary_year: number | null;
  version_year: number | null;
  valid_from: string | null;
  valid_to: string | null;
  geom: GeometryJson | null;
  simplified_geom: GeometryJson | null;
  centroid: GeometryJson | null;
  area_sq_km: number | null;
  checksum: string | null;
  attribution_text: string | null;
  license_notes: string | null;
  metadata: JsonRecord;
  created_at: string;
  updated_at: string;
}
