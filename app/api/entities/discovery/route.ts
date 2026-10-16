import { NextRequest, NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';
import { entityDiscoveryEnabled, loadQueryEntityEvidence, searchDirectoryProfiles } from '@/lib/entities/runtime';

export async function GET(request: NextRequest) {
  try { await getCurrentClientOrThrow(); } catch (error) { return handleAuthError(error); }
  const query = (request.nextUrl.searchParams.get('q') ?? '').trim();
  if (!query || query.length > 4000) return NextResponse.json({ error: 'INVALID_QUERY' }, { status: 400 });
  if (!entityDiscoveryEnabled()) return NextResponse.json([]);
  const db = createServiceClient();
  const profiles = request.nextUrl.searchParams.get('mode') === 'directory'
    ? await searchDirectoryProfiles(db, query)
    : (await loadQueryEntityEvidence(db, query)).map(bundle => bundle.profile);
  return NextResponse.json(profiles.map(profile => ({
    identityKey: profile.identityKey, name: profile.name, type: profile.type,
    sourceUrl: profile.evidence.sourceUrl, observedAt: profile.evidence.asOf,
    sourceRecord: profile.evidence.recordText, role: profile.role,
  })), { headers: { 'Cache-Control': 'private, no-store' } });
}
