// R0: embed the frozen questions with PULSE's own embedText, once. The cache is keyed by the
// question text, so a rerun or a new question pays only for what is new. Prints counts only.
// Usage: OPENAI_API_KEY=... npx tsx scripts/retrieval/r0-embed.mts <questions.json> <cache.json>
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { embedText } from '../../lib/knowledge/embed';

const [questionsPath, cachePath] = process.argv.slice(2);
if (!questionsPath || !cachePath) throw new Error('usage: r0-embed.mts <questions.json> <cache.json>');
const { questions } = JSON.parse(readFileSync(questionsPath, 'utf8')) as { questions: { id: string; question: string }[] };
const cache: Record<string, number[]> = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) : {};
const key = (q: string) => createHash('sha256').update(`text-embedding-3-small\n${q}`).digest('hex');
let fresh = 0;
for (const q of questions) {
  const k = key(q.question);
  if (cache[k]) continue;
  cache[k] = await embedText(q.question);
  if (cache[k].length !== 1536) throw new Error(`unexpected embedding length for ${q.id}`);
  fresh++;
}
writeFileSync(cachePath, JSON.stringify(cache));
console.log(`questions=${questions.length} embedded_now=${fresh} cached=${questions.length - fresh}`);
