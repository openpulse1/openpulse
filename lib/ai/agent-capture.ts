import { AsyncLocalStorage } from 'node:async_hooks';

type CaptureEvent = { stage: string; data: unknown };
const captures = new AsyncLocalStorage<CaptureEvent[]>();

/** Private, opt-in request capture for acceptance runners. There is no HTTP
 * switch or production log of query/content. Concurrent requests are isolated.
 * The runner owns persistence and must restrict captures to approved evidence. */
export async function captureAgentRequest<T>(run: () => Promise<T>): Promise<{ result: T; events: CaptureEvent[] }> {
  const events: CaptureEvent[] = [];
  const result = await captures.run(events, run);
  return { result, events };
}

export function captureAgentStage(stage: string, data: unknown): void {
  const events = captures.getStore();
  if (!events) return;
  if (events.length >= 200) return;
  // Capture owns its data; a later mutation cannot rewrite the evidence record.
  events.push({ stage, data: structuredClone(data) });
}
