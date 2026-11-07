import { NextRequest, NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';
import { iecQuerySchema, readIecRecords } from '@/lib/iec/read';

export async function GET(request: NextRequest) {
  try { await getCurrentClientOrThrow(); } catch (error) { return handleAuthError(error); }
  const params = [...request.nextUrl.searchParams];
  if (new Set(params.map(([key]) => key)).size !== params.length) return NextResponse.json({ error: 'DUPLICATE_IEC_QUERY_PARAMETER' }, { status: 400 });
  const parsed = iecQuerySchema.safeParse(Object.fromEntries(params));
  if (!parsed.success) return NextResponse.json({ error: 'INVALID_IEC_QUERY' }, { status: 400 });
  try {
    const result = await readIecRecords(createServiceClient(), parsed.data);
    if (!result) return NextResponse.json({ error: 'PUBLISHED_SOURCE_NOT_FOUND' }, { status: 404 });
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return NextResponse.json({ error: 'IEC_RECORDS_UNAVAILABLE' }, { status: 503 });
  }
}
