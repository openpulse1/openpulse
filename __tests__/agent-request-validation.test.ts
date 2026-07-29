import { describe, it, expect } from 'vitest';
import {
  MAX_CHAT_BODY_BYTES,
  MAX_HISTORY_ENTRIES,
  MAX_HISTORY_ENTRY_CHARS,
  MAX_HISTORY_TOTAL_CHARS,
  MAX_MESSAGE_CHARS,
  MAX_SESSION_ID_CHARS,
  parseChatRequest,
  readLimitedJsonBody,
} from '@/lib/ai/agent-request';

// ---------------------------------------------------------------------------
// Helpers — build request-like objects without touching the network
// ---------------------------------------------------------------------------

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function requestOf(
  chunks: Uint8Array[],
  headers: Record<string, string> = {}
): { headers: { get(name: string): string | null }; body: ReadableStream<Uint8Array> | null } {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null },
    body: streamOf(chunks),
  };
}

function jsonRequest(value: unknown, headers: Record<string, string> = {}) {
  return requestOf([new TextEncoder().encode(JSON.stringify(value))], headers);
}

/** Splits a payload into many small frames to model a fragmented upload. */
function fragmented(payload: Uint8Array, frameSize: number): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (let i = 0; i < payload.byteLength; i += frameSize) {
    frames.push(payload.subarray(i, Math.min(i + frameSize, payload.byteLength)));
  }
  return frames;
}

// ---------------------------------------------------------------------------
// Body size limit
// ---------------------------------------------------------------------------

describe('readLimitedJsonBody — 32 KiB hard limit', () => {
  it('exposes a 32 KiB limit', () => {
    expect(MAX_CHAT_BODY_BYTES).toBe(32 * 1024);
  });

  it('accepts a body just under the limit', async () => {
    const message = 'a'.repeat(MAX_CHAT_BODY_BYTES - 100);
    const result = await readLimitedJsonBody(jsonRequest({ message }));

    expect(result.ok).toBe(true);
  });

  it('rejects an oversized Content-Length without reading the body', async () => {
    // A ReadableStream may auto-pull from its own source, so the honest probe
    // for "did our code read it" is whether we ever acquired a reader.
    let readerAcquired = false;
    const spyingBody = {
      getReader() {
        readerAcquired = true;
        throw new Error('body must not be read when Content-Length already exceeds the limit');
      },
    } as unknown as ReadableStream<Uint8Array>;

    const result = await readLimitedJsonBody({
      headers: { get: (n: string) => (n.toLowerCase() === 'content-length' ? String(MAX_CHAT_BODY_BYTES + 1) : null) },
      body: spyingBody,
    });

    expect(result).toEqual({ ok: false, status: 413, error: 'REQUEST_TOO_LARGE' });
    expect(readerAcquired).toBe(false);
  });

  it('rejects a fragmented stream that exceeds the limit with NO Content-Length', async () => {
    // 64 KiB delivered in 512-byte frames, no declared length: the only way to
    // catch this is to count bytes as they arrive.
    const payload = new TextEncoder().encode(JSON.stringify({ message: 'x'.repeat(64 * 1024) }));
    const result = await readLimitedJsonBody(requestOf(fragmented(payload, 512)));

    expect(result).toEqual({ ok: false, status: 413, error: 'REQUEST_TOO_LARGE' });
  });

  it('rejects a fragmented stream that UNDERSTATES its Content-Length', async () => {
    const payload = new TextEncoder().encode(JSON.stringify({ message: 'x'.repeat(64 * 1024) }));
    const result = await readLimitedJsonBody(
      requestOf(fragmented(payload, 1024), { 'content-length': '10' })
    );

    expect(result).toEqual({ ok: false, status: 413, error: 'REQUEST_TOO_LARGE' });
  });

  it('rejects a single-byte-per-frame stream that exceeds the limit', async () => {
    const frames: Uint8Array[] = [];
    for (let i = 0; i < MAX_CHAT_BODY_BYTES + 10; i++) frames.push(new Uint8Array([0x61]));

    const result = await readLimitedJsonBody(requestOf(frames));

    expect(result).toEqual({ ok: false, status: 413, error: 'REQUEST_TOO_LARGE' });
  });

  it('stops consuming the stream once the limit is crossed', async () => {
    let framesPulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        framesPulled += 1;
        controller.enqueue(new Uint8Array(4096));
      },
    });

    const result = await readLimitedJsonBody({
      headers: { get: () => null },
      body: endless,
    });

    expect(result).toEqual({ ok: false, status: 413, error: 'REQUEST_TOO_LARGE' });
    // Enough to cross 32 KiB, not an unbounded read.
    expect(framesPulled).toBeLessThanOrEqual(MAX_CHAT_BODY_BYTES / 4096 + 2);
  });

  it('returns 400 INVALID_JSON for malformed JSON', async () => {
    const result = await readLimitedJsonBody(requestOf([new TextEncoder().encode('{ not json')]));

    expect(result).toEqual({ ok: false, status: 400, error: 'INVALID_JSON' });
  });

  it('returns 400 INVALID_JSON for a missing body', async () => {
    const result = await readLimitedJsonBody({ headers: { get: () => null }, body: null });

    expect(result).toEqual({ ok: false, status: 400, error: 'INVALID_JSON' });
  });

  it('returns 400 INVALID_JSON for invalid UTF-8', async () => {
    const result = await readLimitedJsonBody(requestOf([new Uint8Array([0xff, 0xfe, 0xfd])]));

    expect(result).toEqual({ ok: false, status: 400, error: 'INVALID_JSON' });
  });

  it('returns 400 INVALID_JSON when the stream errors mid-read', async () => {
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('connection reset'));
      },
    });

    const result = await readLimitedJsonBody({ headers: { get: () => null }, body: broken });

    expect(result).toEqual({ ok: false, status: 400, error: 'INVALID_JSON' });
  });
});

// ---------------------------------------------------------------------------
// Schema validation
// ---------------------------------------------------------------------------

describe('parseChatRequest — message', () => {
  it('accepts a minimal valid request and applies defaults', () => {
    const result = parseChatRequest({ message: 'who leads the ANC?' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.request_type).toBe('query');
    expect(result.value.conversation_history).toEqual([]);
    expect(result.value.session_id).toBeUndefined();
    expect(result.value.articleId).toBeUndefined();
  });

  it('rejects a missing message', () => {
    const result = parseChatRequest({});

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(400);
    expect(result.error).toBe('INVALID_REQUEST');
    expect(result.details).toContain('message');
  });

  it('rejects an empty message', () => {
    expect(parseChatRequest({ message: '' }).ok).toBe(false);
  });

  it('rejects a non-string message', () => {
    expect(parseChatRequest({ message: 42 }).ok).toBe(false);
    expect(parseChatRequest({ message: null }).ok).toBe(false);
    expect(parseChatRequest({ message: { text: 'hi' } }).ok).toBe(false);
  });

  it('accepts a message at exactly the maximum length', () => {
    expect(parseChatRequest({ message: 'a'.repeat(MAX_MESSAGE_CHARS) }).ok).toBe(true);
  });

  it('rejects a message one character over the maximum', () => {
    expect(parseChatRequest({ message: 'a'.repeat(MAX_MESSAGE_CHARS + 1) }).ok).toBe(false);
  });
});

describe('parseChatRequest — request_type enum', () => {
  it.each(['query', 'morning_brief', 'weekly_summary'])('accepts %s', (value) => {
    expect(parseChatRequest({ message: 'hi there', request_type: value }).ok).toBe(true);
  });

  it.each(['admin', 'QUERY', '', 'weekly-summary', 'morning brief'])('rejects %j', (value) => {
    const result = parseChatRequest({ message: 'hi there', request_type: value });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.details).toContain('request_type');
  });
});

describe('parseChatRequest — session_id', () => {
  it('accepts an omitted session_id', () => {
    expect(parseChatRequest({ message: 'hi there' }).ok).toBe(true);
  });

  it('accepts a safe identifier at the maximum length', () => {
    expect(parseChatRequest({ message: 'hi there', session_id: 'a'.repeat(MAX_SESSION_ID_CHARS) }).ok).toBe(true);
  });

  it('rejects one character over the maximum', () => {
    expect(parseChatRequest({ message: 'hi there', session_id: 'a'.repeat(MAX_SESSION_ID_CHARS + 1) }).ok).toBe(false);
  });

  it('rejects an empty session_id', () => {
    expect(parseChatRequest({ message: 'hi there', session_id: '' }).ok).toBe(false);
  });

  it.each(['sess/../etc', 'sess id', 'sess:1', 'sess\n1', '<script>'])('rejects unsafe %j', (value) => {
    expect(parseChatRequest({ message: 'hi there', session_id: value }).ok).toBe(false);
  });
});

describe('parseChatRequest — conversation_history', () => {
  const entry = (content = 'hello') => ({ role: 'user' as const, content });

  it('accepts exactly the maximum number of entries', () => {
    const history = Array.from({ length: MAX_HISTORY_ENTRIES }, () => entry());
    expect(parseChatRequest({ message: 'hi there', conversation_history: history }).ok).toBe(true);
  });

  it('rejects one entry over the maximum', () => {
    const history = Array.from({ length: MAX_HISTORY_ENTRIES + 1 }, () => entry());
    const result = parseChatRequest({ message: 'hi there', conversation_history: history });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.details).toContain('conversation_history');
  });

  it.each(['user', 'assistant'])('accepts role %s', (role) => {
    expect(parseChatRequest({ message: 'hi there', conversation_history: [{ role, content: 'x' }] }).ok).toBe(true);
  });

  it.each(['system', 'tool', 'developer', 'User', ''])('rejects role %j', (role) => {
    expect(parseChatRequest({ message: 'hi there', conversation_history: [{ role, content: 'x' }] }).ok).toBe(false);
  });

  it('rejects an empty entry content', () => {
    expect(parseChatRequest({ message: 'hi there', conversation_history: [entry('')] }).ok).toBe(false);
  });

  it('accepts entry content at exactly the maximum', () => {
    expect(
      parseChatRequest({
        message: 'hi there',
        conversation_history: [entry('a'.repeat(MAX_HISTORY_ENTRY_CHARS))],
      }).ok
    ).toBe(true);
  });

  it('rejects entry content one character over the maximum', () => {
    expect(
      parseChatRequest({
        message: 'hi there',
        conversation_history: [entry('a'.repeat(MAX_HISTORY_ENTRY_CHARS + 1))],
      }).ok
    ).toBe(false);
  });

  it('accepts combined content at exactly the maximum', () => {
    // 6 entries x 4,000 chars = 24,000 exactly.
    const history = Array.from({ length: 6 }, () => entry('a'.repeat(MAX_HISTORY_ENTRY_CHARS)));
    expect(history.reduce((n, e) => n + e.content.length, 0)).toBe(MAX_HISTORY_TOTAL_CHARS);
    expect(parseChatRequest({ message: 'hi there', conversation_history: history }).ok).toBe(true);
  });

  it('rejects combined content over the maximum even when every entry is individually legal', () => {
    // 7 entries x 4,000 = 28,000: each entry passes, the total must not.
    const history = Array.from({ length: 7 }, () => entry('a'.repeat(MAX_HISTORY_ENTRY_CHARS)));
    const result = parseChatRequest({ message: 'hi there', conversation_history: history });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.details).toContain('conversation_history');
  });

  it('rejects a non-array conversation_history', () => {
    expect(parseChatRequest({ message: 'hi there', conversation_history: 'nope' }).ok).toBe(false);
  });
});

describe('parseChatRequest — articleId', () => {
  it('accepts an id at the lower bound', () => {
    expect(parseChatRequest({ message: 'hi there', articleId: 'a'.repeat(8) }).ok).toBe(true);
  });

  it('accepts an id at the upper bound', () => {
    expect(parseChatRequest({ message: 'hi there', articleId: 'a'.repeat(80) }).ok).toBe(true);
  });

  it('rejects an id below the lower bound', () => {
    expect(parseChatRequest({ message: 'hi there', articleId: 'a'.repeat(7) }).ok).toBe(false);
  });

  it('rejects an id above the upper bound', () => {
    expect(parseChatRequest({ message: 'hi there', articleId: 'a'.repeat(81) }).ok).toBe(false);
  });

  it.each(['abc/../def123', 'has space12', 'semi;colon12', 'quote"here1'])('rejects unsafe %j', (value) => {
    expect(parseChatRequest({ message: 'hi there', articleId: value }).ok).toBe(false);
  });

  it('trims surrounding whitespace, matching the previous inline behaviour', () => {
    const result = parseChatRequest({ message: 'hi there', articleId: '  abcd1234  ' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.articleId).toBe('abcd1234');
  });
});

describe('parseChatRequest — error detail shape', () => {
  it('reports sorted, de-duplicated field paths and never the rejected values', () => {
    const secret = 'CANARY_SECRET_VALUE';
    const result = parseChatRequest({ message: secret.repeat(500), request_type: secret });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.details).toEqual(['message', 'request_type']);
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});
