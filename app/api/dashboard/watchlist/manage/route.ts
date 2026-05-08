import { NextRequest, NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function readEntityId(request: NextRequest): Promise<string | null> {
  try {
    const body = await request.json();
    return typeof body?.entity_id === 'string' && UUID_RE.test(body.entity_id)
      ? body.entity_id
      : null;
  } catch {
    return null;
  }
}

export async function POST(request: NextRequest) {
  try {
    const client = await getCurrentClientOrThrow();
    const entityId = await readEntityId(request);

    if (!entityId) {
      return NextResponse.json({ error: 'ENTITY_ID_REQUIRED' }, { status: 400 });
    }

    const supabase = createServiceClient();

    const { data: entity, error: entityError } = await supabase
      .from('entities')
      .select('id, name')
      .eq('id', entityId)
      .eq('active', true)
      .maybeSingle();

    if (entityError) {
      console.error('[watchlist/manage] Entity lookup failed:', entityError);
      return NextResponse.json({ error: 'ENTITY_LOOKUP_FAILED' }, { status: 500 });
    }

    if (!entity) {
      return NextResponse.json({ error: 'ENTITY_NOT_FOUND' }, { status: 404 });
    }

    // Check current count
    const { count } = await supabase
      .from('client_watchlist')
      .select('*', { count: 'exact', head: true })
      .eq('client_id', client.id);

    if (client.entity_limit !== null && (count || 0) >= client.entity_limit) {
      return NextResponse.json({ error: 'ENTITY_LIMIT_REACHED' }, { status: 403 });
    }

    const { error } = await supabase
      .from('client_watchlist')
      .insert({ client_id: client.id, entity_id: entityId });

    if (error?.code === '23505') {
      return NextResponse.json({ success: true, already_tracked: true });
    }

    if (error) {
      console.error('[watchlist/manage] Insert failed:', error);
      return NextResponse.json({ error: 'WATCHLIST_ADD_FAILED' }, { status: 500 });
    }

    // Auto-create default alert rule
    await supabase.from('alerts').insert({
      client_id: client.id,
      entity_id: entityId,
      alert_type: 'threshold_breach',
      title: `Sentiment alert for ${entity.name}`,
      condition_type: 'sentiment_drop',
      threshold_value: -0.5,
      is_active: true,
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    return handleAuthError(err);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const client = await getCurrentClientOrThrow();
    const entityId = await readEntityId(request);

    if (!entityId) {
      return NextResponse.json({ error: 'ENTITY_ID_REQUIRED' }, { status: 400 });
    }

    const supabase = createServiceClient();

    const { error } = await supabase
      .from('client_watchlist')
      .delete()
      .eq('client_id', client.id)
      .eq('entity_id', entityId);

    if (error) {
      console.error('[watchlist/manage] Delete failed:', error);
      return NextResponse.json({ error: 'WATCHLIST_REMOVE_FAILED' }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    return handleAuthError(err);
  }
}
