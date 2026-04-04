import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@clerk/nextjs/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function POST(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { entity_id } = await request.json();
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

  // Check current count
  const { count } = await supabase
    .from('client_watchlist')
    .select('*', { count: 'exact', head: true })
    .eq('client_id', client.id);

  if ((count || 0) >= client.entity_limit) {
    return NextResponse.json({ error: 'Entity limit reached' }, { status: 403 });
  }

  const { error } = await supabase
    .from('client_watchlist')
    .insert({ client_id: client.id, entity_id });

  if (error && error.code !== '23505') {
    console.error('Insert error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  // Auto-create default alert rule
  const { data: entity } = await supabase
    .from('entities')
    .select('name')
    .eq('id', entity_id)
    .single();
  const entityName = entity?.name || 'Entity';

  await supabase
    .from('alerts')
    .insert({
      client_id: client.id,
      entity_id,
      alert_type: 'threshold_breach',
      title: `Sentiment alert for ${entityName}`,
      condition_type: 'sentiment_drop',
      threshold_value: -0.5,
      is_active: true,
    });

  return NextResponse.json({ success: true });
}

export async function DELETE(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { entity_id } = await request.json();

  const supabase = createServiceClient();

  const { data: client } = await supabase
    .from('clients')
    .select('id')
    .eq('clerk_user_id', userId)
    .single();

  if (!client) {
    return NextResponse.json({ error: 'Client not found' }, { status: 404 });
  }

  await supabase
    .from('client_watchlist')
    .delete()
    .eq('client_id', client.id)
    .eq('entity_id', entity_id);

  return NextResponse.json({ success: true });
}
