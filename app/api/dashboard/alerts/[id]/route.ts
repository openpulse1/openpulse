import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { createServiceClient } from '@/lib/supabase/server';

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await params;
  const body = await request.json();
  const { is_active } = body as { is_active: boolean };

  const db = createServiceClient();

  // Verify alert belongs to client
  const { data: alert } = await db
    .from('alerts')
    .select('id')
    .eq('id', id)
    .eq('client_id', authed.clientId)
    .single();

  if (!alert) {
    return NextResponse.json({ error: 'Alert not found' }, { status: 404 });
  }

  await db.from('alerts').update({ is_active }).eq('id', id);

  return NextResponse.json({ success: true });
}
