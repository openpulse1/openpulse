import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { featureMapping } from '../scripts/public-data/import-mdb-boundary';

function feature(properties: Record<string, unknown>) {
  return { type: 'Feature' as const, properties, geometry: null };
}

describe('MDB boundary field mapping', () => {
  it('reads the official older municipality schema without losing the name or parent codes', () => {
    const properties = {
      OBJECTID: 1, ProvinceName: 'Eastern Cape', LocalMunicipalityCode: 'EC101',
      LocalMunicipalityName: 'Dr Beyers Naude', DistrictMunicipalityCode: 'DC10',
    };
    expect(featureMapping(feature(properties), 'municipality')).toMatchObject({
      sourceFeatureId: '1', municipalityCode: 'EC101', name: 'Dr Beyers Naude',
      provinceName: 'Eastern Cape', districtCode: 'DC10', rawProperties: properties,
    });
  });

  it('reads the official older ward schema', () => {
    expect(featureMapping(feature({
      OBJECTID: 1, ProvinceName: 'Limpopo', LocalMunicipalityCode: 'LIM344',
      LocalMunicipalityName: 'Makhado', DistrictMunicipalityCode: 'DC34',
      WardNumber: '1', WardID: '93404001',
    }), 'ward')).toMatchObject({
      municipalityCode: 'LIM344', municipalityName: 'Makhado', wardNumber: 1,
      wardCode: '93404001', provinceName: 'Limpopo', districtCode: 'DC34',
    });
  });

  it.each(['EC136', 'MP312'])('preserves the official %s code despite a shared display name', (code) => {
    expect(featureMapping(feature({ FID: 45, CAT_B: code, MUNICNAME: 'Emalahleni' }), 'municipality'))
      .toMatchObject({ municipalityCode: code, name: 'Emalahleni' });
  });

  it.each(['MUNICODE', 'MUNI_CODE', 'municipality_code', 'MDB_CODE', 'CAT_B', 'LocalMunicipalityCode'])
    ('continues to accept the municipality code field %s', (field) => {
      expect(featureMapping(feature({ [field]: ' EC136 ', NAME: 'Emalahleni' }), 'municipality').municipalityCode)
        .toBe('EC136');
    });

  it.each([{}, { CAT_B: '' }, { LocalMunicipalityCode: '   ' }])
    ('rejects a name-only municipality instead of identifying it by name: %j', (properties) => {
      expect(() => featureMapping(feature({ ...properties, NAME: 'Emalahleni' }), 'municipality'))
        .toThrow('MUNICIPALITY_CODE_REQUIRED');
    });

  it('keeps geometry-only 2000 ward identifiers unresolved', () => {
    expect(featureMapping(feature({ OBJECTID: 314, Shape__Area: 100 }), 'ward'))
      .toMatchObject({ sourceFeatureId: '314', wardNumber: null, wardCode: undefined, municipalityCode: undefined });
  });
});

describe('MDB import CLI exit status', () => {
  it.each([
    { codes: ['EC136'], exit: 0, rejected: 0, mutateFile: false },
    { codes: ['EC136', null], exit: 3, rejected: 1, mutateFile: false },
    { codes: [null], exit: 1, rejected: 1, mutateFile: false },
    { codes: ['EC136'], exit: 0, rejected: 0, mutateFile: true },
  ])('reports $exit for municipality codes $codes (file changed: $mutateFile)', async ({ codes, exit, rejected, mutateFile }) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'mdb-cli-test-'));
    const file = path.join(directory, 'fixture.geojson');
    const requests: Record<string, unknown>[] = [];
    let log: Record<string, unknown> = {};
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const payload = body ? JSON.parse(body) : {};
      const pathname = new URL(req.url!, 'http://localhost').pathname;
      res.setHeader('content-type', 'application/json');
      if (pathname.endsWith('/source_authority_profiles')) {
        if (mutateFile) {
          const changed = JSON.parse(readFileSync(file, 'utf8'));
          changed.features[0].properties.LocalMunicipalityCode = 'MP312';
          writeFileSync(file, JSON.stringify(changed));
        }
        res.end(JSON.stringify([{ id: 'authority', source_name: 'MDB', attribution_text: 'MDB' }]));
      } else if (pathname.endsWith('/source_files') && req.method === 'GET') {
        res.end(JSON.stringify([{ id: 'file', source_authority_id: 'authority', file_hash: 'fixture' }]));
      } else if (pathname.endsWith('/public_data_import_logs') && req.method === 'POST') {
        res.end(JSON.stringify({ id: 'log' }));
      } else if (pathname.endsWith('/import_mdb_boundary_feature')) {
        requests.push(payload);
        res.end(JSON.stringify({
          canonical_action: 'insert', boundary_action: 'insert', boundary_srid: 4326,
          boundary_valid: true, boundary_empty: false, source_file_linked: true,
          source_authority_linked: true, has_boundary_or_version_year: true, warnings: [],
        }));
      } else if (req.method === 'PATCH') {
        if (pathname.endsWith('/public_data_import_logs')) log = payload;
        res.statusCode = 204;
        res.end();
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: 'Unexpected fixture request' }));
      }
    });
    try {
      writeFileSync(file, JSON.stringify({ type: 'FeatureCollection', features: codes.map((code) => ({
        ...feature({ LocalMunicipalityCode: code, LocalMunicipalityName: 'Emalahleni' }),
        geometry: { type: 'Polygon', coordinates: [[[28, -31], [29, -31], [29, -30], [28, -30], [28, -31]]] },
      })) }));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Fixture server address missing');
      const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [
          '--import', 'tsx', 'scripts/public-data/import-mdb-boundary.ts',
          '--file', file, '--geo-type', 'municipality', '--source-authority', 'mdb',
          '--source-url', 'https://example.test/mdb', '--dataset-name', 'fixture',
          '--dataset-year', '2018', '--boundary-year', '2018', '--downloaded-by', 'fixture',
        ], { env: {
          PATH: process.env.PATH, NODE_ENV: 'test', SUPABASE_URL: `http://127.0.0.1:${address.port}`,
          SUPABASE_SERVICE_ROLE_KEY: 'local-fixture-key',
        }, stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        child.stdout.on('data', (data) => { output += data.toString(); });
        child.stderr.on('data', (data) => { output += data.toString(); });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, output }));
      });
      expect(result.code, result.output).toBe(exit);
      expect(log.rows_rejected).toBe(rejected);
      expect(requests).toHaveLength(codes.length - rejected);
      if (requests.length > 0) expect(requests[0].p_municipality_code).toBe('EC136');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  }, 15_000);
});
