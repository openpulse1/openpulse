import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { authorityKey } from '@/lib/entities/discovery';
import { categoryToDbType, NON_PARLIAMENT_COHORT, parseOfficialCapture, prepareReconciliation, projectedSourceText,
  reconciliationHash, sha256, verifyReconciliationPackage, writeReconciliationPackage } from '@/lib/entities/non-parliament-evidence';
import { copiedInputs, FIXTURES, NOW, updateCapture, updateReceipt } from './fixtures/non-parliament-v2/harness';

const temp: string[] = [];
function inputs() { const result = copiedInputs(); temp.push(result.dir); return result; }
const source = (key: string) => readFileSync(join(FIXTURES, `${key}.html`));
const receipt = (key: string) => JSON.parse(readFileSync(join(FIXTURES, `${key}.receipt.json`), 'utf8'));
const downgradedOrigin = new URL('https://www.npa.gov.za/about-npa');
downgradedOrigin.protocol = 'http:';
const prepare = () => prepareReconciliation(join(FIXTURES, 'canonical-entities.json'), join(FIXTURES, 'captures.json'), NOW);
const verify = (path: string, data: ReturnType<typeof inputs>) => verifyReconciliationPackage(path, data.census, data.manifest, NOW);
afterEach(() => { for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('retained institutional sources', () => {
  it.each([
    ['npa-about', '83466c5981999451170e3f5d2814fb735560c96850f148534c99f15c7b3d828a', 'NPA', 'constitutional_body'],
    ['ipid-government', '8cd19d0c5e0fa5f40b8586736f7c143ca35d94a9cb733c48362170dfa055521f', 'IPID', 'statutory_body'],
    ['hawks-government', 'bc1c21c48e0f1d26b3e7dbfe47376478f5f1e596ebe990151e04885ddbc1f3bc', 'Hawks', 'law_enforcement_unit'],
  ] as const)('binds %s identity and classification to retained bytes', (key, hash, alias, subtype) => {
    const raw = source(key), proof = parseOfficialCapture(raw, key, receipt(key), NOW);
    expect(sha256(raw)).toBe(hash);
    expect(proof.aliases).toContain(alias);
    expect(proof.category).toBe(subtype);
    expect(proof.parent_organization).toBeNull();
    expect(proof.source_sha256).toBe(hash);
    for (const claim of proof.claims) expect(Array.from(proof.source_text).slice(claim.span.start, claim.span.end).join('')).toBe(claim.span.text);
  });

  it('preserves code-point evidence offsets after an emoji before the identity text', () => {
    const raw = Buffer.from(source('ipid-government').toString().replace('<title>', '<title>🔥 '));
    const r = { ...receipt('ipid-government'), source_sha256: sha256(raw), bytes: raw.length };
    const proof = parseOfficialCapture(raw, 'ipid-government', r, NOW);
    const name = proof.claims.find(item => item.kind === 'official_name')!;
    expect(Array.from(proof.source_text).slice(name.span.start, name.span.end).join('')).toBe(name.span.text);
    expect(proof.source_text.indexOf(name.span.text)).toBe(name.span.start + 1);
  });

  it('does not make the IPID historical name an identity alias', () => {
    const proof = parseOfficialCapture(source('ipid-government'), 'ipid-government', receipt('ipid-government'), NOW);
    expect(proof.aliases).toEqual(['IPID']);
    expect(proof.aliases).not.toContain('ICD');
  });

  it('does not invent DPCI or a SAPS parent from a speech proving only the Hawks alias', () => {
    const proof = parseOfficialCapture(source('hawks-government'), 'hawks-government', receipt('hawks-government'), NOW);
    expect(proof.aliases).toEqual(['Hawks']);
    expect(proof.parent_organization).toBeNull();
  });

  it('parses the retained mandate when supplied a synthetic test receipt without inventing Hawks', () => {
    const raw = source('historic-hawks-dpci');
    const r = { version: 'official-capture-receipt-v1', requested_url: 'https://www.saps.gov.za/dpci/vision_mission_mandate.php',
      retrieved_at: '2026-10-15T01:00:00Z', status: 'captured', final_url: 'https://www.saps.gov.za/dpci/vision_mission_mandate.php',
      http_status: 200, content_type: 'text/html', bytes: raw.length, source_sha256: sha256(raw), file: 'historic-hawks-dpci.html' };
    const proof = parseOfficialCapture(raw, 'hawks-dpci', r, NOW);
    expect(proof.aliases).toEqual(['DPCI']);
    expect(proof.parent_organization).toBe('South African Police Service');
    expect(sha256(raw)).toBe('0e57b4ebbb4054783171a8f98ec8e0e168f58e76f35162250953764323df6798');
  });

  it('rejects names present only in an official-looking menu', () => {
    const raw = Buffer.from('<title>About the NPA | NPA</title><nav>National Prosecuting Authority Section 179(2) of the Constitution empowers</nav><div id="main-container"><div class="region-content">No identity evidence</div></div>');
    expect(() => parseOfficialCapture(raw, 'npa-about', { ...receipt('npa-about'), bytes: raw.length, source_sha256: sha256(raw) }, NOW)).toThrow('CLAIM_NOT_FOUND');
  });

  it('omits scripts and hidden markup from the projection', () => {
    const raw = source('ipid-government').toString().replace('<body', '<script>Invented Authority</script><body');
    expect(projectedSourceText(raw, 'ipid-government')).not.toContain('Invented Authority');
  });

  it.each(['https://npa.gov.za.evil.test/about-npa', 'https://www.npa.gov.za/about-npa?x=1', downgradedOrigin.toString(), 'https://user@www.npa.gov.za/about-npa'])('refuses unapproved receipt origin %s', url => {
    expect(() => parseOfficialCapture(source('npa-about'), 'npa-about', { ...receipt('npa-about'), requested_url: url, final_url: url }, NOW)).toThrow('COLLECTION_RECEIPT_MISMATCH');
  });

  it.each([
    { final_url: 'https://untrusted.test/' }, { http_status: 404 }, { content_type: 'text/plain' },
    { bytes: 1 }, { source_sha256: '0'.repeat(64) },
  ])('rejects inconsistent collection fields %j', patch => {
    expect(() => parseOfficialCapture(source('npa-about'), 'npa-about', { ...receipt('npa-about'), ...patch }, NOW)).toThrow('COLLECTION_RECEIPT_MISMATCH');
  });

  it.each(['2026-10-15T02:00:00Z', '2026-10-08T01:00:00Z'])('refuses future or expired capture %s', retrieved_at => {
    expect(() => parseOfficialCapture(source('npa-about'), 'npa-about', { ...receipt('npa-about'), retrieved_at }, NOW)).toThrow('SOURCE_STALE_OR_FUTURE_DATED');
  });
});

describe('complete canonical reconciliation', () => {
  it('proposes three institutional corrections and accounts for all 176 UUIDs', () => {
    const pkg = prepare();
    expect([pkg.census_entity_count, pkg.supported_count, pkg.unresolved_count, pkg.unsupported_count]).toEqual([176, 3, 173, 0]);
    expect(new Set(pkg.entries.map(item => item.canonical_id)).size).toBe(176);
    for (const entity of NON_PARLIAMENT_COHORT) {
      const entry = pkg.entries.find(row => row.canonical_id === entity.id)!;
      expect(entry.disposition).toBe('supported');
      expect(entry.current_name).toBe(entity.name);
      expect(entry.proposed_type).toBe('institution');
      expect(entry.identity?.authority_id_basis).toBe('official_source_uri');
      expect(entry.identity?.identity_key).toBe(authorityKey('za-non-parliament-institutions', entity.authorityUri));
    }
    expect(pkg.clientVisible).toBe(false);
    expect(pkg.entries.every(entry => !entry.clientVisible)).toBe(true);
  });

  it('keeps actual failed transports without inventing raw source hashes or HTTP success', () => {
    const pkg = prepare();
    const failed = pkg.sources.filter(item => item.state === 'unavailable');
    expect(failed.map(item => item.key)).toEqual(['ipid-home', 'hawks-dpci']);
    expect(failed.every(item => item.source_sha256 === null && item.extraction === null)).toBe(true);
    expect(pkg.sources.find(item => item.key === 'ipid-home')?.error).toContain('timed out');
  });

  it('preserves broad institution classification and reports unions as a separate unsupported schema category', () => {
    expect(categoryToDbType('law_enforcement_unit')).toBe('institution');
    expect(categoryToDbType('trade_union')).toBe('requires_schema_change');
    expect(categoryToDbType('civic_organization')).toBe('requires_schema_change');
    expect(categoryToDbType('unknown')).toBeNull();
  });

  it('keeps a changed layout unresolved instead of inventing source unavailability', () => {
    const data = inputs(); updateCapture(data.dir, 'npa-about', () => '<html><body>New official layout</body></html>');
    const pkg = prepareReconciliation(data.census, data.manifest, NOW);
    expect(pkg.sources.find(item => item.key === 'npa-about')?.state).toBe('unresolved');
    expect(pkg.supported_count).toBe(2);
  });

  it('does not authorize current tenure, appointments or historical affiliation', () => {
    for (const entry of prepare().entries.filter(item => item.identity)) {
      expect(entry.identity).not.toHaveProperty('validFrom');
      expect(entry.identity).not.toHaveProperty('party');
      expect(entry.identity).not.toHaveProperty('role');
    }
  });

  it('records already correct types without replacing their UUID', () => {
    const data = inputs(), census = JSON.parse(readFileSync(data.census, 'utf8'));
    census.find((row: { name: string }) => row.name === 'NPA').type = 'institution';
    writeFileSync(data.census, JSON.stringify(census));
    const pkg = prepareReconciliation(data.census, data.manifest, NOW);
    expect(pkg.unchanged_count).toBe(1);
    expect(pkg.supported_count).toBe(2);
  });

  it('refuses name-only assignment to another UUID', () => {
    const data = inputs(), census = JSON.parse(readFileSync(data.census, 'utf8'));
    census.find((row: { name: string }) => row.name === 'NPA').id = '11111111-2222-4333-8444-555555555555';
    writeFileSync(data.census, JSON.stringify(census));
    const pkg = prepareReconciliation(data.census, data.manifest, NOW);
    expect(pkg.entries.find(row => row.current_name === 'NPA')?.disposition).toBe('unresolved');
  });

  it('defers a pinned UUID whose current name has drifted', () => {
    const data = inputs(), census = JSON.parse(readFileSync(data.census, 'utf8'));
    census.find((row: { name: string }) => row.name === 'NPA').name = 'Unrelated Authority';
    writeFileSync(data.census, JSON.stringify(census));
    expect(prepareReconciliation(data.census, data.manifest, NOW).entries.find(row => row.current_name === 'Unrelated Authority')?.reason).toBe('canonical_identity_drift');
  });

  it.each(['name', 'aliases', 'alias'])('defers another canonical identity conflicting through %s', field => {
    const data = inputs(), census = JSON.parse(readFileSync(data.census, 'utf8'));
    let metadata = {};
    if (field === 'aliases') metadata = { aliases: ['NPA'] };
    if (field === 'alias') metadata = { alias: 'NPA' };
    census.push({ id: '11111111-2222-4333-8444-555555555555', name: field === 'name' ? 'NPA' : 'Other Body', type: 'institution',
      metadata });
    writeFileSync(data.census, JSON.stringify(census));
    expect(prepareReconciliation(data.census, data.manifest, NOW).entries.find(row => row.canonical_id === NON_PARLIAMENT_COHORT[0].id)?.reason).toBe('canonical_name_or_alias_conflict');
  });

  it('binds current metadata and every row to the census byte hash', () => {
    const data = inputs(), before = prepareReconciliation(data.census, data.manifest, NOW);
    const census = JSON.parse(readFileSync(data.census, 'utf8')); census[0].metadata.review_marker = 'changed';
    writeFileSync(data.census, JSON.stringify(census));
    const after = prepareReconciliation(data.census, data.manifest, NOW);
    expect(after.entries[0].current_fingerprint).not.toBe(before.entries[0].current_fingerprint);
    expect(after.census_sha256).not.toBe(before.census_sha256);
  });
});

describe('source-bound package verification', () => {
  it('has a stable semantic hash while full output hashes cover actual preparation timestamps', () => {
    const first = prepare(), second = prepareReconciliation(join(FIXTURES, 'canonical-entities.json'), join(FIXTURES, 'captures.json'), NOW + 1000);
    expect(first.package_sha256).toBe(second.package_sha256);
    expect(first.prepared_at).not.toBe(second.prepared_at);
    expect(sha256(JSON.stringify(first))).not.toBe(sha256(JSON.stringify(second)));
  });

  it('prepares and independently verifies every census and source field', () => {
    const data = inputs(), path = join(data.dir, 'package.json');
    writeReconciliationPackage(prepareReconciliation(data.census, data.manifest, NOW), path);
    expect(verify(path, data).valid).toBe(true);
  });

  it.each(['alias', 'proposal', 'uuid', 'span', 'metadata', 'omission', 'counts', 'unavailable'])('rejects rehashed invented %s', attack => {
    const data = inputs(), path = join(data.dir, 'package.json'), pkg = prepareReconciliation(data.census, data.manifest, NOW);
    const row = pkg.entries.find(item => item.current_name === 'NPA')!;
    if (attack === 'alias') row.identity!.aliases.push('Invented Agency');
    if (attack === 'proposal') row.proposed_type = 'requires_schema_change';
    if (attack === 'uuid') row.canonical_id = '11111111-2222-4333-8444-555555555555';
    if (attack === 'span') pkg.sources[0].extraction!.claims[0].span.text = 'Invented passage';
    if (attack === 'metadata') row.current_fingerprint = '0'.repeat(64);
    if (attack === 'omission') pkg.entries.pop();
    if (attack === 'counts') pkg.supported_count = 999;
    if (attack === 'unavailable') pkg.sources.find(item => item.key === 'ipid-home')!.error = 'Invented transport failure';
    pkg.package_sha256 = reconciliationHash(pkg);
    writeReconciliationPackage(pkg, path);
    expect(verify(path, data).valid).toBe(false);
    expect(verify(path, data).errors).toContain('SOURCE_DERIVED_PACKAGE_MISMATCH');
  });

  it('rejects missing captures even when the package and both hashes are valid', () => {
    const data = inputs(), path = join(data.dir, 'package.json');
    writeReconciliationPackage(prepareReconciliation(data.census, data.manifest, NOW), path);
    rmSync(join(data.dir, 'npa-about.html'));
    expect(verify(path, data).valid).toBe(false);
  });

  it.each(['capture', 'receipt', 'census', 'manifest', 'sidecar', 'implementation'])('rejects changed %s inputs', change => {
    const data = inputs(), path = join(data.dir, 'package.json'), pkg = prepareReconciliation(data.census, data.manifest, NOW);
    if (change === 'implementation') { pkg.implementation_sha256 = '0'.repeat(64); pkg.package_sha256 = reconciliationHash(pkg); }
    writeReconciliationPackage(pkg, path);
    if (change === 'capture') writeFileSync(join(data.dir, 'npa-about.html'), 'altered');
    if (change === 'receipt') writeFileSync(join(data.dir, 'npa-about.receipt.json'), '{}');
    if (change === 'census') writeFileSync(data.census, '[]');
    if (change === 'manifest') writeFileSync(data.manifest, '{}');
    if (change === 'sidecar') writeFileSync(path + '.sha256', '0'.repeat(64));
    expect(verify(path, data).valid).toBe(false);
  });

  it('rejects future preparation clocks even after rehashing the output file', () => {
    const data = inputs(), pkg = prepare(), path = join(data.dir, 'package.json');
    pkg.prepared_at = '2099-01-01T00:00:00Z'; writeReconciliationPackage(pkg, path);
    expect(verify(path, data).valid).toBe(false);
  });

  it('rejects a stale package when verified after its capture expiry', () => {
    const data = inputs(), path = join(data.dir, 'package.json'); writeReconciliationPackage(prepare(), path);
    expect(verifyReconciliationPackage(path, data.census, data.manifest, NOW + 7 * 86400000).valid).toBe(false);
  });

  it('refuses existing outputs without changing their contents', () => {
    const data = inputs(), path = join(data.dir, 'package.json'); writeReconciliationPackage(prepare(), path);
    const before = readFileSync(path);
    expect(() => writeReconciliationPackage(prepare(), path)).toThrow('OUTPUT_ALREADY_EXISTS');
    expect(readFileSync(path)).toEqual(before);
  });

  it('checks the exact complete file hash, not a semantic hash labelled as a sidecar', () => {
    const data = inputs(), path = join(data.dir, 'package.json'), pkg = prepare(); writeReconciliationPackage(pkg, path);
    const sidecar = readFileSync(path + '.sha256', 'utf8');
    expect(sidecar.startsWith(sha256(readFileSync(path)))).toBe(true);
    expect(sidecar.startsWith(pkg.package_sha256)).toBe(false);
  });
});

describe('bounded input and manifest integrity', () => {
  it.each(['duplicate_id', 'duplicate_source', 'missing_source', 'bad_metadata'])('rejects %s', change => {
    const data = inputs();
    if (change === 'duplicate_id' || change === 'bad_metadata') {
      const rows = JSON.parse(readFileSync(data.census, 'utf8'));
      if (change === 'duplicate_id') rows.push(rows[0]); else rows[0].metadata = 'invalid';
      writeFileSync(data.census, JSON.stringify(rows));
    } else {
      const manifest = JSON.parse(readFileSync(data.manifest, 'utf8'));
      if (change === 'duplicate_source') manifest.sources[1] = manifest.sources[0]; else manifest.sources.pop();
      writeFileSync(data.manifest, JSON.stringify(manifest));
    }
    expect(() => prepareReconciliation(data.census, data.manifest, NOW)).toThrow();
  });

  it('does not pad a failed request with a fabricated source hash', () => {
    const data = inputs(); updateReceipt(data.dir, 'ipid-home', r => { r.source_sha256 = sha256('unavailable'); });
    expect(() => prepareReconciliation(data.census, data.manifest, NOW)).toThrow('INVALID_UNAVAILABLE_RECEIPT');
  });

  it('rejects a future unavailable receipt', () => {
    const data = inputs(); updateReceipt(data.dir, 'ipid-home', r => { r.retrieved_at = '2099-01-01T00:00:00Z'; });
    expect(() => prepareReconciliation(data.census, data.manifest, NOW)).toThrow('RECEIPT_SOURCE_OR_CLOCK_MISMATCH');
  });

  it('rejects traversal in source filenames', () => {
    const data = inputs(), manifest = JSON.parse(readFileSync(data.manifest, 'utf8'));
    manifest.sources[0].html_file = '../npa-about.html'; writeFileSync(data.manifest, JSON.stringify(manifest));
    expect(() => prepareReconciliation(data.census, data.manifest, NOW)).toThrow();
  });

  it('rejects a symlink substituted for a source', () => {
    const data = inputs(), target = join(data.dir, 'npa-about.html'); rmSync(target); symlinkSync(join(FIXTURES, 'npa-about.html'), target);
    expect(() => prepareReconciliation(data.census, data.manifest, NOW)).toThrow();
  });

  it('rejects oversized and invalid UTF-8 source bytes', () => {
    const data = inputs(); writeFileSync(join(data.dir, 'npa-about.html'), Buffer.alloc(1_000_001));
    expect(() => prepareReconciliation(data.census, data.manifest, NOW)).toThrow('INVALID_OR_OVERSIZED_INPUT');
    writeFileSync(join(data.dir, 'npa-about.html'), Buffer.from([0xff]));
    expect(() => prepareReconciliation(data.census, data.manifest, NOW)).toThrow('INVALID_UTF8');
  });

  it('requires a sidecar and refuses malformed packages', () => {
    const data = inputs(), path = join(data.dir, 'package.json'); writeFileSync(path, '{}');
    expect(verify(path, data).valid).toBe(false);
    expect(existsSync(path + '.sha256')).toBe(false);
  });
});
