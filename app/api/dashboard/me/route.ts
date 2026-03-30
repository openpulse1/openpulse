import { NextResponse } from 'next/server';
import { auth } from '@clerk/nextjs/server';
import { createServiceClient } from '@/lib/supabase/server';

const TEST_CLIENT_ID = 'fe8a0c7f-d53e-4403-b616-51ad161defc3';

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
    // Fallback to test client for development/testing
    return NextResponse.json({
      client_id: TEST_CLIENT_ID,
      name: 'Internal Test',
      plan: 'pro',
      entity_limit: 1000,
      is_test: true,
    });
  }

  return NextResponse.json({
    client_id: client.id,
    name: client.name,
    plan: client.plan,
    entity_limit: client.entity_limit,
  });
}
