export type SourceAuthorityLevel = 1 | 2 | 3 | 4 | 5;

export type JsonRecord = Record<string, unknown>;

export interface SourceAuthorityProfile {
  id: string;
  source_name: string;
  source_slug: string;
  source_domain: string | null;
  source_type: string;
  authority_level: SourceAuthorityLevel;
  authority_label: string;
  jurisdiction: string | null;
  is_official: boolean;
  is_dataset: boolean;
  is_commentary: boolean;
  is_social: boolean;
  attribution_required: boolean;
  attribution_text: string | null;
  license_name: string | null;
  license_url: string | null;
  license_notes: string | null;
  commercial_use_notes: string | null;
  raw_retention_policy: string | null;
  scraping_allowed: boolean | null;
  automated_download_allowed: boolean | null;
  full_text_storage_allowed: boolean | null;
  raw_cache_allowed: boolean | null;
  notes: string | null;
  metadata: JsonRecord;
  created_at: string;
  updated_at: string;
}

export type SourceFileImportStatus =
  | 'pending'
  | 'parsed'
  | 'failed'
  | 'ignored'
  | 'archived';

export interface SourceFile {
  id: string;
  source_authority_id: string | null;
  source_name: string;
  source_url: string | null;
  original_filename: string;
  stored_filename: string | null;
  storage_path: string | null;
  file_format: string;
  mime_type: string | null;
  file_hash: string;
  file_hash_algorithm: string;
  file_size_bytes: number | null;
  dataset_name: string | null;
  dataset_version: string | null;
  dataset_year: number | null;
  election_type: string | null;
  election_year: number | null;
  boundary_year: number | null;
  source_date: string | null;
  downloaded_at: string;
  downloaded_by: string | null;
  attribution_text: string | null;
  license_notes: string | null;
  commercial_use_notes: string | null;
  raw_retention_policy: string | null;
  import_status: SourceFileImportStatus;
  metadata: JsonRecord;
  created_at: string;
  updated_at: string;
}

export type PublicDataImportStatus =
  | 'started'
  | 'completed'
  | 'failed'
  | 'completed_with_warnings';

export type PublicDataImportType =
  | 'iec_results'
  | 'iec_report'
  | 'mdb_boundary'
  | 'hdx_boundary'
  | 'reference_dataset'
  | (string & {});

export interface PublicDataImportLog {
  id: string;
  source_file_id: string;
  import_type: PublicDataImportType;
  parser_name: string | null;
  parser_version: string | null;
  started_at: string;
  completed_at: string | null;
  status: PublicDataImportStatus;
  rows_read: number;
  rows_inserted: number;
  rows_updated: number;
  rows_rejected: number;
  rows_skipped: number;
  error_log: string | null;
  error_summary: string | null;
  validation_summary: JsonRecord;
  metadata: JsonRecord;
  created_at: string;
}
