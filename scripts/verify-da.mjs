import { createClient } from '@supabase/supabase-js';
import fs from 'fs';
const envText = fs.readFileSync('/home/lunga/openpulse/.env.local', 'utf8');
const env = Object.fromEntries(envText.split('\n').filter(l => l && !l.startsWith('#') && l.includes('=')).map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
const { data: da } = await db.from('entities').select('id, name').ilike('name', 'Democratic Alliance').single();
const { count, error } = await db.from('articles').select('id', { count: 'exact', head: true }).filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: da.id }]));
console.log('DA entity_id:', da.id);
console.log('DA article count via filter cs:', count, error?.message ?? '');
