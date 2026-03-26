import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { createServiceClient } from '@/lib/supabase/server';

export async function POST(request: NextRequest) {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json();
  const { entity_id } = body as { entity_id: string };

  if (!entity_id) {
    return NextResponse.json({ error: 'entity_id required' }, { status: 400 });
  }

  const db = createServiceClient();

  // Check entity limit
  const { data: client } = await db
    .from('clients')
    .select('entity_limit')
    .eq('id', authed.clientId)
    .single();

  const { count: current } = await db
    .from('client_watchlist')
    .select('id', { count: 'exact', head: true })
    .eq('client_id', authed.clientId);

  if ((current ?? 0) >= (client?.entity_limit ?? 20)) {
    return NextResponse.json({ error: 'Entity limit reached' }, { status: 403 });
  }

  // Add to watchlist
  const { error } = await db
    .from('client_watchlist')
    .upsert({ client_id: authed.clientId, entity_id }, { onConflict: 'client_id,entity_id' });

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({ success: true });
}

export async function DELETE(request: NextRequest) {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json();
  const { entity_id } = body as { entity_id: string };

  const db = createServiceClient();

  await db
    .from('client_watchlist')
    .delete()
    .eq('client_id', authed.clientId)
    .eq('entity_id', entity_id);

  return NextResponse.json({ success: true });
}
