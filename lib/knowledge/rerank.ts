import { z } from 'zod';
import { UUID } from './index-search';

const endpoint = 'https://openpulse1-api-resource.services.ai.azure.com/providers/microsoft/v1/systemone';
export const decisionScope = 'https://cognitiveservices.azure.com/.default';
const model = 'Decision-1.1';
type Passage = { id?: string | null; content?: string | null; source_title?: string | null;
  title?: string | null; parent_document_id?: string | null; source_url?: string | null };
type Options = {
  mode: 'batch' | 'pairwise';
  floor?: number;
  keepAtLeastOne?: boolean;
  perDocument?: number;
  timeoutMs?: number;
  token?: (signal: AbortSignal) => Promise<string>;
  budget?: TokenBudget;
  shadow?: boolean;
};
type Reason = 'auth' | 'timeout' | 'http' | 'transport' | 'malformed' | 'token_cap' | 'invalid_input';
class Failure extends Error {
  constructor(readonly reason: Reason) { super(reason); }
}

// Reserve before every dispatch, including retries and concurrent pairs. Keep
// the entire reservation for failed/unknown usage. Never start on credit.
export class TokenBudget {
  used = 0;
  constructor(readonly cap: number) {}
  reserve(body: string) {
    const bound = Buffer.byteLength(body) + 512;
    if (this.used + bound > this.cap) throw new Failure('token_cap');
    this.used += bound;
    return (actual: number) => {
      this.used += actual - bound;
      if (actual > bound) throw new Failure('token_cap');
    };
  }
}

let identity: import('@azure/identity').ManagedIdentityCredential | undefined;
async function managed(signal: AbortSignal) {
  const { ManagedIdentityCredential } = await import('@azure/identity');
  signal.throwIfAborted();
  identity ??= new ManagedIdentityCredential();
  return (await identity.getToken(decisionScope, { abortSignal: signal })).token;
}

async function auth(signal: AbortSignal, token = managed): Promise<Record<string, string>> {
  const key = process.env.KNOWLEDGE_DECISION_API_KEY?.trim();
  if (key) return { 'api-key': key };
  const bearer = await token(signal).catch(() => '');
  if (!bearer.trim()) throw new Failure('auth');
  return { Authorization: 'Bearer ' + bearer };
}

function request(question: string, rows: Passage[], pair: boolean) {
  const passages = rows.map((row, i) => ['p' + String(i + 1).padStart(2, '0'),
    { source: row.source_title || row.title || '', text: row.content!.slice(0, 3000) }] as const);
  if (pair) return { model, state: { question, passage: passages[0][1] }, questions: {
    relevant: { type: 'noul', instructions: 'Does `passage.text` state the facts needed to answer `question`?',
      criteria: {
        true: '`passage.text` itself contains the specific fact, name, number or provision that `question` asks for',
        false: '`passage.text` is about another subject, or only mentions the topic without the asked-for fact',
      } },
  } };
  const questions = Object.fromEntries(passages.map(([key]) => [key, {
    type: 'noul', instructions: 'Does `passages.' + key + '.text` state the facts needed to answer `question`?',
    criteria: { true: 'That passage itself contains the specific fact, name, number or provision asked for',
      false: 'That passage is about another subject, or only mentions the topic' },
  }]));
  return { model, state: { question, passages: Object.fromEntries(passages) }, questions };
}

const schema = z.object({
  answers: z.record(z.string(), z.object({ noul: z.number().min(0).max(1) })),
  usage: z.object({ input_tokens: z.int().positive() }),
});
type Usage = { calls: number; tokens: number };
async function post(payload: ReturnType<typeof request>, headers: Record<string, string>,
  signal: AbortSignal, usage: Usage, budget?: TokenBudget): Promise<number[]> {
  const body = JSON.stringify(payload);
  const keys = Object.keys(payload.questions);
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    const settle = budget?.reserve(body);
    usage.calls++;
    const response = await fetch(endpoint, { method: 'POST', redirect: 'error', cache: 'no-store',
      signal, headers: { ...headers, 'Content-Type': 'application/json' }, body });
    if (!response.ok) {
      await response.body?.cancel();
      if (!attempt && (response.status === 429 || response.status >= 500)) continue;
      throw new Failure([401, 403].includes(response.status) ? 'auth' : 'http');
    }
    const parsed = schema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new Failure('malformed');
    const { answers, usage: { input_tokens } } = parsed.data;
    usage.tokens += input_tokens;
    settle?.(input_tokens);
    if (Object.keys(answers).length !== keys.length || keys.some(k => !answers[k])) throw new Failure('malformed');
    return keys.map(k => answers[k].noul);
  }
  throw new Failure('http');
}

async function probabilities(question: string, rows: Passage[], options: Options, signal: AbortSignal, usage: Usage) {
  const headers = await auth(signal, options.token);
  const send = (group: Passage[]) => post(request(question, group, options.mode === 'pairwise'),
    headers, signal, usage, options.budget);
  if (options.mode === 'batch') return send(rows);
  let next = 0;
  const scores: number[] = [];
  await Promise.all(Array.from({ length: Math.min(8, rows.length) }, async () => {
    while (next < rows.length) {
      const index = next++;
      scores[index] = (await send([rows[index]]))[0];
    }
  }));
  return scores;
}

function select<T extends Passage>(rows: T[], scores: number[], options: Options) {
  const counts = new Map<string, number>();
  const sorted = rows.map((row, i) => ({ row, p: scores[i] })).sort((a, b) => b.p - a.p);
  return sorted.filter(({ row, p }, i) => {
    if (p < (options.floor ?? 0) && !(i === 0 && options.keepAtLeastOne)) return false;
    const key = row.parent_document_id || row.source_url || row.source_title || row.title || row.id!;
    const count = counts.get(key) ?? 0;
    if (count >= (options.perDocument ?? Infinity)) return false;
    counts.set(key, count + 1);
    return true;
  }).map(item => item.row);
}

export async function rerank<T extends Passage>(question: string, input: T[], options: Options) {
  const start = performance.now();
  const rows = input.slice(0, options.mode === 'batch' ? 20 : 50);
  const usage = { calls: 0, tokens: 0 };
  const controller = new AbortController();
  const deadline = options.timeoutMs ?? 2500;
  const timer = setTimeout(() => controller.abort(), deadline);
  const timeout = new Promise<never>((_, reject) => controller.signal.addEventListener('abort',
    () => reject(new Failure('timeout')), { once: true }));
  let output = input;
  let scores: number[] = [];
  let fallback: Reason | null = null;
  try {
    if (rows.some(r => !r.id || !UUID.test(r.id) || !r.content?.trim()) ||
        new Set(rows.map(r => r.id)).size !== rows.length) throw new Failure('invalid_input');
    if (rows.length) {
      scores = await Promise.race([timeout, probabilities(question, rows, options, controller.signal, usage)]);
      if (performance.now() - start >= deadline) throw new Failure('timeout');
      output = select(rows, scores, options);
    }
  } catch (error) {
    fallback = error instanceof Failure ? error.reason : 'transport';
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  const ids = (items: T[]) => items.map(r => r.id).filter(id => id && UUID.test(id));
  const log = { ...usage, mode: options.mode, shadow: !!options.shadow, input_ids: ids(rows),
    output_ids: ids(output), probabilities: scores, latency_ms: Math.round(performance.now() - start), fallback };
  console.log('[knowledge/rerank]', JSON.stringify(log));
  return { rows: output, log };
}
