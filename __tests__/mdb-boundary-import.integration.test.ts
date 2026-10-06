import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Run against a disposable local container, never a remote database.
const container = process.env.MDB_TEST_CONTAINER;
const database = `mdb_import_test_${process.pid}`;
const migrations = path.resolve('supabase/migrations');
const authority = '11111111-1111-4111-8111-111111111111';
const sourceFile = '22222222-2222-4222-8222-222222222222';
const geometry = { type: 'Polygon', coordinates: [[[28, -31], [29, -31], [29, -30], [28, -30], [28, -31]]] };

function sqlLiteral(value: string | number | null): string {
  return value === null ? 'NULL' : `'${String(value).replaceAll("'", "''")}'`;
}

function sql(query: string, db = database): string {
  return execFileSync('/usr/bin/docker', [
    'exec', '-i', container!, 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1',
    '-U', 'postgres', '-d', db,
  ], { input: query, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function concurrentSql(query: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/docker', [
      'exec', '-i', container!, 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1',
      '-U', 'postgres', '-d', database,
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    child.stdout.on('data', (data) => { output += data.toString(); });
    child.stderr.on('data', (data) => { errors += data.toString(); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(output.trim()) : reject(new Error(errors)));
    child.stdin.end(query);
  });
}

function importMunicipality(code: string | null, year = 2018, name = 'Emalahleni') {
  return `SELECT import_mdb_boundary_feature(
    p_geo_type => 'municipality', p_source_authority_id => '${authority}',
    p_source_file_id => '${sourceFile}', p_source_url => 'https://example.test/mdb',
    p_source_layer => 'municipalities', p_source_feature_id => ${sqlLiteral(code)},
    p_boundary_year => ${year}, p_version_year => ${year},
    p_geometry => '${JSON.stringify(geometry)}'::jsonb, p_feature_checksum => 'fixture',
    p_attribution_text => 'MDB', p_license_notes => NULL, p_metadata => '{}'::jsonb,
    p_name => ${sqlLiteral(name)}, p_slug => 'emalahleni', p_municipality_code => ${sqlLiteral(code)}
  );`;
}

function importWard(code: string, parent: string, year: number) {
  return `SELECT import_mdb_boundary_feature(
    p_geo_type => 'ward', p_source_authority_id => '${authority}',
    p_source_file_id => '${sourceFile}', p_source_url => 'https://example.test/mdb',
    p_source_layer => 'wards', p_source_feature_id => ${sqlLiteral(code)},
    p_boundary_year => ${year}, p_version_year => ${year},
    p_geometry => '${JSON.stringify(geometry)}'::jsonb, p_feature_checksum => 'fixture',
    p_attribution_text => 'MDB', p_license_notes => NULL, p_metadata => '{}'::jsonb,
    p_municipality_code => ${sqlLiteral(parent)}, p_ward_code => ${sqlLiteral(code)}, p_ward_number => 1
  );`;
}

describe.skipIf(!container)('MDB import function on PostgreSQL/PostGIS', { timeout: 20_000 }, () => {
  beforeAll(() => {
    if (!/^openpulse-geography-test-[a-z0-9-]+$/.test(container!)) {
      throw new Error('MDB_TEST_CONTAINER must name a disposable geography test container');
    }
    sql(`CREATE DATABASE ${database};`, 'postgres');
    sql(`CREATE FUNCTION update_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN NEW.updated_at = now(); RETURN NEW; END; $$;`);
    for (const name of [
      '20260704201839_public_data_control_plane.sql',
      '20260704201946_geography_boundary_foundation.sql',
      '20260704202035_mdb_boundary_import_function.sql',
      ...readdirSync(migrations).filter((file) => file.endsWith('_mdb_municipality_identity.sql')).sort(),
    ]) sql(readFileSync(path.join(migrations, name), 'utf8'));
    sql(`INSERT INTO source_authority_profiles
      (id, source_name, source_slug, source_type, authority_level, authority_label)
      VALUES ('${authority}', 'MDB test', 'mdb-test', 'boundary', 1, 'Official');
      INSERT INTO source_files (id, source_authority_id, source_name, original_filename, file_format, file_hash)
      VALUES ('${sourceFile}', '${authority}', 'MDB test', 'fixture.geojson', 'geojson', 'fixture');`);
  }, 60_000);

  beforeEach(() => sql('TRUNCATE geo_boundaries, geo_wards, geo_municipalities CASCADE;'));
  afterAll(() => {
    if (container && /^openpulse-geography-test-[a-z0-9-]+$/.test(container)) {
      sql(`DROP DATABASE IF EXISTS ${database};`, 'postgres');
    }
  });

  it.each([['EC136', 'MP312'], ['MP312', 'EC136']])(
    'preserves both same-name municipalities when %s is imported before %s', (first, second) => {
      const initial = JSON.parse(sql(importMunicipality(first)));
      const next = JSON.parse(sql(importMunicipality(second)));
      expect(next.geo_id).not.toBe(initial.geo_id);
      expect(sql('SELECT count(*) FROM geo_municipalities;')).toBe('2');
      expect(sql('SELECT count(*) FROM geo_boundaries;')).toBe('2');
      expect(sql(`SELECT municipality_code FROM geo_municipalities WHERE id = '${initial.geo_id}';`)).toBe(first);
      expect(JSON.parse(sql(importMunicipality(first))).geo_id).toBe(initial.geo_id);
      expect(sql('SELECT count(*) FROM geo_municipalities;')).toBe('2');
      expect(sql('SELECT count(*) FROM geo_boundaries;')).toBe('2');
    },
  );

  it('reimports a renamed municipality by official code without creating another identity', () => {
    const first = JSON.parse(sql(importMunicipality('EC136')));
    const repeat = JSON.parse(sql(importMunicipality('EC136', 2018, 'Updated name')));
    expect(repeat.geo_id).toBe(first.geo_id);
    expect(repeat.canonical_action).toBe('update');
    expect(repeat.boundary_action).toBe('update');
    expect(sql('SELECT name FROM geo_municipalities;')).toBe('Updated name');
  });

  it('normalizes surrounding code whitespace before identity lookup', () => {
    sql(importMunicipality('EC136'));
    const first = JSON.parse(sql(importMunicipality('MP312')));
    const repeat = JSON.parse(sql(importMunicipality(' MP312 ', 2018, 'Updated name')));
    expect(repeat.geo_id).toBe(first.geo_id);
    expect(sql(`SELECT municipality_code FROM geo_municipalities WHERE id = '${first.geo_id}';`)).toBe('MP312');
  });

  it('keeps the same code in different vintages separate', () => {
    const earlier = JSON.parse(sql(importMunicipality('EC136', 2011)));
    const later = JSON.parse(sql(importMunicipality('EC136', 2018)));
    expect(later.geo_id).not.toBe(earlier.geo_id);
    expect(sql('SELECT count(*) FROM geo_municipalities;')).toBe('2');
  });

  it.each([null, '', '   '])('rejects a municipality without an official code: %s', (code) => {
    sql(importMunicipality('EC136'));
    expect(() => sql(importMunicipality(code))).toThrow(/MUNICIPALITY_CODE_REQUIRED/);
    expect(sql('SELECT count(*) FROM geo_municipalities;')).toBe('1');
    expect(sql('SELECT municipality_code FROM geo_municipalities;')).toBe('EC136');
  });

  it('does not adopt an unresolved name-only row when an official code is supplied', () => {
    sql("INSERT INTO geo_municipalities (name, slug, version_year) VALUES ('Emalahleni', 'emalahleni', 2018);");
    sql(importMunicipality('EC136'));
    expect(sql('SELECT count(*) FROM geo_municipalities;')).toBe('2');
    expect(sql('SELECT count(*) FROM geo_municipalities WHERE municipality_code IS NULL;')).toBe('1');
  });

  it('prevents duplicate official-code identities in the same vintage', () => {
    sql(importMunicipality('EC136'));
    expect(() => sql("INSERT INTO geo_municipalities (name, slug, municipality_code, version_year) VALUES ('Other', 'other', 'EC136', 2018);")).toThrow(/duplicate key/);
  });

  it('also prevents duplicate code identities with an unknown vintage', () => {
    sql("INSERT INTO geo_municipalities (name, slug, municipality_code) VALUES ('First', 'first', 'EC136');");
    expect(() => sql("INSERT INTO geo_municipalities (name, slug, municipality_code) VALUES ('Second', 'second', 'EC136');"))
      .toThrow(/duplicate key/);
  });

  it('serializes concurrent imports of the same official identity', async () => {
    const results = await Promise.all([
      concurrentSql(`BEGIN; ${importMunicipality('EC136')} SELECT pg_sleep(0.2); COMMIT;`),
      concurrentSql(importMunicipality('EC136')),
    ]);
    const records = results.map((result) => JSON.parse(result.split('\n').find((line) => line.startsWith('{'))!));
    expect(records[0].geo_id).toBe(records[1].geo_id);
    expect(sql('SELECT count(*) FROM geo_municipalities;')).toBe('1');
    expect(sql('SELECT count(*) FROM geo_boundaries;')).toBe('1');
  }, 15_000);

  it('links a ward to its code and vintage, regardless of a shared municipality name', () => {
    const ec = JSON.parse(sql(importMunicipality('EC136', 2018)));
    sql(importMunicipality('MP312', 2018));
    sql(importWard('21306001', 'EC136', 2018));
    expect(sql('SELECT municipality_id FROM geo_wards;')).toBe(ec.geo_id);
  });

  it('leaves a different-vintage parent unresolved', () => {
    sql(importMunicipality('EC136', 2018));
    const result = JSON.parse(sql(importWard('21306001', 'EC136', 2020)));
    expect(result.warnings).toContain('MUNICIPALITY_PARENT_NOT_FOUND');
    expect(sql('SELECT count(*) FROM geo_wards WHERE municipality_id IS NULL;')).toBe('1');
  });

  it('keeps the import function restricted to service_role', () => {
    const signature = 'public.import_mdb_boundary_feature(text,uuid,uuid,text,text,text,integer,integer,jsonb,text,text,text,jsonb,text,text,text,text,text,integer,text,text,text)';
    expect(sql(`SELECT has_function_privilege('anon', '${signature}', 'EXECUTE'),
      has_function_privilege('authenticated', '${signature}', 'EXECUTE'),
      has_function_privilege('service_role', '${signature}', 'EXECUTE');`)).toBe('f|f|t');
  });
});
