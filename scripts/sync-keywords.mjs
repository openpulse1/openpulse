// Syncs ENTITY_KEYWORDS from lib/ai/keyword-classifier.ts to DB entities.keywords.
// Matches by entity name (case-insensitive). Only UPDATES existing entities; does not create new ones.
// Usage: node scripts/sync-keywords.mjs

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

// Parse ENTITY_KEYWORDS constant directly from the TS source
const src = fs.readFileSync('/home/lunga/openpulse/lib/ai/keyword-classifier.ts', 'utf8');
const start = src.indexOf('export const ENTITY_KEYWORDS');
const braceOpen = src.indexOf('{', start);
let depth = 0;
let end = braceOpen;
for (let i = braceOpen; i < src.length; i++) {
  if (src[i] === '{') depth++;
  else if (src[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
}
const body = src.slice(braceOpen, end + 1);

// Extract entries: "Entity Name": [ "kw1", "kw2", ... ]
const entryRe = /"([^"]+)"\s*:\s*\[([\s\S]*?)\]/g;
const entries = [];
let m;
while ((m = entryRe.exec(body)) !== null) {
  const name = m[1];
  const listBody = m[2];
  const kws = [...listBody.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  entries.push({ name, keywords: kws });
}
console.log(`Parsed ${entries.length} entity entries from ENTITY_KEYWORDS`);

const { data: dbEntities, error } = await db
  .from('entities')
  .select('id, name, keywords')
  .eq('active', true);
if (error) { console.error(error); process.exit(1); }

let updated = 0;
let unchanged = 0;
let notFound = [];

for (const entry of entries) {
  const keyLower = entry.name.toLowerCase();
  const keywordSet = new Set(entry.keywords.map((k) => k.toLowerCase()));

  // Match strategies, in order:
  // 1. Exact name match
  // 2. DB entity name appears as a keyword in this entry (e.g. "African National Congress" is a kw under "ANC")
  // 3. The entry key appears in DB entity name (e.g. "MK Party" ⊂ "uMkhonto weSizwe Party" — fails, so this is weak)
  let match = dbEntities.find((e) => e.name.toLowerCase() === keyLower);
  if (!match) {
    match = dbEntities.find((e) => keywordSet.has(e.name.toLowerCase()));
  }
  if (!match) {
    match = dbEntities.find((e) => {
      const en = e.name.toLowerCase();
      return en.includes(keyLower) || keyLower.includes(en);
    });
  }
  if (!match) { notFound.push(entry.name); continue; }

  // REPLACE mode — ENTITY_KEYWORDS is canonical per file header comment.
  // Dedupe case-insensitively while preserving original casing of the first seen variant.
  const seen = new Set();
  const canonical = [];
  for (const k of entry.keywords) {
    const key = k.toLowerCase();
    if (!seen.has(key)) { seen.add(key); canonical.push(k); }
  }

  const existingLower = (match.keywords ?? []).map((k) => k.toLowerCase()).sort().join('|');
  const canonicalLower = canonical.map((k) => k.toLowerCase()).sort().join('|');
  if (existingLower === canonicalLower) { unchanged++; continue; }

  const { error: upErr } = await db
    .from('entities')
    .update({ keywords: canonical })
    .eq('id', match.id);
  if (upErr) { console.error(`UPDATE FAILED ${match.name}:`, upErr.message); continue; }
  const added = canonical.filter((k) => !(match.keywords ?? []).some((e) => e.toLowerCase() === k.toLowerCase())).length;
  const removed = (match.keywords ?? []).filter((e) => !canonical.some((k) => k.toLowerCase() === e.toLowerCase())).length;
  console.log(`  ~ ${match.name}: +${added} -${removed} (${canonical.length} total)`);
  updated++;
}

console.log(`\nDONE — updated: ${updated}, unchanged: ${unchanged}, not_found: ${notFound.length}`);
if (notFound.length > 0) {
  console.log('\nNot found in DB (skipped — create via migration if needed):');
  notFound.forEach((n) => console.log(`  - ${n}`));
}
