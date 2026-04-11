import { createClient } from '@supabase/supabase-js';
import fs from 'fs';
const envText = fs.readFileSync('/home/lunga/openpulse/.env.local', 'utf8');
const env = Object.fromEntries(envText.split('\n').filter(l => l && !l.startsWith('#') && l.includes('=')).map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
const { data } = await db.from('entities').select('name, type, keywords').eq('active', true).eq('type', 'political_party').order('name');
console.log('POLITICAL PARTIES:');
for (const e of data ?? []) console.log(`  ${e.name}  (kws=${(e.keywords ?? []).length})`);
