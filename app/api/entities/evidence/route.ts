import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';
import { createConnectionRepository } from '@/lib/entities/connection-repository';
import { entityDiscoveryEnabled } from '@/lib/entities/runtime';

export async function GET(request: NextRequest) {
  try { await getCurrentClientOrThrow(); } catch (error) { return handleAuthError(error); }
  const entityId = request.nextUrl.searchParams.get('id');
  const limit = Number(request.nextUrl.searchParams.get('limit') ?? 20);
  if (!z.uuid().safeParse(entityId).success || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    return NextResponse.json({ error: 'INVALID_EVIDENCE_LOOKUP' }, { status: 400 });
  }
  const headers = { 'Cache-Control': 'private, no-store' };
  if (!entityDiscoveryEnabled()) return NextResponse.json({ citations: [], nextCursor: null }, { headers });
  try {
    const repository = createConnectionRepository(createServiceClient());
    const result = await repository.lookupEntityEvidence(entityId!, limit, request.nextUrl.searchParams.get('cursor'));
    return NextResponse.json(result, { headers });
  } catch (error) {
    const invalid = error instanceof Error && error.message === 'INVALID_EVIDENCE_LOOKUP';
    return NextResponse.json({ error: invalid ? 'INVALID_EVIDENCE_LOOKUP' : 'ENTITY_EVIDENCE_UNAVAILABLE' },
      { status: invalid ? 400 : 503, headers });
  }
}
