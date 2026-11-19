import type { SupabaseClient } from '@supabase/supabase-js';

export async function sourceFailureCount(db: SupabaseClient, source: string, failed: boolean): Promise<number> {
  const { data, error } = await db.rpc('record_scheduler_source_health', { p_source: source, p_failed: failed });
  if (error || !Number.isInteger(data) || data < 0) throw new Error('SOURCE_HEALTH_WRITE_FAILED');
  return data;
}
