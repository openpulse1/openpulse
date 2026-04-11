import { createClient } from '@supabase/supabase-js';
import fs from 'fs';
const envText = fs.readFileSync('/home/lunga/openpulse/.env.local', 'utf8');
const env = Object.fromEntries(envText.split('\n').filter(l => l && !l.startsWith('#') && l.includes('=')).map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
const names = ['ANC','DA','EFF','MK Party','PA','IFP','ATM','IEC','FF+','COPE','BOSA','ACDP','Mcebisi Jonas','AfriForum'];
for (const n of names) {
  const { data } = await db.from('entities').select('id, name, keywords').or(`name.ilike.%${n}%,name.eq.${n}`).limit(3);
  console.log(`"${n}" →`, (data ?? []).map(e => e.name).join(' | ') || '(none)');
}
