// R0: extract keywords for the frozen questions with PULSE's own extractKeywords (DeepSeek), once.
// Writes {questionId: keywords}. A question whose result equals the fallback is counted, since
// extractKeywords falls back silently on a provider failure. Prints counts only.
// Usage: AZURE_OPENAI_API_KEY=... npx tsx scripts/retrieval/r0-keywords.mts <questions.json> <out.json>
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { extractKeywords } from '../../lib/knowledge/extract-keywords';

const [questionsPath, outPath] = process.argv.slice(2);
if (!questionsPath || !outPath) throw new Error('usage: r0-keywords.mts <questions.json> <out.json>');
const { questions } = JSON.parse(readFileSync(questionsPath, 'utf8')) as { questions: { id: string; question: string }[] };
const out: Record<string, string> = existsSync(outPath) ? JSON.parse(readFileSync(outPath, 'utf8')) : {};
const simplify = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
let fresh = 0;
let fellBack = 0;
for (const q of questions) {
  if (out[q.id]) continue;
  out[q.id] = await extractKeywords(q.question);
  if (out[q.id] === simplify(q.question)) fellBack++;
  fresh++;
}
writeFileSync(outPath, JSON.stringify(out, null, 1));
console.log(`questions=${questions.length} extracted_now=${fresh} fell_back=${fellBack}`);
