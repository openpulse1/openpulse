import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { RerankCommand } from '@aws-sdk/client-bedrock-agent-runtime';
import { createBedrockAuth } from '../provider.mjs';
import { createCohereClient } from '../cohere.mjs';

test('Cohere signs with the same renewed identity as the bearer client', async () => {
  let clock = Date.now();
  let loads = 0;
  mock.method(Date, 'now', () => clock);
  const auth = createBedrockAuth({
    now: () => clock,
    loadCredentials: async () => ({
      accessKeyId: `DUMMY_ID_${++loads}`, secretAccessKey: 'dummy-secret',
      sessionToken: `dummy-session-${loads}`, expiration: new Date(clock + 900_000),
    }),
    generateToken: async ({ credentials }) => `bearer-for-${credentials.accessKeyId}`,
  });
  const signed = [];
  const client = createCohereClient({ auth, requestHandler: {
    async handle(request) {
      signed.push(request.headers);
      return { response: { statusCode: 200, headers: { 'content-type': 'application/json' },
        body: Readable.from([JSON.stringify({ results: [{ index: 0, relevanceScore: 0.9 }] })]) } };
    },
  } });
  const input = {
    queries: [{ type: 'TEXT', textQuery: { text: 'water' } }],
    sources: [{ type: 'INLINE', inlineDocumentSource: { type: 'TEXT', textDocument: { text: 'water services' } } }],
    rerankingConfiguration: { type: 'BEDROCK_RERANKING_MODEL', bedrockRerankingConfiguration: {
      modelConfiguration: { modelArn: 'arn:aws:bedrock:us-east-1::foundation-model/cohere.rerank-v3-5:0' }, numberOfResults: 1,
    } },
  };
  try {
    assert.equal(await auth.provideToken(), 'bearer-for-DUMMY_ID_1');
    assert.equal((await client.send(new RerankCommand(input))).results[0].index, 0);
    clock += 660_000;
    assert.equal(await auth.provideToken(), 'bearer-for-DUMMY_ID_2');
    await client.send(new RerankCommand(input));
    assert.equal(loads, 2);
    for (let index = 0; index < 2; index += 1) {
      assert.match(signed[index].authorization, new RegExp(`^AWS4-HMAC-SHA256 Credential=DUMMY_ID_${index + 1}/`));
      assert.equal(signed[index]['x-amz-security-token'], `dummy-session-${index + 1}`);
      assert.doesNotMatch(signed[index].authorization, /Bearer/);
    }
  } finally {
    client.destroy();
    mock.restoreAll();
  }
});
