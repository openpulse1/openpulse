import { describe, expect, it } from 'vitest';
import type { VerifiedProfile } from '@/lib/entities/discovery';
import { resolveQueryIdentityRows } from '@/lib/entities/repository';

const entity = '11111111-1111-4111-8111-111111111111';
const row = (key: string, name = 'shared name') => ({ identity_key: key.repeat(64), normalized_name: name });
const profile = (key: string) => ({ identityKey: key.repeat(64), existingEntityId: entity, role: null }) as unknown as VerifiedProfile;

describe('structured owner resolution', () => {
  it('reports a failed owner read, withholds only that name and keeps unrelated names', async () => {
    const failure = new Error('PERSON_PUBLICATION_PAGE_UNAVAILABLE');
    const result = await resolveQueryIdentityRows([row('1'), row('f'), row('a', 'other name')],
      async item => item.identity_key === '1'.repeat(64) ? { state: 'failed', error: failure } : { state: 'resolved', profile: profile(item.identity_key[0]) });
    expect(result.rows.map(item => item.identity_key)).toEqual(['a'.repeat(64)]);
    expect(result.failures).toEqual([{ row: row('1'), error: failure }]);
  });
  it('reports no failure when every owner resolves', async () => {
    const result = await resolveQueryIdentityRows([row('1'), row('f')], async item => ({ state: 'resolved', profile: profile(item.identity_key[0]) }));
    expect(result.failures).toEqual([]);
    expect(result.rows).toHaveLength(2);
  });
});
