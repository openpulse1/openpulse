import { describe, expect, it } from 'vitest';
import { MODEL_ARN } from '../src/config';
import { buildRerankInput, rerankDocument, rerankQuery, truncateUtf8, RequestInvalidError } from '../src/request';
import { offlineTransport } from '../src/transport';
import { fakeAws, rankedBody } from './fake-aws';

describe('request construction', () => {
  it('matches the documented Rerank request shape', () => {
    const input = buildRerankInput('What local government issues are being reported?', ['doc one', 'doc two']);
    expect(input).toEqual({
      queries: [{ type: 'TEXT', textQuery: { text: 'What local government issues are being reported?' } }],
      sources: [
        { type: 'INLINE', inlineDocumentSource: { type: 'TEXT', textDocument: { text: 'doc one' } } },
        { type: 'INLINE', inlineDocumentSource: { type: 'TEXT', textDocument: { text: 'doc two' } } },
      ],
      rerankingConfiguration: {
        type: 'BEDROCK_RERANKING_MODEL',
        bedrockRerankingConfiguration: {
          modelConfiguration: { modelArn: 'arn:aws:bedrock:us-east-1::foundation-model/cohere.rerank-v3-5:0' },
          numberOfResults: 2,
        },
      },
    });
    expect(input).not.toHaveProperty('nextToken');
  });

  it('is serialised by the real SDK to the Rerank endpoint, signed, with that exact body', async () => {
    const { handler, calls } = fakeAws(() => ({ status: 200, body: rankedBody([1, 0]) }));
    const transport = offlineTransport(handler);
    const input = buildRerankInput('query text', ['alpha', 'beta']);
    const out = await transport.send(input, new AbortController().signal);

    expect(calls).toHaveLength(1);
    const req = calls[0]!;
    expect(req.method).toBe('POST');
    expect(req.hostname).toBe('bedrock-agent-runtime.us-east-1.amazonaws.com');
    expect(req.path).toBe('/rerank');
    expect(req.headers['content-type']).toMatch(/application\/json/);
    expect(req.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=OFFLINE_PLACEHOLDER\/\d{8}\/us-east-1\/bedrock\/aws4_request/);
    expect(JSON.parse(req.body)).toEqual(JSON.parse(JSON.stringify(input)));
    // And the real deserializer reads the answer back.
    expect(out.results?.map((r) => r.index)).toEqual([1, 0]);
  });

  it('refuses requests outside documented or harness limits before anything is sent', () => {
    const doc = 'x';
    expect(() => buildRerankInput('', [doc])).toThrow(RequestInvalidError);
    expect(() => buildRerankInput('q'.repeat(401), [doc])).toThrow(/query exceeds 400 bytes/);
    expect(() => buildRerankInput('q', [])).toThrow(/no documents/);
    expect(() => buildRerankInput('q', Array.from({ length: 101 }, () => doc))).toThrow(/more than 100 documents/);
    expect(() => buildRerankInput('q', [''])).toThrow(/document 0 length/);
    expect(() => buildRerankInput('q', ['d'.repeat(1_201)])).toThrow(/document 0 exceeds 1200 bytes/);
    expect(MODEL_ARN).toBe('arn:aws:bedrock:us-east-1::foundation-model/cohere.rerank-v3-5:0');
  });

  it('builds documents from headline and passage within the byte cap, marking headline-only rows', () => {
    const d = rerankDocument({ title: 'Council approves plan', passage: 'The council approved it.' });
    expect(d).toEqual({ text: 'Council approves plan\nThe council approved it.', headlineOnly: false });
    expect(rerankDocument({ title: 'Only a headline', passage: null })).toEqual({ text: 'Only a headline', headlineOnly: true });
    const long = rerankDocument({ title: 'T', passage: '’'.repeat(1_000) });   // three bytes each
    expect(Buffer.byteLength(long.text, 'utf8')).toBeLessThanOrEqual(1_200);
    expect(long.text).not.toMatch(/�/);
    expect(Buffer.byteLength(truncateUtf8('ab’’', 4), 'utf8')).toBe(2);
  });

  it('composes follow-up queries without altering single questions', () => {
    expect(rerankQuery('Which publication?')).toBe('Which publication?');
    expect(rerankQuery('Which publication?', 'How many applications?')).toBe('How many applications?\nWhich publication?');
  });
});
