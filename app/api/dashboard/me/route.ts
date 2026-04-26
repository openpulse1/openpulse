import { auth, currentUser } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET() {
  try {
    let userId: string | null;
    try {
      ({ userId } = await auth());
    } catch (err) {
      console.error('Me route auth error:', err);
      return NextResponse.json({ error: 'UNAUTHENTICATED' }, { status: 401 });
    }

    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const supabase = createServiceClient();

    // Look up client by clerk_user_id
    const { data: client, error } = await supabase
      .from('clients')
      .select('id, name, plan, entity_limit, is_active')
      .eq('clerk_user_id', userId)
      .maybeSingle();

    if (error) {
      console.error('Failed to look up client for userId:', userId, error);
      return NextResponse.json({ error: 'Client lookup failed' }, { status: 500 });
    }

    if (!client) {
      const user = await currentUser();
      const name = user?.firstName
        ? `${user.firstName} ${user.lastName || ''}`.trim()
        : user?.emailAddresses?.[0]?.emailAddress || 'OpenPulse User';
      const email = user?.emailAddresses?.[0]?.emailAddress || `${userId}@clerk.local`;

      const { data: created, error: createError } = await supabase
        .from('clients')
        .insert({
          clerk_user_id: userId,
          name,
          email,
          plan: 'monitor',
          entity_limit: 30,
          is_active: false,
        })
        .select('id, name, plan, entity_limit, is_active')
        .single();

      if (createError || !created) {
        console.error('Failed to create client:', createError);
        return NextResponse.json({ error: 'Client creation failed' }, { status: 500 });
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
