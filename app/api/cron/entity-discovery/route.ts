import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { boundedFetch } from '@/lib/cron/bounded-fetch';
import { collectParliamentMembers, PARLIAMENT_POLICY } from '@/lib/entities/connectors/parliament';
import { storeRegisterCollection } from '@/lib/entities/repository';
import { entityDiscoveryEnabled } from '@/lib/entities/runtime';
import { refreshPublishedEntityRegisters } from '@/lib/entities/refresh-published-registers';

export const maxDuration = 60;
export async function POST(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!entityDiscoveryEnabled()) return NextResponse.json({ status: 'disabled', health: 'config_error' });
  try {
    const deadline=Date.now()+45000;
    const db = createServiceClient(boundedFetch(deadline));
    const registers=await refreshPublishedEntityRegisters(db,deadline,boundedFetch(deadline));
    const extra=registers.length?{registerRefresh:registers}:{};
    const degraded=registers.some(register=>register.status==='failed'||register.status==='revoked');
    const { data, error } = await db.from('entity_register_heads').select('observed_at,revoked')
      .eq('register_id', PARLIAMENT_POLICY.registerId).maybeSingle();
    if (error) throw new Error('REGISTER_HEAD_UNAVAILABLE');
    if (data?.revoked) return NextResponse.json({ status: 'revoked', health: 'degraded',...extra });
    if (data && Date.now() - Date.parse(data.observed_at) < 86_400_000) return NextResponse.json({ status: 'fresh', health: degraded?'degraded':'healthy_no_items',...extra });
    const result = await storeRegisterCollection(db, await collectParliamentMembers());
    return NextResponse.json({ status: 'stored', health: degraded?'degraded':'healthy', processed: result.records, ...result,...extra });
  } catch {
    console.error('[entity-discovery] refresh failed');
    return NextResponse.json({ error: 'ENTITY_REFRESH_FAILED' }, { status: 503 });
  }
}
