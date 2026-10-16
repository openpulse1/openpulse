import { authorityKey, sha256, stableJson, type RegistrySnapshot } from '@/lib/entities/discovery';
import type { IdentitySource } from '@/lib/entities/evidence';
import { PARLIAMENT_POLICY } from '@/lib/entities/connectors/parliament';
import { buildAuthorityBinding, buildEvidenceConnection } from '@/lib/entities/connections';
import { corpusSourceFor, observeCorpusSource, type CorpusSource } from '@/lib/entities/corpus-discovery';

export const ENTITY_ID = '11111111-1111-4111-8111-111111111111';
export const OTHER_ENTITY_ID = '22222222-2222-4222-8222-222222222222';
export const NAME = 'Zoë Dlamini';
export function span(text: string, value: string) {
  const start = Array.from(text.slice(0, text.indexOf(value))).length;
  return { start, end: start + Array.from(value).length, text: value };
}

/** Synthetic dated evidence tests allocation; the real directory never supplies these dates. */
export function identityFixture(now = Date.now(), authorityId = '42', jurisdiction = 'Gauteng', name = NAME): IdentitySource {
  const asOf = new Date(now - 60000).toISOString();
  const from = new Date(now - 86400000).toISOString();
  const recordText = `${authorityId}\n${name}\nMember\nParliament\n${jurisdiction}\n${from}`;
  const snapshot: RegistrySnapshot = { registerId: PARLIAMENT_POLICY.registerId,
    sourceUrl: 'https://www.parliament.gov.za/group-details', sourceSha256: sha256('synthetic-dated-source'),
    asOf, retrievedAt: asOf, parserVersion: PARLIAMENT_POLICY.parserVersion,
    records: [{ recordId: authorityId, authorityId, name, type: 'person', recordText,
      nameEvidence: span(recordText, name), authorityIdEvidence: span(recordText, authorityId),
      role: { title: 'Member', body: 'Parliament', jurisdiction, validFrom: from, validTo: null,
        titleEvidence: span(recordText, 'Member'), bodyEvidence: span(recordText, 'Parliament'),
        jurisdictionEvidence: span(recordText, jurisdiction), validFromEvidence: span(recordText, from), validToEvidence: null } }] };
  return { snapshot, policy: PARLIAMENT_POLICY, receipt: { registerId: snapshot.registerId, sourceUrl: snapshot.sourceUrl,
    sourceSha256: snapshot.sourceSha256, snapshotSha256: sha256(stableJson(snapshot)), asOf, retrievedAt: asOf, revoked: false },
    existing: [{ id: ENTITY_ID, name, type: 'person', authorityKeys: [authorityKey(snapshot.registerId, authorityId)] }], recordId: authorityId };
}
export function sourceFixture(table: CorpusSource = 'knowledge_chunks', now = Date.now(), index = 1, offset = 0, name = NAME) {
  const id = '33333333-3333-4333-8333-' + index.toString(16).padStart(12, '0');
  const text = '🔥'.repeat(offset) + ` ${name} spoke in Parliament in Gauteng about repairing three pumps.`;
  const date = new Date(now - 120000 - index * 1000).toISOString();
  const url = 'https://source.test/' + id;
  let row: Record<string, unknown>;
  if (table === 'articles') row = { id, title: '', content: text, url, published_at: date, platform: 'rss' };
  else if (table === 'pmg_content') row = { id, title: '', body: text, source_url: url, published_at: date };
  else row = { id, content: text, source_url: url, published_at: date, page_start: 7, page_end: 8 };
  const source = corpusSourceFor(table, row)!;
  const observation = [...observeCorpusSource(source)].find(observation => observation.name === name)!;
  return { table, row, source, observation };
}
export function connectionFixtures(now = Date.now()) {
  const identity = identityFixture(now);
  const binding = buildAuthorityBinding(identity, ENTITY_ID, now);
  const source = sourceFixture('knowledge_chunks', now);
  const connection = buildEvidenceConnection(source.observation, binding.identityKey, [identity], now);
  return { now, identity, binding, source, connection };
}
