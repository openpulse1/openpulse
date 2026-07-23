-- OpenPulse Public Data Control Plane
-- Additive schema for source authority, controlled public-data files, and import audit logs.

CREATE TABLE source_authority_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_name TEXT NOT NULL,
  source_slug TEXT NOT NULL,
  source_domain TEXT,
  source_type TEXT NOT NULL,
  authority_level INT NOT NULL,
  authority_label TEXT NOT NULL,
  jurisdiction TEXT,
  is_official BOOLEAN NOT NULL DEFAULT false,
  is_dataset BOOLEAN NOT NULL DEFAULT false,
  is_commentary BOOLEAN NOT NULL DEFAULT false,
  is_social BOOLEAN NOT NULL DEFAULT false,
  attribution_required BOOLEAN NOT NULL DEFAULT true,
  attribution_text TEXT,
  license_name TEXT,
  license_url TEXT,
  license_notes TEXT,
  commercial_use_notes TEXT,
  raw_retention_policy TEXT,
  scraping_allowed BOOLEAN,
  automated_download_allowed BOOLEAN,
  full_text_storage_allowed BOOLEAN,
  raw_cache_allowed BOOLEAN,
  notes TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT source_authority_profiles_source_slug_key UNIQUE (source_slug),
  CONSTRAINT source_authority_profiles_authority_level_check
    CHECK (authority_level BETWEEN 1 AND 5),
  CONSTRAINT source_authority_profiles_source_name_not_empty
    CHECK (length(btrim(source_name)) > 0),
  CONSTRAINT source_authority_profiles_source_slug_not_empty
    CHECK (length(btrim(source_slug)) > 0),
  CONSTRAINT source_authority_profiles_source_type_not_empty
    CHECK (length(btrim(source_type)) > 0)
);

COMMENT ON TABLE source_authority_profiles IS
  'Canonical source authority, attribution, and compliance metadata for public data and future imports.';

CREATE INDEX idx_source_authority_profiles_source_domain
  ON source_authority_profiles(source_domain);
CREATE INDEX idx_source_authority_profiles_source_type
  ON source_authority_profiles(source_type);
CREATE INDEX idx_source_authority_profiles_authority_level
  ON source_authority_profiles(authority_level);
CREATE INDEX idx_source_authority_profiles_is_official
  ON source_authority_profiles(is_official);
CREATE INDEX idx_source_authority_profiles_is_dataset
  ON source_authority_profiles(is_dataset);

ALTER TABLE source_authority_profiles ENABLE ROW LEVEL SECURITY;

CREATE TRIGGER trigger_source_authority_profiles_updated_at
  BEFORE UPDATE ON source_authority_profiles
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

INSERT INTO source_authority_profiles (
  source_name,
  source_slug,
  source_domain,
  source_type,
  authority_level,
  authority_label,
  jurisdiction,
  is_official,
  is_dataset,
  is_commentary,
  is_social,
  attribution_required,
  attribution_text,
  license_notes,
  commercial_use_notes,
  raw_retention_policy,
  scraping_allowed,
  automated_download_allowed,
  full_text_storage_allowed,
  raw_cache_allowed,
  notes
) VALUES
(
  'Electoral Commission of South Africa',
  'iec',
  'elections.org.za',
  'official_election_authority',
  1,
  'Official primary source',
  'South Africa',
  true,
  true,
  false,
  false,
  true,
  'Source: Electoral Commission of South Africa. Derived by OpenPulse from publicly available IEC election data.',
  'Public IEC result downloads are official election data, but public availability does not automatically mean unrestricted commercial reuse. Preserve attribution and do not imply IEC endorsement.',
  'Private IEC API access may be commercially restricted. Public downloads should be used with attribution, controlled raw retention, and transformed analytical outputs.',
  'Controlled internal archive. Do not expose raw files directly in the product unless permitted.',
  false,
  false,
  false,
  true,
  'Primary source for official election results and public election reports. Use manual download first until terms and automation boundaries are clear.'
),
(
  'Municipal Demarcation Board',
  'mdb',
  'demarcation.org.za',
  'official_boundary_authority',
  1,
  'Official primary source',
  'South Africa',
  true,
  true,
  false,
  false,
  true,
  'Source: Municipal Demarcation Board. Derived by OpenPulse from publicly available MDB boundary data.',
  'MDB boundary data should be imported with dataset version, source URL, attribution, and boundary year.',
  'Treat as official boundary data. Verify dataset-specific terms before automated download or redistribution.',
  'Controlled internal archive with source URL, dataset version, file hash, and import metadata.',
  false,
  false,
  false,
  true,
  'Primary source for South African municipal, ward, and demarcation boundary data.'
),
(
  'Humanitarian Data Exchange',
  'hdx',
  'data.humdata.org',
  'boundary_reference_dataset',
  2,
  'Structured dataset reference',
  'International / South Africa reference',
  false,
  true,
  false,
  false,
  true,
  'Source: Humanitarian Data Exchange. Used by OpenPulse as backup/reference boundary data where appropriate.',
  'Dataset-specific license must be checked before use. HDX may republish boundary data sourced from official providers.',
  'Use as secondary/reference data unless a specific HDX dataset is verified as suitable for OpenPulse use.',
  'Controlled internal archive. Preserve license, source, and dataset version.',
  false,
  false,
  false,
  true,
  'Secondary/reference boundary source. Do not override current MDB official data unless justified.'
),
(
  'OpenUpSA',
  'openupsa',
  'openup.org.za',
  'civic_technology_reference',
  4,
  'Reference implementation / civic technology',
  'South Africa',
  false,
  false,
  false,
  false,
  true,
  'Source/reference: OpenUpSA. OpenPulse may use OpenUpSA public code and documentation as architectural reference where licensing permits.',
  'OpenUpSA elections-api code is public and should be reviewed according to its repository license. Underlying election data remains IEC-derived.',
  'Use as reference implementation only. Do not depend on hosted services or treat OpenUpSA as authoritative source of election results.',
  'Do not store as primary data source. Preserve repository URL and license notes if implementation concepts are reused.',
  false,
  false,
  false,
  false,
  'Reference implementation for election data parsing/API design. Verify all election data against official IEC public downloads.'
)
ON CONFLICT (source_slug) DO UPDATE SET
  source_name = EXCLUDED.source_name,
  source_domain = EXCLUDED.source_domain,
  source_type = EXCLUDED.source_type,
  authority_level = EXCLUDED.authority_level,
  authority_label = EXCLUDED.authority_label,
  jurisdiction = EXCLUDED.jurisdiction,
  is_official = EXCLUDED.is_official,
  is_dataset = EXCLUDED.is_dataset,
  is_commentary = EXCLUDED.is_commentary,
  is_social = EXCLUDED.is_social,
  attribution_required = EXCLUDED.attribution_required,
  attribution_text = EXCLUDED.attribution_text,
  license_notes = EXCLUDED.license_notes,
  commercial_use_notes = EXCLUDED.commercial_use_notes,
  raw_retention_policy = EXCLUDED.raw_retention_policy,
  scraping_allowed = EXCLUDED.scraping_allowed,
  automated_download_allowed = EXCLUDED.automated_download_allowed,
  full_text_storage_allowed = EXCLUDED.full_text_storage_allowed,
  raw_cache_allowed = EXCLUDED.raw_cache_allowed,
  notes = EXCLUDED.notes,
  updated_at = now();

CREATE TABLE source_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_authority_id UUID REFERENCES source_authority_profiles(id) ON DELETE SET NULL,
  source_name TEXT NOT NULL,
  source_url TEXT,
  original_filename TEXT NOT NULL,
  stored_filename TEXT,
  storage_path TEXT,
  file_format TEXT NOT NULL,
  mime_type TEXT,
  file_hash TEXT NOT NULL,
  file_hash_algorithm TEXT NOT NULL DEFAULT 'sha256',
  file_size_bytes BIGINT,
  dataset_name TEXT,
  dataset_version TEXT,
  dataset_year INT,
  election_type TEXT,
  election_year INT,
  boundary_year INT,
  source_date DATE,
  downloaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  downloaded_by TEXT,
  attribution_text TEXT,
  license_notes TEXT,
  commercial_use_notes TEXT,
  raw_retention_policy TEXT,
  import_status TEXT NOT NULL DEFAULT 'pending',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT source_files_import_status_check
    CHECK (import_status IN ('pending', 'parsed', 'failed', 'ignored', 'archived')),
  CONSTRAINT source_files_file_hash_not_empty
    CHECK (length(btrim(file_hash)) > 0),
  CONSTRAINT source_files_original_filename_not_empty
    CHECK (length(btrim(original_filename)) > 0),
  CONSTRAINT source_files_file_format_not_empty
    CHECK (length(btrim(file_format)) > 0)
);

COMMENT ON TABLE source_files IS
  'Controlled registry of downloaded public data files. Raw files are not product-facing and should be used for audit/import reproducibility.';

CREATE INDEX idx_source_files_source_authority_id
  ON source_files(source_authority_id);
CREATE INDEX idx_source_files_source_name
  ON source_files(source_name);
CREATE INDEX idx_source_files_source_url
  ON source_files(source_url);
CREATE UNIQUE INDEX idx_source_files_file_hash_unique
  ON source_files(file_hash);
CREATE INDEX idx_source_files_file_format
  ON source_files(file_format);
CREATE INDEX idx_source_files_dataset_name
  ON source_files(dataset_name);
CREATE INDEX idx_source_files_dataset_year
  ON source_files(dataset_year);
CREATE INDEX idx_source_files_election_year
  ON source_files(election_year);
CREATE INDEX idx_source_files_boundary_year
  ON source_files(boundary_year);
CREATE INDEX idx_source_files_import_status
  ON source_files(import_status);
CREATE INDEX idx_source_files_downloaded_at
  ON source_files(downloaded_at DESC);

ALTER TABLE source_files ENABLE ROW LEVEL SECURITY;

CREATE TRIGGER trigger_source_files_updated_at
  BEFORE UPDATE ON source_files
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE public_data_import_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_file_id UUID NOT NULL REFERENCES source_files(id) ON DELETE CASCADE,
  import_type TEXT NOT NULL,
  parser_name TEXT,
  parser_version TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'started',
  rows_read INT NOT NULL DEFAULT 0,
  rows_inserted INT NOT NULL DEFAULT 0,
  rows_updated INT NOT NULL DEFAULT 0,
  rows_rejected INT NOT NULL DEFAULT 0,
  rows_skipped INT NOT NULL DEFAULT 0,
  error_log TEXT,
  error_summary TEXT,
  validation_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT public_data_import_logs_status_check
    CHECK (status IN ('started', 'completed', 'failed', 'completed_with_warnings')),
  CONSTRAINT public_data_import_logs_import_type_not_empty
    CHECK (length(btrim(import_type)) > 0)
);

COMMENT ON TABLE public_data_import_logs IS
  'Auditable import log for source files, parser runs, validation counts, and errors.';

CREATE INDEX idx_public_data_import_logs_source_file_id
  ON public_data_import_logs(source_file_id);
CREATE INDEX idx_public_data_import_logs_import_type
  ON public_data_import_logs(import_type);
CREATE INDEX idx_public_data_import_logs_status
  ON public_data_import_logs(status);
CREATE INDEX idx_public_data_import_logs_started_at
  ON public_data_import_logs(started_at DESC);
CREATE INDEX idx_public_data_import_logs_completed_at
  ON public_data_import_logs(completed_at DESC);
CREATE INDEX idx_public_data_import_logs_parser_name
  ON public_data_import_logs(parser_name);

ALTER TABLE public_data_import_logs ENABLE ROW LEVEL SECURITY;
