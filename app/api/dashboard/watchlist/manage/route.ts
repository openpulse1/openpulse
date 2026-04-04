import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@clerk/nextjs/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function POST(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json();
  const { entity_id } = body as { entity_id: string };

  if (!entity_id) {
    return NextResponse.json({ error: 'entity_id required' }, { status: 400 });
  }

  const supabase = createServiceClient();

  const { data: client } = await supabase
    .from('clients')
    .select('id, entity_limit')
    .eq('clerk_user_id', userId)
    .single();

  if (!client) {
    return NextResponse.json({ error: 'Client not found' }, { status: 404 });
  }

  const clientId = client.id;

  // Check current count
  const { count: current } = await supabase
    .from('client_watchlist')
    .select('id', { count: 'exact', head: true })
    .eq('client_id', clientId);

  if ((current ?? 0) >= (client.entity_limit ?? 20)) {
    return NextResponse.json({ error: 'Entity limit reached' }, { status: 403 });
  }

  // Add to client_watchlist
  const { error } = await supabase
    .from('client_watchlist')
    .upsert({ client_id: clientId, entity_id }, { onConflict: 'client_id,entity_id' });

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({ success: true, entity_id });
}

export async function DELETE(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json();
  const { entity_id } = body as { entity_id: string };

  const supabase = createServiceClient();

  const { data: client } = await supabase
    .from('clients')
    .select('id')
    .eq('clerk_user_id', userId)
    .single();

  if (!client) {
    return NextResponse.json({ error: 'Client not found' }, { status: 404 });
  }

  const clientId = client.id;

  await supabase
    .from('client_watchlist')
    .delete()
    .eq('client_id', clientId)
    .eq('entity_id', entity_id);

  return NextResponse.json({ success: true });
}
