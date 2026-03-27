import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@clerk/nextjs/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const q = request.nextUrl.searchParams.get('q');
  if (!q || q.length < 2) {
    return NextResponse.json({ entities: [] });
  }

  const db = createServiceClient();
  const { data: entities, error } = await db
    .from('entities')
    .select('id, name, type')
    .ilike('name', `%${q}%`)
    .eq('active', true)
    .order('name')
    .limit(10);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({
    entities: (entities ?? []).map((e) => ({
      id: e.id,
      name: e.name,
      entity_type: e.type,
    })),
  });
}
