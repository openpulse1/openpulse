import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;

export function createServiceClient(fetchImpl?: typeof fetch) {
  return createClient(supabaseUrl, supabaseServiceRoleKey, {
    ...(fetchImpl ? { global: { fetch: fetchImpl } } : {}),
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}
