import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@clerk/nextjs/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const q = request.nextUrl.searchParams.get('q') || '';
  if (q.length < 1) return NextResponse.json([]);

  const db = createServiceClient();
  const { data } = await db
    .from('entities')
    .select('id, name, type, metadata')
    .or(`name.ilike.%${q}%,slug.ilike.%${q}%`)
    .eq('active', true)
    .order('name', { ascending: true })
    .limit(10);

  return NextResponse.json(data || []);
}
