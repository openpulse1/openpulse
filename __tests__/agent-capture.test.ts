import { expect, it } from 'vitest';
import { captureAgentRequest, captureAgentStage } from '@/lib/ai/agent-capture';

it('isolates concurrent request captures and freezes the recorded values', async () => {
  const data = { id: 'a' };
  const a = captureAgentRequest(async () => { captureAgentStage('retrieval', data); data.id = 'changed'; await Promise.resolve(); captureAgentStage('delivery', { id: 'a' }); return 'a'; });
  const b = captureAgentRequest(async () => { captureAgentStage('retrieval', { id: 'b' }); await Promise.resolve(); return 'b'; });
  const results = await Promise.all([a, b]);
  expect(results[0].events).toEqual([{ stage: 'retrieval', data: { id: 'a' } }, { stage: 'delivery', data: { id: 'a' } }]);
  expect(results[1].events).toEqual([{ stage: 'retrieval', data: { id: 'b' } }]);
});
