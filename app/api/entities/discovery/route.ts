import { searchResponse } from '@/lib/entities/search-response';
import { entitySearchFetch } from '@/lib/entities/search-fetch';
import { NextRequest, NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';
import { entityDiscoveryEnabled, loadQueryEntityEvidenceForConsumer, searchDirectoryProfilesResult } from '@/lib/entities/runtime';
import { safePersonReadDiagnostic, type PersonReadDiagnostic } from '@/lib/entities/person-readiness';

export function GET(request: NextRequest) {
  return searchResponse(request.signal, () => read(request));
}

async function read(request: NextRequest) {
  const directory = request.nextUrl.searchParams.get('mode') === 'directory';
  try { await getCurrentClientOrThrow(request.signal, directory ? entitySearchFetch : undefined); } catch (error) {
    request.signal.throwIfAborted();
    return handleAuthError(error);
  }
  request.signal.throwIfAborted();
  const query = (request.nextUrl.searchParams.get('q') ?? '').trim();
  if (!query || query.length > 4000) return NextResponse.json({ error: 'INVALID_QUERY' }, { status: 400 });
  if (!entityDiscoveryEnabled()) return NextResponse.json([]);
  const db = createServiceClient(directory ? entitySearchFetch : undefined);
  let profiles;
  let directoryIncomplete = false;
  let personDiagnostic: PersonReadDiagnostic | null;
  if (directory) {
    const result = await searchDirectoryProfilesResult(db, query, request.signal);
    profiles = result.profiles;
    directoryIncomplete = Boolean(result.directoryIncomplete);
    personDiagnostic = result.personDiagnostic ? safePersonReadDiagnostic(result.personDiagnostic) : null;
  } else {
    const result = await loadQueryEntityEvidenceForConsumer(db, query);
    profiles = result.bundles.map(bundle => bundle.profile);
    personDiagnostic = result.personDiagnostic;
  }
  request.signal.throwIfAborted();
  // Partial results stay usable; a person-read failure is a status, not a failed response.
  const headers: Record<string, string> = { 'Cache-Control': 'private, no-store' };
  if (directoryIncomplete) headers['X-Directory-Status'] = 'incomplete';
  if (personDiagnostic) {
    headers['X-Person-Evidence-Status'] = 'unavailable';
    if (personDiagnostic.correlationId) headers['X-Person-Evidence-Correlation-Id'] = personDiagnostic.correlationId;
    console.warn('[entities/discovery] person evidence unavailable', JSON.stringify({ event: 'person_evidence_unavailable',
      ...personDiagnostic, retained_profiles: profiles.length }));
  }
  return NextResponse.json(profiles.map(profile => ({
    identityKey: profile.identityKey, name: profile.name, type: profile.type,
    sourceUrl: profile.evidence.sourceUrl, observedAt: profile.evidence.asOf,
    sourceRecord: profile.evidence.recordText, role: profile.role,
  })), { headers });
}
