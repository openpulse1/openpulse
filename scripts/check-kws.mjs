import { createClient } from '@supabase/supabase-js';
import fs from 'fs';
const envText = fs.readFileSync('/home/lunga/openpulse/.env.local', 'utf8');
const env = Object.fromEntries(envText.split('\n').filter(l => l && !l.startsWith('#') && l.includes('=')).map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
for (const n of ['Democratic Alliance', 'African National Congress']) {
  const { data } = await db.from('entities').select('name, keywords').eq('name', n).single();
  console.log(`\n${n} (${data.keywords.length} kws):`);
  console.log('  ' + data.keywords.join(' | '));
}
