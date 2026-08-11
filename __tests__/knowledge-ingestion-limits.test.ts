import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  state: {
    authorized: true,
    parsed: { text: 'meaningful '.repeat(100), pageCount: 2 },
    chunks: [{ text: 'chunk', chunkIndex: 0, totalChunks: 1, wordCount: 1 }] as Array<{
      text: string;
      chunkIndex: number;
      totalChunks: number;
      wordCount: number;
    }>,
    embedCalls: 0,
    storeCalls: 0,
  },
}));

vi.mock('@/lib/auth/cron', () => ({
  verifyCronSecret: () => h.state.authorized,
}));
vi.mock('@/lib/knowledge/parse-pdf', () => ({
  parsePDF: async () => h.state.parsed,
}));
vi.mock('@/lib/knowledge/chunk', () => ({
  chunkText: () => h.state.chunks,
}));
vi.mock('@/lib/knowledge/embed', () => ({
  embedBatch: async () => {
    h.state.embedCalls += 1;
    return h.state.chunks.map(() => [0.1, 0.2]);
  },
}));
vi.mock('@/lib/knowledge/store', () => ({
  storeChunks: async () => {
    h.state.storeCalls += 1;
    return h.state.chunks.length;
  },
}));

import { POST as uploadKnowledge } from '@/app/api/knowledge/upload/route';
import { chunkText } from '@/lib/ai/knowledge-loader';
import {
  MAX_DOCUMENT_CHARACTERS,
  MAX_DOCUMENT_CHUNKS,
  MAX_DOCUMENT_PAGES,
  MAX_UPLOAD_REQUEST_BYTES,
} from '@/lib/knowledge/limits';

function requestWithFile(bytes: Uint8Array, type = 'application/pdf') {
  const body = new FormData();
  const payload = new Uint8Array(bytes).buffer;
  body.set('file', new Blob([payload], { type }), 'document.pdf');
  body.set('source', 'Test document');
  body.set('source_type', 'test');
  return new Request('https://app.example/api/knowledge/upload', {
    method: 'POST',
    body,
  });
}

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7 test');

beforeEach(() => {
  h.state.authorized = true;
  h.state.parsed = { text: 'meaningful '.repeat(100), pageCount: 2 };
  h.state.chunks = [{ text: 'chunk', chunkIndex: 0, totalChunks: 1, wordCount: 1 }];
  h.state.embedCalls = 0;
  h.state.storeCalls = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('knowledge upload limits', () => {
  it('authenticates before reading multipart content', async () => {
    h.state.authorized = false;
    const response = await uploadKnowledge(requestWithFile(PDF_BYTES) as never);
    expect(response.status).toBe(401);
    expect(h.state.embedCalls).toBe(0);
  });

  it('rejects a declared oversized request before multipart parsing', async () => {
    const request = new Request('https://app.example/api/knowledge/upload', {
      method: 'POST',
      headers: { 'Content-Length': String(MAX_UPLOAD_REQUEST_BYTES + 1) },
      body: 'not multipart',
    });
    const response = await uploadKnowledge(request as never);
    expect(response.status).toBe(413);
  });

  it('rejects unsupported media and an invalid PDF signature', async () => {
    const typeResponse = await uploadKnowledge(requestWithFile(PDF_BYTES, 'text/plain') as never);
    expect(typeResponse.status).toBe(415);

    const signatureResponse = await uploadKnowledge(
      requestWithFile(new TextEncoder().encode('not a pdf')) as never
    );
    expect(signatureResponse.status).toBe(422);
    expect(h.state.embedCalls).toBe(0);
  });

  it('rejects page, character, and chunk ceilings before embedding', async () => {
    h.state.parsed = { text: 'valid', pageCount: MAX_DOCUMENT_PAGES + 1 };
    expect((await uploadKnowledge(requestWithFile(PDF_BYTES) as never)).status).toBe(413);

    h.state.parsed = { text: 'x'.repeat(MAX_DOCUMENT_CHARACTERS + 1), pageCount: 1 };
    expect((await uploadKnowledge(requestWithFile(PDF_BYTES) as never)).status).toBe(413);

    h.state.parsed = { text: 'valid', pageCount: 1 };
    h.state.chunks = Array.from({ length: MAX_DOCUMENT_CHUNKS + 1 }, (_, index) => ({
      text: 'chunk',
      chunkIndex: index,
      totalChunks: MAX_DOCUMENT_CHUNKS + 1,
      wordCount: 1,
    }));
    expect((await uploadKnowledge(requestWithFile(PDF_BYTES) as never)).status).toBe(413);
    expect(h.state.embedCalls).toBe(0);
  });

  it('preserves the successful bounded upload contract', async () => {
    const response = await uploadKnowledge(requestWithFile(PDF_BYTES) as never);
    expect(response.status).toBe(200);
    expect(h.state.embedCalls).toBe(1);
    expect(h.state.storeCalls).toBe(1);
  });
});

describe('remote document chunking', () => {
  it('splits one oversized paragraph into bounded chunks', () => {
    const chunks = chunkText(Array.from({ length: 1_201 }, (_, index) => `word${index}`).join(' '), 500);
    expect(chunks).toHaveLength(3);
    expect(chunks.every((chunk) => chunk.split(/\s+/u).length <= 500)).toBe(true);
  });
});
