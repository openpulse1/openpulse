import { createClient } from '@supabase/supabase-js';
import fs from 'fs';

const envText = fs.readFileSync('/home/lunga/openpulse/.env.local', 'utf8');
const env = Object.fromEntries(
  envText.split('\n').filter(l => l && !l.startsWith('#') && l.includes('=')).map(l => {
    const i = l.indexOf('=');
    return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
  })
);

const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

// Sample 5 tagged articles
const { data: sample } = await db
  .from('articles')
  .select('id, title, source_name, entity_mentions')
  .not('entity_mentions', 'is', null)
  .neq('entity_mentions', '[]')
  .limit(5);

console.log('SAMPLE TAGGED ARTICLES:');
for (const a of sample ?? []) {
  console.log('---');
  console.log('id:', a.id);
  console.log('source:', a.source_name);
  console.log('title:', (a.title ?? '').slice(0, 80));
  console.log('entity_mentions:', JSON.stringify(a.entity_mentions));
}

// Pick first entity_id from the first tagged article, re-query with .contains
const firstEid = sample?.[0]?.entity_mentions?.[0]?.entity_id;
if (firstEid) {
  console.log('\nTrying .contains for entity_id:', firstEid);
  const { count } = await db
    .from('articles')
    .select('id', { count: 'exact', head: true })
    .contains('entity_mentions', [{ entity_id: firstEid }]);
  console.log('count via .contains:', count);

  // Also try .contains with just an object, not array
  const { count: c2 } = await db
    .from('articles')
    .select('id', { count: 'exact', head: true })
    .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: firstEid }]));
  console.log('count via filter cs:', c2);
}

// Top 10 via in-memory grouping of tagged articles
console.log('\nTOP 10 ENTITIES BY ARTICLE COUNT (in-memory aggregation, page through all):');
const { data: entities } = await db.from('entities').select('id, name').eq('active', true);
const idToName = new Map((entities ?? []).map((e) => [e.id, e.name]));
const countByEntity = new Map();

let from = 0;
const pageSize = 1000;
let totalRows = 0;
while (true) {
  const { data: page, error } = await db
    .from('articles')
    .select('entity_mentions')
    .not('entity_mentions', 'is', null)
    .neq('entity_mentions', '[]')
    .range(from, from + pageSize - 1);
  if (error) { console.error(error); break; }
  if (!page || page.length === 0) break;
  for (const row of page) {
    const ems = row.entity_mentions;
    if (Array.isArray(ems)) {
      for (const m of ems) {
        if (m?.entity_id) countByEntity.set(m.entity_id, (countByEntity.get(m.entity_id) ?? 0) + 1);
      }
    }
  }
  totalRows += page.length;
  if (page.length < pageSize) break;
  from += pageSize;
}
console.log('scanned rows:', totalRows);
const sorted = [...countByEntity.entries()].sort((a, b) => b[1] - a[1]);
sorted.slice(0, 10).forEach(([id, c], i) => {
  const name = idToName.get(id) ?? `(unknown ${id.slice(0, 8)})`;
  console.log(`  ${String(i+1).padStart(2)}. ${name.padEnd(40)} ${c}`);
});
