import { getCurrentClientOrThrow } from '@/lib/auth/get-client';

export async function getAuthenticatedClient(): Promise<{ clientId: string; userId: string } | null> {
  try {
    const client = await getCurrentClientOrThrow();
    return { clientId: client.id, userId: client.userId };
  } catch {
    return null;
  }
}
