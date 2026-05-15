export type MdbBoundaryGeoType = 'ward' | 'municipality';

export type GeoJsonPolygon = {
  type: 'Polygon';
  coordinates: unknown;
  [key: string]: unknown;
};

export type GeoJsonMultiPolygon = {
  type: 'MultiPolygon';
  coordinates: unknown;
  [key: string]: unknown;
};

export type SupportedBoundaryGeometry = GeoJsonPolygon | GeoJsonMultiPolygon;

export type GeoJsonFeature = {
  type: 'Feature';
  id?: string | number;
  properties?: Record<string, unknown> | null;
  geometry?: unknown;
};

export type GeoJsonFeatureCollection = {
  type: 'FeatureCollection';
  features: GeoJsonFeature[];
};

export interface MdbBoundaryImportOptions {
  file: string;
  geoType: MdbBoundaryGeoType;
  sourceAuthority: string;
  sourceUrl: string;
  datasetName: string;
  datasetYear: number;
  boundaryYear: number;
  downloadedBy: string;
  sourceLayer?: string;
  datasetVersion?: string;
}

export interface MdbBoundaryImportCounters {
  rowsRead: number;
  rowsInserted: number;
  rowsUpdated: number;
  rowsRejected: number;
  rowsSkipped: number;
  warnings: string[];
}
