import { auth } from '@clerk/nextjs/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function getAuthenticatedClient(): Promise<{ clientId: string; userId: string } | null> {
  const { userId } = await auth();
  if (!userId) return null;

  const db = createServiceClient();
  const { data: client } = await db
    .from('clients')
    .select('id')
    .eq('clerk_user_id', userId)
    .single();

  if (!client) return null;
  return { clientId: client.id, userId };
}
