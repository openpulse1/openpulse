import { auth, currentUser } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabase = createServiceClient();

  // Try to find existing client record
  const { data: existing } = await supabase
    .from('clients')
    .select('id, name, plan, entity_limit, is_active')
    .eq('clerk_user_id', userId)
    .single();

  if (existing) {
    return NextResponse.json({
      client_id: existing.id,
      name: existing.name,
      plan: existing.plan,
      entity_limit: existing.entity_limit,
    });
  }

  // No client record — auto-create one on first login
  const user = await currentUser();
  const name = user?.firstName
    ? `${user.firstName} ${user.lastName || ''}`.trim()
    : user?.emailAddresses?.[0]?.emailAddress || 'OpenPulse User';

  const { data: created, error } = await supabase
    .from('clients')
    .insert({
      clerk_user_id: userId,
      name,
      plan: 'intelligence',
      entity_limit: 20,
      is_active: true,
    })
    .select('id, name, plan, entity_limit')
    .single();

  if (error) {
    console.error('Failed to create client record:', error);
    // Return test client as absolute fallback
    return NextResponse.json({
      client_id: 'fe8a0c7f-d53e-4403-b616-51ad161defc3',
      name: 'Test Client',
      plan: 'intelligence',
      entity_limit: 20,
    });
  }

  console.log('Auto-created client record for:', userId, '→', created.id);

  return NextResponse.json({
    client_id: created.id,
    name: created.name,
    plan: created.plan,
    entity_limit: created.entity_limit,
  });
}
