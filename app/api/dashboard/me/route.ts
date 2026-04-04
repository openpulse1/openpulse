import { auth, currentUser } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET() {
  try {
    const { userId } = await auth();
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const supabase = createServiceClient();

    // Look up client by clerk_user_id
    const { data: client, error } = await supabase
      .from('clients')
      .select('id, name, plan, entity_limit, is_active')
      .eq('clerk_user_id', userId)
      .single();

    if (error || !client) {
      console.error('No client found for userId:', userId, error);
      // Auto-create client record
      const user = await currentUser();
      const name = user?.firstName
        ? `${user.firstName} ${user.lastName || ''}`.trim()
        : user?.emailAddresses?.[0]?.emailAddress || 'OpenPulse User';
      const email = user?.emailAddresses?.[0]?.emailAddress || '';

      const { data: created, error: createError } = await supabase
        .from('clients')
        .insert({
          clerk_user_id: userId,
          name,
          email,
          plan: 'enterprise',
          entity_limit: 1000,
          is_active: true,
        })
        .select('id, name, plan, entity_limit')
        .single();

      if (createError || !created) {
        console.error('Failed to create client:', createError);
        return NextResponse.json({
          client_id: 'fe8a0c7f-d53e-4403-b616-51ad161defc3',
          name: 'Test',
          plan: 'enterprise',
          entity_limit: 1000,
        });
      }

      return NextResponse.json({
        client_id: created.id,
        name: created.name,
        plan: created.plan,
        entity_limit: created.entity_limit,
      });
    }

    return NextResponse.json({
      client_id: client.id,
      name: client.name,
      plan: client.plan,
      entity_limit: client.entity_limit,
    });
  } catch (err) {
    console.error('Me route error:', err);
    return NextResponse.json({ error: 'Server error' }, { status: 500 });
  }
}
