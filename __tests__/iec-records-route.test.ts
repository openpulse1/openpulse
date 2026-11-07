import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({auth: vi.fn(), client: vi.fn(), read: vi.fn()}));
vi.mock('@/lib/auth/get-client', () => ({getCurrentClientOrThrow: mocks.auth, handleAuthError: () => new Response('Unauthorized', {status: 401})}));
vi.mock('@/lib/supabase/server', () => ({createServiceClient: mocks.client}));
vi.mock('@/lib/iec/read', async original => ({...await original<typeof import('@/lib/iec/read')>(), readIecRecords: mocks.read}));
import { GET } from '@/app/api/iec/records/route';
const version = '11111111-1111-4111-8111-111111111111';
const request = (query = '') => new NextRequest(`https://example.test/api/iec/records${query ? '?' + query : ''}`);
beforeEach(() => {vi.clearAllMocks(); mocks.auth.mockResolvedValue({id: 'client-1'}); mocks.client.mockReturnValue({marker: 'service-client'}); mocks.read.mockResolvedValue({source: {id: version}, records: [], next_cursor: null});});
describe('authenticated structured source API', () => {
  it('authenticates before any database client or reader, including invalid queries', async () => {
    mocks.auth.mockRejectedValue(new Error('No tenant'));
    const response = await GET(request('status=staging'));
    expect(response.status).toBe(401); expect(mocks.client).not.toHaveBeenCalled(); expect(mocks.read).not.toHaveBeenCalled();
  });
  it.each(['', 'version=bad', `version=${version}&status=staging`, `version=${version}&limit=101`, `version=${version}&ward=123`])('rejects invalid query %s before database access', async query => {
    const response = await GET(request(query)); expect(response.status).toBe(400);
    expect(await response.json()).toEqual({error: 'INVALID_IEC_QUERY'});
    expect(mocks.client).not.toHaveBeenCalled(); expect(mocks.read).not.toHaveBeenCalled();
  });
  it('passes only the explicit validated edition and filters and disables caching', async () => {
    const response = await GET(request(`version=${version}&limit=10&after=record-01&voting_district=10320017`));
    expect(response.status).toBe(200); expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(mocks.read).toHaveBeenCalledWith({marker: 'service-client'}, {version, limit: 10, after: 'record-01', voting_district: '10320017'});
  });
  it('does not represent an unpublished edition as an empty successful dataset', async () => {
    mocks.read.mockResolvedValue(null); const response = await GET(request(`version=${version}`));
    expect(response.status).toBe(404); expect(await response.json()).toEqual({error: 'PUBLISHED_SOURCE_NOT_FOUND'});
  });
  it('does not expose source/database failure details', async () => {
    mocks.read.mockRejectedValue(new Error('private database details')); const response = await GET(request(`version=${version}`));
    expect(response.status).toBe(503); expect(await response.json()).toEqual({error: 'IEC_RECORDS_UNAVAILABLE'});
  });
});
