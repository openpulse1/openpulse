import { NextResponse } from 'next/server';
import { auth } from '@clerk/nextjs/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();
  const { data: client } = await db
    .from('clients')
    .select('id, name, plan, entity_limit')
    .eq('clerk_user_id', userId)
    .single();

  if (!client) {
    return NextResponse.json({
      client_id: null,
      name: null,
      plan: 'trial',
      entity_limit: 8,
    });
  }

  return NextResponse.json({
    client_id: client.id,
    name: client.name,
    plan: client.plan,
    entity_limit: client.entity_limit,
  });
}
