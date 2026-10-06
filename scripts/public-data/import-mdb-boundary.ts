import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import type {
  GeoJsonFeature,
  GeoJsonFeatureCollection,
  MdbBoundaryGeoType,
  MdbBoundaryImportCounters,
  MdbBoundaryImportOptions,
  SupportedBoundaryGeometry,
} from '../../lib/public-data/import-types';

const PARSER_NAME = 'import-mdb-boundary';
const PARSER_VERSION = '2';

type SourceAuthorityRow = {
  id: string;
  source_name: string;
  attribution_text: string | null;
  license_notes: string | null;
  commercial_use_notes: string | null;
  raw_retention_policy: string | null;
};

type SourceFileRow = {
  id: string;
  source_authority_id: string | null;
  file_hash: string;
};

type RpcImportResult = {
  geo_id?: string;
  boundary_id?: string;
  canonical_action?: 'insert' | 'update';
  boundary_action?: 'insert' | 'update';
  warnings?: string[];
  boundary_srid?: number;
  boundary_valid?: boolean;
  boundary_empty?: boolean;
  source_file_linked?: boolean;
  source_authority_linked?: boolean;
  has_boundary_or_version_year?: boolean;
  area_sq_km?: number;
};

function readArg(name: string, args: string[]): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) return undefined;
  return value;
}

function parseNumberArg(name: string, args: string[]): number | undefined {
  const value = readArg(name, args);
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : undefined;
}

function parseOptions(): MdbBoundaryImportOptions {
  const args = process.argv.slice(2);
  const file = readArg('file', args);
  const geoType = readArg('geo-type', args) as MdbBoundaryGeoType | undefined;
  const sourceAuthority = readArg('source-authority', args);
  const sourceUrl = readArg('source-url', args);
  const datasetName = readArg('dataset-name', args);
  const datasetYear = parseNumberArg('dataset-year', args);
  const boundaryYear = parseNumberArg('boundary-year', args);
  const downloadedBy = readArg('downloaded-by', args);
  const sourceLayer = readArg('source-layer', args);
  const datasetVersion = readArg('dataset-version', args);

  const missing = [
    ['file', file],
    ['geo-type', geoType],
    ['source-authority', sourceAuthority],
    ['source-url', sourceUrl],
    ['dataset-name', datasetName],
    ['dataset-year', datasetYear],
    ['boundary-year', boundaryYear],
    ['downloaded-by', downloadedBy],
  ].filter(([, value]) => value === undefined || value === '');

  if (missing.length > 0) {
    const missingArguments = missing.map(([name]) => `--${name}`).join(', ');
    throw new Error(`Missing required arguments: ${missingArguments}`);
  }

  if (geoType !== 'ward' && geoType !== 'municipality') {
    throw new Error('Unsupported --geo-type. Supported values: ward, municipality');
  }

  return {
    file: file!,
    geoType,
    sourceAuthority: sourceAuthority!,
    sourceUrl: sourceUrl!,
    datasetName: datasetName!,
    datasetYear: datasetYear!,
    boundaryYear: boundaryYear!,
    downloadedBy: downloadedBy!,
    sourceLayer,
    datasetVersion,
  };
}

function createSupabaseClient() {
  const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl) {
    throw new Error('SUPABASE_URL or NEXT_PUBLIC_SUPABASE_URL is required');
  }
  if (!serviceRoleKey) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY is required');
  }

  return createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

function hashJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function fileFormatFor(filePath: string): string {
  const ext = path.extname(filePath).replace('.', '').toLowerCase();
  return ext || 'unknown';
}

function mimeTypeFor(format: string): string | null {
  if (format === 'geojson') return 'application/geo+json';
  if (format === 'json') return 'application/json';
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function loadFeatureCollection(raw: unknown): GeoJsonFeatureCollection {
  if (!isRecord(raw) || raw.type !== 'FeatureCollection' || !Array.isArray(raw.features)) {
    throw new Error('Input file must be a GeoJSON FeatureCollection');
  }

  return raw as GeoJsonFeatureCollection;
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function getCandidate(properties: Record<string, unknown>, candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    const direct = properties[candidate];
    if (direct !== undefined && direct !== null && String(direct).trim() !== '') {
      return String(direct).trim();
    }
  }

  const normalized = new Map<string, unknown>();
  for (const [key, value] of Object.entries(properties)) {
    normalized.set(normalizeKey(key), value);
  }

  for (const candidate of candidates) {
    const value = normalized.get(normalizeKey(candidate));
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).trim();
    }
  }

  return undefined;
}

function parseInteger(value: string | undefined): number | null {
  if (!value) return null;
  const match = value.match(/\d+/);
  if (!match) return null;
  const parsed = Number(match[0]);
  return Number.isInteger(parsed) ? parsed : null;
}

function slugify(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-');
  let start = 0;
  let end = normalized.length;
  while (normalized[start] === '-') start += 1;
  while (normalized[end - 1] === '-') end -= 1;
  return normalized.slice(start, end).slice(0, 120);
}

function supportedGeometry(geometry: unknown): SupportedBoundaryGeometry | null {
  if (!isRecord(geometry)) return null;
  if (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon') return null;
  if (!('coordinates' in geometry)) return null;
  return geometry as SupportedBoundaryGeometry;
}

function asMultiPolygon(geometry: SupportedBoundaryGeometry) {
  if (geometry.type === 'MultiPolygon') return geometry;
  return {
    ...geometry,
    type: 'MultiPolygon' as const,
    coordinates: [geometry.coordinates],
  };
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/eyJ[a-zA-Z0-9._-]+/g, '[redacted]');
  return String(error).replace(/eyJ[a-zA-Z0-9._-]+/g, '[redacted]');
}

async function updateImportLog(
  supabase: ReturnType<typeof createSupabaseClient>,
  logId: string,
  payload: Record<string, unknown>
) {
  const { error } = await supabase
    .from('public_data_import_logs')
    .update(payload)
    .eq('id', logId);

  if (error) {
    console.error('[mdb-import] Failed to update import log:', error.message);
  }
}

async function updateSourceFileStatus(
  supabase: ReturnType<typeof createSupabaseClient>,
  sourceFileId: string,
  importStatus: 'parsed' | 'failed'
) {
  const { error } = await supabase
    .from('source_files')
    .update({ import_status: importStatus })
    .eq('id', sourceFileId);

  if (error) {
    console.error('[mdb-import] Failed to update source file status:', error.message);
  }
}

export function featureMapping(feature: GeoJsonFeature, geoType: MdbBoundaryGeoType) {
  const properties = isRecord(feature.properties) ? feature.properties : {};
  const sourceFeatureId = getCandidate(properties, ['OBJECTID', 'OBJECTID_1', 'FID', 'ID']);
  const provinceName = getCandidate(properties, ['PROVINCE', 'PROV_NAME', 'province_name', 'ProvinceName']);
  const districtCode = getCandidate(properties, ['DISTRICT_CODE', 'DIST_CODE', 'DC_CODE', 'DistrictMunicipalityCode']);

  if (geoType === 'ward') {
    const wardNumber = parseInteger(getCandidate(properties, ['WARDNO', 'WARD_NO', 'ward_number', 'WardNumber', 'ward_no']));
    const wardCode = getCandidate(properties, ['WARD_CODE', 'WARDCODE', 'ward_code', 'MDB_CODE', 'WardID', 'WardLabel']);
    const municipalityCode = getCandidate(properties, ['MUNICODE', 'MUNI_CODE', 'municipality_code', 'CAT_B', 'MDB_MUNICODE', 'LocalMunicipalityCode']);
    const municipalityName = getCandidate(properties, ['MUNINAME', 'MUNI_NAME', 'municipality_name', 'MUNICIPALITY', 'Municipali', 'MUNICNAME', 'LocalMunicipalityName']);

    return {
      sourceFeatureId,
      provinceName,
      districtCode,
      wardNumber,
      wardCode,
      municipalityCode,
      municipalityName,
      municipalityType: null,
      name: null,
      slug: null,
      rawProperties: properties,
    };
  }

  const municipalityCode = getCandidate(properties, ['MUNICODE', 'MUNI_CODE', 'municipality_code', 'MDB_CODE', 'CAT_B', 'LocalMunicipalityCode']);
  const municipalityName = getCandidate(properties, ['MUNINAME', 'MUNI_NAME', 'municipality_name', 'MUNICIPALITY', 'NAME', 'MUNICNAME', 'Municipali', 'LocalMunicipalityName']);
  if (municipalityCode === undefined) throw new Error('MUNICIPALITY_CODE_REQUIRED');
  const slugSeed = municipalityName || municipalityCode;

  return {
    sourceFeatureId,
    provinceName,
    districtCode,
    wardNumber: null,
    wardCode: null,
    municipalityCode,
    municipalityName,
    municipalityType: getCandidate(properties, ['CATEGORY', 'CAT', 'municipality_type', 'MUNI_TYPE']),
    name: municipalityName || municipalityCode || null,
    slug: slugSeed ? slugify(slugSeed) : null,
    rawProperties: properties,
  };
}

function validateRpcResult(result: RpcImportResult) {
  if (result.boundary_srid !== 4326) throw new Error('BOUNDARY_SRID_INVALID');
  if (result.boundary_valid !== true) throw new Error('BOUNDARY_GEOMETRY_INVALID');
  if (result.boundary_empty === true) throw new Error('BOUNDARY_GEOMETRY_EMPTY');
  if (result.source_file_linked !== true) throw new Error('BOUNDARY_SOURCE_FILE_MISSING');
  if (result.source_authority_linked !== true) throw new Error('BOUNDARY_SOURCE_AUTHORITY_MISSING');
  if (result.has_boundary_or_version_year !== true) throw new Error('BOUNDARY_YEAR_OR_VERSION_YEAR_MISSING');
}

async function main() {
  const options = parseOptions();
  const supabase = createSupabaseClient();
  const filePath = path.resolve(options.file);
  const fileBytes = await readFile(filePath);
  const fileHash = createHash('sha256').update(fileBytes).digest('hex');
  const format = fileFormatFor(filePath);

  if (format !== 'geojson' && format !== 'json') {
    throw new Error('Only GeoJSON files are supported');
  }

  const { data: authority, error: authorityError } = await supabase
    .from('source_authority_profiles')
    .select('id, source_name, attribution_text, license_notes, commercial_use_notes, raw_retention_policy')
    .eq('source_slug', options.sourceAuthority)
    .maybeSingle();

  if (authorityError) throw new Error(`SOURCE_AUTHORITY_LOOKUP_FAILED: ${authorityError.message}`);
  if (!authority) throw new Error(`SOURCE_AUTHORITY_MISSING: ${options.sourceAuthority}`);

  const sourceAuthority = authority as SourceAuthorityRow;

  const { data: existingFile, error: existingFileError } = await supabase
    .from('source_files')
    .select('id, source_authority_id, file_hash')
    .eq('file_hash', fileHash)
    .maybeSingle();

  if (existingFileError) throw new Error(`SOURCE_FILE_LOOKUP_FAILED: ${existingFileError.message}`);

  let sourceFile = existingFile as SourceFileRow | null;
  if (sourceFile && sourceFile.source_authority_id && sourceFile.source_authority_id !== sourceAuthority.id) {
    throw new Error('SOURCE_FILE_HASH_AUTHORITY_MISMATCH');
  }

  if (!sourceFile) {
    const { data: insertedFile, error: insertFileError } = await supabase
      .from('source_files')
      .insert({
        source_authority_id: sourceAuthority.id,
        source_name: sourceAuthority.source_name,
        source_url: options.sourceUrl,
        original_filename: path.basename(filePath),
        stored_filename: path.basename(filePath),
        storage_path: filePath,
        file_format: format,
        mime_type: mimeTypeFor(format),
        file_hash: fileHash,
        file_hash_algorithm: 'sha256',
        file_size_bytes: fileBytes.length,
        dataset_name: options.datasetName,
        dataset_version: options.datasetVersion ?? null,
        dataset_year: options.datasetYear,
        boundary_year: options.boundaryYear,
        downloaded_by: options.downloadedBy,
        attribution_text: sourceAuthority.attribution_text,
        license_notes: sourceAuthority.license_notes,
        commercial_use_notes: sourceAuthority.commercial_use_notes,
        raw_retention_policy: sourceAuthority.raw_retention_policy,
        import_status: 'pending',
        metadata: {
          cli_options: options,
          parser_name: PARSER_NAME,
          parser_version: PARSER_VERSION,
        },
      })
      .select('id, source_authority_id, file_hash')
      .single();

    if (insertFileError) throw new Error(`SOURCE_FILE_INSERT_FAILED: ${insertFileError.message}`);
    sourceFile = insertedFile as SourceFileRow;
  }

  const { data: logRow, error: logError } = await supabase
    .from('public_data_import_logs')
    .insert({
      source_file_id: sourceFile.id,
      import_type: 'mdb_boundary',
      parser_name: PARSER_NAME,
      parser_version: PARSER_VERSION,
      status: 'started',
      metadata: {
        cli_options: options,
        source_file_reused: Boolean(existingFile),
      },
    })
    .select('id')
    .single();

  if (logError) throw new Error(`IMPORT_LOG_CREATE_FAILED: ${logError.message}`);

  const importLogId = String(logRow.id);
  const counters: MdbBoundaryImportCounters = {
    rowsRead: 0,
    rowsInserted: 0,
    rowsUpdated: 0,
    rowsRejected: 0,
    rowsSkipped: 0,
    warnings: [],
  };

  try {
    const raw = JSON.parse(fileBytes.toString('utf8')) as unknown;
    const collection = loadFeatureCollection(raw);

    if (collection.features.length === 0) {
      throw new Error('FEATURE_COLLECTION_EMPTY');
    }

    for (const feature of collection.features) {
      counters.rowsRead += 1;

      try {
        const geometry = supportedGeometry(feature.geometry);
        if (!geometry) throw new Error('UNSUPPORTED_OR_MISSING_GEOMETRY');

        const multiPolygon = asMultiPolygon(geometry);
        const mapped = featureMapping(feature, options.geoType);

        if (options.geoType === 'municipality' && !mapped.name) {
          throw new Error('MUNICIPALITY_NAME_OR_CODE_REQUIRED');
        }

        const metadata = {
          dataset_name: options.datasetName,
          dataset_year: options.datasetYear,
          boundary_year: options.boundaryYear,
          source_authority: options.sourceAuthority,
          source_feature_id: mapped.sourceFeatureId ?? feature.id ?? null,
          raw_properties: mapped.rawProperties,
          mapped_fields: {
            province_name: mapped.provinceName ?? null,
            district_code: mapped.districtCode ?? null,
            municipality_code: mapped.municipalityCode ?? null,
            municipality_name: mapped.municipalityName ?? null,
            ward_number: mapped.wardNumber ?? null,
            ward_code: mapped.wardCode ?? null,
          },
        };

        const { data: rpcData, error: rpcError } = await supabase.rpc('import_mdb_boundary_feature', {
          p_geo_type: options.geoType,
          p_source_authority_id: sourceAuthority.id,
          p_source_file_id: sourceFile.id,
          p_source_url: options.sourceUrl,
          p_source_layer: options.sourceLayer ?? options.datasetName,
          p_source_feature_id: mapped.sourceFeatureId ?? (feature.id ? String(feature.id) : null),
          p_boundary_year: options.boundaryYear,
          p_version_year: options.datasetYear,
          p_geometry: multiPolygon,
          p_feature_checksum: hashJson(multiPolygon),
          p_attribution_text: sourceAuthority.attribution_text,
          p_license_notes: sourceAuthority.license_notes,
          p_metadata: metadata,
          p_name: mapped.name,
          p_slug: mapped.slug,
          p_municipality_code: mapped.municipalityCode ?? null,
          p_municipality_name: mapped.municipalityName ?? null,
          p_municipality_type: mapped.municipalityType,
          p_ward_number: mapped.wardNumber,
          p_ward_code: mapped.wardCode ?? null,
          p_province_name: mapped.provinceName ?? null,
          p_district_code: mapped.districtCode ?? null,
        });

        if (rpcError) throw new Error(`FEATURE_IMPORT_FAILED: ${rpcError.message}`);

        const result = rpcData as RpcImportResult;
        validateRpcResult(result);

        if (result.canonical_action === 'insert') counters.rowsInserted += 1;
        if (result.canonical_action === 'update') counters.rowsUpdated += 1;
        if (result.boundary_action === 'insert') counters.rowsInserted += 1;
        if (result.boundary_action === 'update') counters.rowsUpdated += 1;

        if (Array.isArray(result.warnings) && result.warnings.length > 0) {
          counters.warnings.push(...result.warnings.map((warning) => `feature ${counters.rowsRead}: ${warning}`));
        }
      } catch (featureError) {
        counters.rowsRejected += 1;
        counters.warnings.push(`feature ${counters.rowsRead}: ${safeErrorMessage(featureError)}`);
      }
    }

    if (counters.rowsRead === 0) {
      throw new Error('NO_ROWS_READ');
    }

    if (counters.rowsRejected === counters.rowsRead) {
      throw new Error('ALL_ROWS_FAILED');
    }

    const status = counters.warnings.length > 0 || counters.rowsRejected > 0
      ? 'completed_with_warnings'
      : 'completed';

    await updateImportLog(supabase, importLogId, {
      status,
      completed_at: new Date().toISOString(),
      rows_read: counters.rowsRead,
      rows_inserted: counters.rowsInserted,
      rows_updated: counters.rowsUpdated,
      rows_rejected: counters.rowsRejected,
      rows_skipped: counters.rowsSkipped,
      validation_summary: {
        geometry_srid: 4326,
        checked_geometry_validity: true,
        required_source_file_id: true,
        required_source_authority_id: true,
        required_boundary_or_version_year: true,
        warnings: counters.warnings.slice(0, 100),
      },
    });

    await updateSourceFileStatus(supabase, sourceFile.id, 'parsed');

    console.log('[mdb-import] Import complete');
    console.log(JSON.stringify({
      status,
      source_file_id: sourceFile.id,
      import_log_id: importLogId,
      geo_type: options.geoType,
      rows_read: counters.rowsRead,
      rows_inserted: counters.rowsInserted,
      rows_updated: counters.rowsUpdated,
      rows_rejected: counters.rowsRejected,
      rows_skipped: counters.rowsSkipped,
      warning_count: counters.warnings.length,
    }, null, 2));

    if (counters.warnings.length > 0) {
      console.log('[mdb-import] Warnings');
      for (const warning of counters.warnings.slice(0, 25)) {
        console.log(`- ${warning}`);
      }
      if (counters.warnings.length > 25) {
        console.log(`- ${counters.warnings.length - 25} additional warnings omitted`);
      }
    }
    process.exitCode = counters.rowsRejected > 0 ? 3 : 0;
  } catch (error) {
    const safeMessage = safeErrorMessage(error);
    await updateImportLog(supabase, importLogId, {
      status: 'failed',
      completed_at: new Date().toISOString(),
      rows_read: counters.rowsRead,
      rows_inserted: counters.rowsInserted,
      rows_updated: counters.rowsUpdated,
      rows_rejected: counters.rowsRejected,
      rows_skipped: counters.rowsSkipped,
      error_summary: safeMessage,
      error_log: safeMessage,
      validation_summary: {
        warnings: counters.warnings.slice(0, 100),
      },
    });
    await updateSourceFileStatus(supabase, sourceFile.id, 'failed');
    throw error;
  }
}

const invokedDirectly = process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  main().catch((error) => {
    console.error('[mdb-import] Import failed:', safeErrorMessage(error));
    process.exitCode = 1;
  });
}
