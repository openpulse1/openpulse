import { auth } from '@clerk/nextjs/server';
import { createServiceClient } from '@/lib/supabase/server';

const TEST_CLIENT_ID = 'fe8a0c7f-d53e-4403-b616-51ad161defc3';

export async function getAuthenticatedClient(): Promise<{ clientId: string; userId: string } | null> {
  const { userId } = await auth();
  if (!userId) return null;

  const db = createServiceClient();
  const { data: client } = await db
    .from('clients')
    .select('id')
    .eq('clerk_user_id', userId)
    .single();

  if (client) {
    return { clientId: client.id, userId };
  }

  // Fallback: use test client for development/testing
  return { clientId: TEST_CLIENT_ID, userId };
}
