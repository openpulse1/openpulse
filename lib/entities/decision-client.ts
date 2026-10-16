import { z } from 'zod';

export interface DecisionConfig {
  endpoint: string;
  deployment: string;
  apiKey: string;
  timeoutMs?: number;
}

export interface DecisionQuestion {
  instructions: string;
  criteria: Record<string, string>;
}

const probability = z.number().min(0).max(1);
const answerSchema = z.object({
  type: z.literal('choice'), choice: z.string(), confidence: probability.optional(),
  probabilities: z.record(z.string(), probability),
});
const responseSchema = z.object({
  answers: z.object({ decision: answerSchema }),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() }),
});

function validateConfig(config: DecisionConfig): number {
  const url = new URL(config.endpoint);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.services.ai.azure.com') ||
      url.pathname !== '/providers/microsoft/v1/systemone' || url.port || url.username ||
      url.password || url.search || url.hash || !config.apiKey.trim() ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(config.deployment)) throw new Error('INVALID_DECISION_CONFIG');
  const timeout = config.timeoutMs ?? 5000;
  if (!Number.isInteger(timeout) || timeout < 100 || timeout > 15000) throw new Error('INVALID_DECISION_TIMEOUT');
  return timeout;
}

async function boundedResponse(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('INVALID_DECISION_RESPONSE');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 65536) throw new Error('DECISION_RESPONSE_TOO_LARGE');
      chunks.push(part.value);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new Error('INVALID_DECISION_RESPONSE');
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Background decision assessment only. A model score never authorizes publication. */
export function createDecisionClient(config: DecisionConfig, fetcher: typeof fetch = fetch) {
  const timeoutMs = validateConfig(config);
  return {
    async assess(state: string, question: DecisionQuestion, signal?: AbortSignal) {
      const keys = Object.keys(question.criteria);
      if (!state.trim() || !question.instructions.trim() || keys.length < 2 || keys.length > 10 ||
          keys.some(key => !/^[a-zA-Z0-9_-]{1,64}$/.test(key) || !question.criteria[key].trim())) {
        throw new Error('INVALID_DECISION_QUESTION');
      }
      const body = JSON.stringify({ model: config.deployment, state,
        questions: { decision: { type: 'choice', ...question } } });
      if (Buffer.byteLength(body, 'utf8') > 12000) throw new Error('DECISION_INPUT_TOO_LARGE');
      const deadline = AbortSignal.timeout(timeoutMs);
      const cancellation = signal ? AbortSignal.any([signal, deadline]) : deadline;
      cancellation.throwIfAborted();
      const started = performance.now();
      const response = await fetcher(config.endpoint, { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'api-key': config.apiKey }, body, signal: cancellation });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`DECISION_HTTP_${response.status}`);
      }
      const parsed = responseSchema.safeParse(await boundedResponse(response));
      cancellation.throwIfAborted();
      if (!parsed.success) throw new Error('INVALID_DECISION_RESPONSE');
      const answer = parsed.data.answers.decision;
      const returnedKeys = Object.keys(answer.probabilities);
      const sum = Object.values(answer.probabilities).reduce((total, value) => total + value, 0);
      if (!keys.includes(answer.choice) || returnedKeys.length !== keys.length ||
          returnedKeys.some(key => !keys.includes(key)) || Math.abs(sum - 1) > 0.001) {
        throw new Error('INVALID_DECISION_OPTIONS');
      }
      return { ...answer, usage: parsed.data.usage, latencyMs: Math.round(performance.now() - started),
        deployment: config.deployment, clientVisible: false as const };
    },
  };
}
